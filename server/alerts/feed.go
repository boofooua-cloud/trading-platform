package main

import (
	"context"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	perConn      = 200                    // монет на одно соединение (у бирж предел около 1000 потоков)
	writeGap     = 300 * time.Millisecond // Binance принимает не больше 5 сообщений в секунду
	readTimeout  = 5 * time.Minute        // тишина дольше — соединение считаем потерянным
	catchUpLimit = 12 * time.Hour         // дальше назад после простоя не догоняем
	catchUpPause = 350 * time.Millisecond
)

// catchUpGap — разрыв короче этого догонять не нужно (переменная — чтобы тест мог её уменьшить)
var catchUpGap = 3 * time.Second

// Feed — цены одного рынка: держит websocket-соединения, подписывается только на нужные монеты,
// после обрыва связи (или перезапуска сервера) догоняет пропущенные минуты по REST.
type Feed struct {
	ex    Exchange
	http  *http.Client
	ticks chan<- Tick
	want  chan map[string]bool
	catch chan catchReq

	conns  []*wsConn
	resume int64 // при первом подключении догнать с этого времени (когда сервер последний раз работал)

	symMu sync.RWMutex
	syms  map[string]bool
}

type catchReq struct {
	sym  string
	from int64
}

func NewFeed(ex Exchange, ticks chan<- Tick, resume int64) *Feed {
	return &Feed{
		ex: ex, http: &http.Client{Timeout: 20 * time.Second}, ticks: ticks,
		want: make(chan map[string]bool, 1), catch: make(chan catchReq, 4096), resume: resume,
	}
}

// Want — полный список нужных монет; применяется в горутине Feed, промежуточные списки пропускаются.
func (f *Feed) Want(syms map[string]bool) {
	select {
	case <-f.want:
	default:
	}
	f.want <- syms
}

// Known — есть ли монета на бирже. Пока список не загружен, разрешаем любую.
func (f *Feed) Known(sym string) bool {
	f.symMu.RLock()
	defer f.symMu.RUnlock()
	return f.syms == nil || f.syms[sym]
}

func (f *Feed) Run(ctx context.Context) {
	go f.symbolsLoop(ctx)
	go f.catchLoop(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case w := <-f.want:
			f.apply(ctx, w)
		}
	}
}

func (f *Feed) symbolsLoop(ctx context.Context) {
	for {
		syms, err := f.ex.Symbols(ctx, f.http)
		wait := 6 * time.Hour
		if err != nil || len(syms) == 0 {
			logf("%s: список монет: %v", f.ex.Venue(), err)
			wait = time.Minute
		} else {
			f.symMu.Lock()
			f.syms = syms
			f.symMu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (f *Feed) apply(ctx context.Context, want map[string]bool) {
	// отписка от ненужных; пустые соединения закрываем
	keep := f.conns[:0]
	for _, c := range f.conns {
		var rm []string
		c.mu.Lock()
		for s := range c.syms {
			if !want[s] {
				delete(c.syms, s)
				rm = append(rm, s)
			}
		}
		empty := len(c.syms) == 0
		c.mu.Unlock()
		if empty {
			c.cancel()
			continue
		}
		if len(rm) > 0 {
			c.send(ctx, f.ex.SubMsgs(rm, false))
		}
		keep = append(keep, c)
	}
	f.conns = keep

	have := map[string]bool{}
	for _, c := range f.conns {
		c.mu.Lock()
		for s := range c.syms {
			have[s] = true
		}
		c.mu.Unlock()
	}
	var add []string
	for s := range want {
		if !have[s] {
			add = append(add, s)
		}
	}
	sort.Strings(add)
	for len(add) > 0 {
		var c *wsConn
		for _, x := range f.conns {
			x.mu.Lock()
			room := len(x.syms) < perConn
			x.mu.Unlock()
			if room {
				c = x
				break
			}
		}
		if c == nil {
			c = f.newConn(ctx)
		}
		c.mu.Lock()
		n := min(perConn-len(c.syms), len(add))
		part := add[:n]
		for _, s := range part {
			c.syms[s] = true
		}
		connected := c.ws != nil
		c.mu.Unlock()
		if connected {
			c.send(ctx, f.ex.SubMsgs(part, true))
		}
		add = add[n:]
	}
	f.resume = 0
}

func (f *Feed) newConn(parent context.Context) *wsConn {
	ctx, cancel := context.WithCancel(parent)
	c := &wsConn{f: f, syms: map[string]bool{}, cancel: cancel, down: f.resume}
	f.conns = append(f.conns, c)
	go c.run(ctx)
	return c
}

// catchUp ставит монеты в очередь догонялки: свечи с from до сейчас пройдут через ту же проверку.
func (f *Feed) catchUp(syms []string, from int64) {
	for _, s := range syms {
		select {
		case f.catch <- catchReq{s, from}:
		default:
			logf("%s: очередь догонялки переполнена", f.ex.Venue())
			return
		}
	}
}

func (f *Feed) catchLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case r := <-f.catch:
			from := max(r.from, time.Now().Add(-catchUpLimit).UnixMilli())
			ticks, err := f.ex.Klines(ctx, f.http, r.sym, from/minute*minute)
			if err != nil {
				logf("%s %s: история: %v", f.ex.Venue(), r.sym, err)
			}
			for _, t := range ticks {
				select {
				case f.ticks <- t:
				case <-ctx.Done():
					return
				}
			}
			// REST-лимиты бирж считаются по адресу сервера — не торопимся
			select {
			case <-ctx.Done():
				return
			case <-time.After(catchUpPause):
			}
		}
	}
}

// ---------- одно websocket-соединение ----------

type wsConn struct {
	f      *Feed
	cancel context.CancelFunc

	mu   sync.Mutex
	syms map[string]bool
	ws   *websocket.Conn
	down int64 // когда пропала связь (мс); 0 — на связи или ещё не подключались

	wmu       sync.Mutex
	lastWrite time.Time
}

func (c *wsConn) send(ctx context.Context, msgs [][]byte) {
	c.mu.Lock()
	ws := c.ws
	c.mu.Unlock()
	if ws == nil {
		return // подпишемся при подключении
	}
	for _, m := range msgs {
		if err := c.write(ctx, ws, m); err != nil {
			return
		}
	}
}

func (c *wsConn) write(ctx context.Context, ws *websocket.Conn, msg []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if d := writeGap - time.Since(c.lastWrite); d > 0 {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(d):
		}
	}
	c.lastWrite = time.Now()
	wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return ws.Write(wctx, websocket.MessageText, msg)
}

func (c *wsConn) run(ctx context.Context) {
	backoff := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := c.session(ctx)
		c.mu.Lock()
		c.ws = nil
		if c.down == 0 {
			c.down = time.Now().UnixMilli()
		}
		c.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		logf("%s: связь потеряна: %v", c.f.ex.Venue(), err)
		if time.Since(started) > time.Minute {
			backoff = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func (c *wsConn) session(ctx context.Context) error {
	dctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	ws, _, err := websocket.Dial(dctx, c.f.ex.WSURL(), &websocket.DialOptions{CompressionMode: websocket.CompressionNoContextTakeover})
	cancel()
	if err != nil {
		return err
	}
	defer ws.CloseNow()
	ws.SetReadLimit(4 << 20)

	c.mu.Lock()
	c.ws = ws
	snap := make([]string, 0, len(c.syms))
	for s := range c.syms {
		snap = append(snap, s)
	}
	gap := c.down
	c.down = 0
	c.mu.Unlock()
	sort.Strings(snap)

	sctx, stop := context.WithCancel(ctx)
	defer stop()
	go func() {
		c.send(sctx, c.f.ex.SubMsgs(snap, true))
		if gap > 0 && time.Now().UnixMilli()-gap > catchUpGap.Milliseconds() {
			c.f.catchUp(snap, gap)
		}
	}()
	if ping := c.f.ex.Ping(); ping != nil {
		go func() {
			t := time.NewTicker(20 * time.Second)
			defer t.Stop()
			for {
				select {
				case <-sctx.Done():
					return
				case <-t.C:
					if c.write(sctx, ws, ping) != nil {
						return
					}
				}
			}
		}()
	}

	bad := 0
	for {
		rctx, rc := context.WithTimeout(sctx, readTimeout)
		_, msg, err := ws.Read(rctx)
		rc()
		if err != nil {
			return err
		}
		ticks, err := c.f.ex.Parse(msg)
		if err != nil {
			if bad++; bad <= 5 {
				logf("%s: %v", c.f.ex.Venue(), err)
			}
			continue
		}
		for _, t := range ticks {
			select {
			case c.f.ticks <- t:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
}

// Feeds — все рынки вместе: для движка это и подписка, и проверка монет.
type Feeds map[Venue]*Feed

func (fs Feeds) Want(v Venue, syms map[string]bool) {
	if f := fs[v]; f != nil {
		f.Want(syms)
	}
}

func (fs Feeds) Known(k SymKey) bool {
	f := fs[k.Venue]
	return f != nil && f.Known(k.Symbol)
}
