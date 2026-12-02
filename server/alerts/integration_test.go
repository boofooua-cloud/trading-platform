package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Учебная биржа в стиле Bybit: websocket со свечами и REST с историей и списком монет.
type fakeVenue struct {
	t       *testing.T
	mu      sync.Mutex
	subs    []string
	conns   int
	klineAt []string // запросы истории: значения start
	drop    chan struct{}
}

func (f *fakeVenue) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		f.mu.Lock()
		f.conns++
		f.mu.Unlock()
		ctx := r.Context()
		_, msg, err := c.Read(ctx)
		if err != nil {
			return
		}
		var sub struct {
			Op   string   `json:"op"`
			Args []string `json:"args"`
		}
		_ = json.Unmarshal(msg, &sub)
		f.mu.Lock()
		f.subs = append(f.subs, sub.Args...)
		f.mu.Unlock()
		_ = c.Write(ctx, websocket.MessageText, []byte(`{"success":true,"op":"subscribe"}`))
		start := time.Now().UnixMilli() / minute * minute
		k := fmt.Sprintf(`{"topic":"kline.1.BTCUSDT","data":[{"start":%d,"open":"1","close":"101","high":"102","low":"99","confirm":false}]}`, start)
		_ = c.Write(ctx, websocket.MessageText, []byte(k))
		select {
		case <-f.drop:
			return // обрыв связи
		case <-ctx.Done():
		}
	})
	mux.HandleFunc("/rest/kline", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.klineAt = append(f.klineAt, r.URL.Query().Get("start"))
		f.mu.Unlock()
		fmt.Fprint(w, `{"retCode":0,"result":{"list":[["1800000060000","1","110","90","100","1","1"],["1800000000000","1","105","95","100","1","1"]]}}`)
	})
	mux.HandleFunc("/rest/tickers", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"retCode":0,"result":{"list":[{"symbol":"BTCUSDT"},{"symbol":"ETHUSDT"}]}}`)
	})
	return mux
}

func TestFeedReconnectAndCatchUp(t *testing.T) {
	catchUpGap = 0
	defer func() { catchUpGap = 3 * time.Second }()
	fv := &fakeVenue{t: t, drop: make(chan struct{}, 1)}
	srv := httptest.NewServer(fv.handler())
	defer srv.Close()
	ex := newBybit("futures")
	ex.ws = "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	ex.rest = srv.URL + "/rest"

	ticks := make(chan Tick, 100)
	f := NewFeed(ex, ticks, 0)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go f.Run(ctx)
	f.Want(map[string]bool{"BTCUSDT": true})

	next := func(what string) Tick {
		t.Helper()
		select {
		case tk := <-ticks:
			return tk
		case <-time.After(5 * time.Second):
			t.Fatalf("нет свечи: %s", what)
		}
		return Tick{}
	}
	tk := next("живая свеча")
	if tk.Key.Symbol != "BTCUSDT" || tk.High != 102 || tk.Hist {
		t.Fatalf("%+v", tk)
	}
	fv.mu.Lock()
	if len(fv.subs) != 1 || fv.subs[0] != "kline.1.BTCUSDT" {
		t.Fatalf("подписка: %v", fv.subs)
	}
	fv.mu.Unlock()

	// список монет загрузился — неизвестную монету не пропускаем
	deadline := time.Now().Add(3 * time.Second)
	for f.Known("NOPEUSDT") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if f.Known("NOPEUSDT") || !f.Known("ETHUSDT") {
		t.Fatal("проверка монет по списку биржи")
	}

	// обрыв: через секунду переподключение, подписка заново и догонялка по истории
	fv.drop <- struct{}{}
	var hist []Tick
	for len(hist) < 2 {
		tk := next("после обрыва")
		if tk.Hist {
			hist = append(hist, tk)
		}
	}
	if hist[0].Start != 1800000000000 || hist[1].Start != 1800000060000 || hist[1].High != 110 {
		t.Fatalf("история по возрастанию времени: %+v", hist)
	}
	fv.mu.Lock()
	defer fv.mu.Unlock()
	if fv.conns < 2 || len(fv.subs) < 2 || len(fv.klineAt) == 0 {
		t.Fatalf("переподключение %d, подписки %v, история %v", fv.conns, fv.subs, fv.klineAt)
	}
}

func TestAPI(t *testing.T) {
	r := newRig(t)
	cfg := Config{Origins: []string{"https://app.example"}, MaxAlerts: 10, MaxUsers: 10}
	r.e.cfg = cfg
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.e.Run(ctx)
	srv := httptest.NewServer(NewAPI(cfg, r.e, "test_bot").Handler())
	defer srv.Close()

	do := func(method, path, token, body string, origin string) (*http.Response, map[string]any) {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(res.Body).Decode(&out)
		return res, out
	}

	res, _ := do("OPTIONS", "/v1/alerts", "", "", "https://app.example")
	if res.StatusCode != 204 || res.Header.Get("Access-Control-Allow-Origin") != "https://app.example" || !strings.Contains(res.Header.Get("Access-Control-Allow-Methods"), "PUT") {
		t.Fatalf("preflight: %d %v", res.StatusCode, res.Header)
	}
	if res, _ := do("POST", "/v1/link", "", `{}`, "https://evil.example"); res.StatusCode != 403 {
		t.Fatalf("чужой сайт: %d", res.StatusCode)
	}

	res, out := do("POST", "/v1/link", "", `{"lang":"en"}`, "https://app.example")
	token, _ := out["token"].(string)
	link, _ := out["url"].(string)
	if res.StatusCode != 200 || len(token) < 40 || !strings.HasPrefix(link, "https://t.me/test_bot?start=") {
		t.Fatalf("ссылка: %d %v", res.StatusCode, out)
	}
	if res, out := do("GET", "/v1/me", token, "", ""); res.StatusCode != 200 || out["linked"] != false {
		t.Fatalf("до Start: %d %v", res.StatusCode, out)
	}
	code := strings.TrimPrefix(link, "https://t.me/test_bot?start=")
	r.e.Do(func() { r.e.Start(42, code, "en") })
	if res, out := do("GET", "/v1/me", token, "", ""); res.StatusCode != 200 || out["linked"] != true {
		t.Fatalf("после Start: %d %v", res.StatusCode, out)
	}

	body := `{"alerts":[{"id":"a1","exchange":"bybit","market":"spot","symbol":"ethusdt","price":2500,"dir":"down","armed":5}]}`
	res, out = do("PUT", "/v1/alerts", token, body, "https://app.example")
	if res.StatusCode != 200 || out["watching"] != float64(1) || res.Header.Get("Access-Control-Allow-Origin") == "" {
		t.Fatalf("синхронизация: %d %v", res.StatusCode, out)
	}
	if res, _ := do("PUT", "/v1/alerts", token, `не json`, ""); res.StatusCode != 400 {
		t.Fatalf("плохое тело: %d", res.StatusCode)
	}
	if res, _ := do("PUT", "/v1/alerts", "x-not-a-valid-token-at-all-xxxxxx", body, ""); res.StatusCode != 401 {
		t.Fatalf("чужой ключ: %d", res.StatusCode)
	}
	if res, _ := do("POST", "/v1/test", token, "", ""); res.StatusCode != 200 {
		t.Fatalf("тест: %d", res.StatusCode)
	}
	if res, _ := do("DELETE", "/v1/me", token, "", ""); res.StatusCode != 200 {
		t.Fatalf("отключение: %d", res.StatusCode)
	}
	if res, _ := do("GET", "/v1/me", token, "", ""); res.StatusCode != 401 {
		t.Fatalf("после отключения: %d", res.StatusCode)
	}
	var texts []string
	r.e.Do(func() {
		for _, s := range r.bot.out {
			texts = append(texts, s.text)
		}
	})
	if len(texts) != 2 || !strings.Contains(texts[0], "Test") || !strings.Contains(texts[1], "disconnected") {
		t.Fatalf("сообщения в Telegram: %q", texts)
	}
	if res, out := do("GET", "/healthz", "", "", ""); res.StatusCode != 200 || out["ok"] != true {
		t.Fatalf("healthz: %d %v", res.StatusCode, out)
	}
}

// Бот: очередь склеивает сообщения одному чату и соблюдает паузу между ними.
func TestBotQueue(t *testing.T) {
	var mu sync.Mutex
	var got []string
	tg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p struct {
			ChatID int64  `json:"chat_id"`
			Text   string `json:"text"`
		}
		_ = json.NewDecoder(r.Body).Decode(&p)
		mu.Lock()
		got = append(got, fmt.Sprintf("%d:%s", p.ChatID, p.Text))
		mu.Unlock()
		if p.ChatID == 3 {
			fmt.Fprint(w, `{"ok":false,"error_code":403,"description":"Forbidden: bot was blocked by the user"}`)
			return
		}
		fmt.Fprint(w, `{"ok":true,"result":{}}`)
	}))
	defer tg.Close()
	b := NewBot("TOKEN", tg.URL)
	blocked := make(chan int64, 1)
	b.blocked = func(chat int64) { blocked <- chat }
	b.Send(1, "a")
	b.Send(1, "b")
	b.Send(2, "c")
	b.Send(3, "d")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go b.SendLoop(ctx)
	select {
	case chat := <-blocked:
		if chat != 3 {
			t.Fatal(chat)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("заблокированный бот должен отключать чат")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(got) != 3 || got[0] != "1:a\n\nb" || got[1] != "2:c" {
		t.Fatalf("очередь: %q", got)
	}
}
