package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Клиенты бирж для сборщика журнала: то же, что делает расширение-мост (extension/src/exchanges),
// и в том же виде — исполнения и фандинг, из которых журнал сам собирает сделки.
// Клиенты умеют только читать: запросов, меняющих что-либо на бирже, в них нет.

// JFill — одно исполнение ордера. Поля и их смысл — как Fill в journal/src/core/types.ts.
type JFill struct {
	ID   string  `json:"id"`
	T    int64   `json:"t"`
	Sym  string  `json:"sym"`
	Side int     `json:"side"`
	Px   float64 `json:"px"`
	Qty  float64 `json:"qty"`
	Fee  float64 `json:"fee"`
	// PS — сторона позиции в режиме хеджирования (L/S)
	PS string `json:"ps,omitempty"`
	// Closed — сколько из Qty закрыло встречную позицию; nil — биржа не сообщает (0 — тоже ответ)
	Closed *float64 `json:"closed,omitempty"`
	Pnl    *float64 `json:"pnl,omitempty"`
	Maker  bool     `json:"maker,omitempty"`
}

// JFunding — начисление или списание фандинга.
type JFunding struct {
	ID  string  `json:"id"`
	T   int64   `json:"t"`
	Sym string  `json:"sym"`
	Amt float64 `json:"amt"`
}

type JPosition struct {
	Sym      string  `json:"sym"`
	Side     int     `json:"side"`
	Qty      float64 `json:"qty"`
	Entry    float64 `json:"entry"`
	Mark     float64 `json:"mark"`
	Upnl     float64 `json:"upnl"`
	Leverage float64 `json:"leverage,omitempty"`
}

// JSnapshot — состояние счёта на момент обновления.
type JSnapshot struct {
	At        int64       `json:"at"`
	Equity    float64     `json:"equity"`
	Wallet    float64     `json:"wallet"`
	Upnl      float64     `json:"upnl"`
	Positions []JPosition `json:"positions"`
}

// JChunk — порция истории; Next == nil — история загружена до текущего момента.
type JChunk struct {
	Fills    []JFill
	Funding  []JFunding
	Next     json.RawMessage
	Progress float64
}

// JError — ошибка биржи с кодом, по которому журнал подбирает объяснение (те же коды, что у моста).
type JError struct {
	Code string // auth, geo, rate, network, exchange, not-readonly, bad-request
	Msg  string
}

func (e *JError) Error() string {
	if e.Msg == "" {
		return e.Code
	}
	return e.Code + ": " + e.Msg
}

func jerr(code, msg string) *JError { return &JError{Code: code, Msg: msg} }

func errCodeOf(err error) (code, msg string) {
	if je, ok := err.(*JError); ok {
		return je.Code, je.Msg
	}
	return "exchange", err.Error()
}

// Creds — ключ биржи в памяти на время работы со счётом.
type Creds struct {
	Key    string `json:"k"`
	Secret string `json:"s"`
}

func (c Creds) sign(text string) string {
	m := hmac.New(sha256.New, []byte(c.Secret))
	m.Write([]byte(text))
	return hex.EncodeToString(m.Sum(nil))
}

// JClient — клиент одной биржи для одного вида счёта.
type JClient interface {
	// Verify проверяет ключ: рабочий ли он и только ли для чтения. unchecked — права проверить не удалось.
	Verify(ctx context.Context, c Creds) (expiresAt int64, unchecked bool, err error)
	Pull(ctx context.Context, c Creds, since int64, cursor json.RawMessage) (*JChunk, error)
	Snapshot(ctx context.Context, c Creds) (*JSnapshot, error)
}

// gate — общий на адрес биржи ограничитель: все счета ходят с одного IP, а лимиты бирж считаются
// по адресу. Запросы выстраиваются в очередь с шагом unit на единицу веса.
type gate struct {
	mu   sync.Mutex
	next time.Time
	unit time.Duration
}

func (g *gate) wait(ctx context.Context, weight int) error {
	g.mu.Lock()
	now := time.Now()
	at := g.next
	if at.Before(now) {
		at = now
	}
	g.next = at.Add(time.Duration(weight) * g.unit)
	g.mu.Unlock()
	if d := time.Until(at); d > 0 {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(d):
		}
	}
	return ctx.Err()
}

// pause откладывает все следующие запросы (биржа попросила подождать).
func (g *gate) pause(d time.Duration) {
	g.mu.Lock()
	if t := time.Now().Add(d); t.After(g.next) {
		g.next = t
	}
	g.mu.Unlock()
}

// exHTTP — общее для клиентов: запросы только GET, с ограничением времени и размера ответа.
type exHTTP struct {
	http *http.Client
	gate *gate
	now  func() time.Time

	mu     sync.Mutex
	offset int64 // часы биржи минус наши, мс
	synced bool
}

func (x *exHTTP) ms() int64 {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.now().UnixMilli() + x.offset
}

func (x *exHTTP) get(ctx context.Context, weight int, u string, headers map[string]string) (*http.Response, []byte, error) {
	if err := x.gate.wait(ctx, weight); err != nil {
		return nil, nil, jerr("network", "")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, nil, jerr("exchange", "url")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := x.http.Do(req)
	if err != nil {
		// в тексте ошибки net/http есть адрес с подписью запроса — наружу его не отдаём
		return nil, nil, jerr("network", "")
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		return nil, nil, jerr("network", "")
	}
	return res, body, nil
}

// query — строка запроса в заданном порядке; пустые значения пропускаются.
func query(kv ...string) string {
	var sb strings.Builder
	for i := 0; i+1 < len(kv); i += 2 {
		if kv[i+1] == "" {
			continue
		}
		if sb.Len() > 0 {
			sb.WriteByte('&')
		}
		sb.WriteString(kv[i])
		sb.WriteByte('=')
		sb.WriteString(url.QueryEscape(kv[i+1]))
	}
	return sb.String()
}

func itoa(v int64) string { return strconv.FormatInt(v, 10) }

// fnum — число, которое биржа присылает то строкой, то числом. Непонятное значение — ноль.
type fnum float64

func (f *fnum) UnmarshalJSON(b []byte) error {
	s := strings.Trim(string(b), `"`)
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsInf(v, 0) || math.IsNaN(v) {
		v = 0
	}
	*f = fnum(v)
	return nil
}

// fstr — строка, которую биржа может прислать и числом (идентификаторы).
type fstr string

func (f *fstr) UnmarshalJSON(b []byte) error {
	*f = fstr(strings.Trim(string(b), `"`))
	if *f == "null" {
		*f = ""
	}
	return nil
}

const (
	dayMs  = int64(86_400_000)
	weekMs = 7 * dayMs
)

func httpMsg(res *http.Response, msg string) string {
	if msg != "" {
		if len(msg) > 200 {
			msg = msg[:200]
		}
		return msg
	}
	return fmt.Sprintf("HTTP %d", res.StatusCode)
}

// ExchangeHosts — адреса бирж по видам счетов; в тестах и для проверки подменяются учебной биржей.
type ExchangeHosts struct {
	BinanceFutures, BinanceSpot string
	BinanceDemo                 string
	Bybit                       []string
	BybitDemo                   []string
}

func defaultHosts() ExchangeHosts {
	return ExchangeHosts{
		BinanceFutures: "https://fapi.binance.com",
		BinanceSpot:    "https://api.binance.com",
		BinanceDemo:    "https://demo-fapi.binance.com",
		Bybit:          []string{"https://api.bybit.com", "https://api.bytick.com"},
		BybitDemo:      []string{"https://api-demo.bybit.com"},
	}
}

// mockHosts — учебная биржа (scripts/mock-exchange.mjs): все виды счетов ходят на неё.
func mockHosts(base string) ExchangeHosts {
	return ExchangeHosts{
		BinanceFutures: base + "/binance-f", BinanceSpot: base + "/binance-s", BinanceDemo: base + "/binance-f",
		Bybit: []string{base + "/bybit"}, BybitDemo: []string{base + "/bybit"},
	}
}

// Виды счетов.
const (
	kindLive = "live"
	kindDemo = "demo"
	// kindCopy — счёт ведущего трейдера в копитрейдинге. У подписчиков копитрейдинга доступа по API нет.
	kindCopy = "copy"
)

// newClients — клиенты для всех сочетаний «биржа:вид счёта». unit — шаг ограничителя на единицу веса.
func newClients(h ExchangeHosts, hc *http.Client, now func() time.Time, slow bool) map[string]JClient {
	unit := func(d time.Duration) time.Duration {
		if slow {
			return d
		}
		return 0
	}
	// Binance: 2400 единиц веса в минуту на адрес; берём половину. Bybit: 600 запросов за 5 секунд; берём 10 в секунду.
	bnLive := &exHTTP{http: hc, now: now, gate: &gate{unit: unit(50 * time.Millisecond)}}
	bnDemo := &exHTTP{http: hc, now: now, gate: &gate{unit: unit(50 * time.Millisecond)}}
	bbLive := &exHTTP{http: hc, now: now, gate: &gate{unit: unit(100 * time.Millisecond)}}
	bbDemo := &exHTTP{http: hc, now: now, gate: &gate{unit: unit(100 * time.Millisecond)}}
	return map[string]JClient{
		"binance:live": &jBinance{x: bnLive, futures: h.BinanceFutures, spot: h.BinanceSpot, kind: kindLive, page: 1000},
		"binance:copy": &jBinance{x: bnLive, futures: h.BinanceFutures, spot: h.BinanceSpot, kind: kindCopy, page: 1000},
		"binance:demo": &jBinance{x: bnDemo, futures: h.BinanceDemo, kind: kindDemo, page: 1000},
		"bybit:live":   &jBybit{x: bbLive, hosts: h.Bybit, kind: kindLive, page: 100},
		"bybit:copy":   &jBybit{x: bbLive, hosts: h.Bybit, kind: kindCopy, page: 100},
		"bybit:demo":   &jBybit{x: bbDemo, hosts: h.BybitDemo, kind: kindDemo, page: 100},
	}
}
