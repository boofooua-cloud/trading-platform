package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Exchange — особенности одной биржи и рынка: адреса, подписка, разбор сообщений, история свечей.
// Берутся только минутные свечи: в них есть high/low, поэтому короткий прокол уровня не теряется,
// а сообщений меньше, чем в потоке сделок или тикеров.
type Exchange interface {
	Venue() Venue
	WSURL() string
	// SubMsgs — сообщения подписки (on) или отписки, с разбивкой на пачки
	SubMsgs(syms []string, on bool) [][]byte
	// Parse — свечи из сообщения; служебные ответы дают nil
	Parse(msg []byte) ([]Tick, error)
	// Ping — сообщение, которое биржа ждёт для поддержания связи (nil — не нужно)
	Ping() []byte
	// Klines — минутные свечи начиная с from (мс), по возрастанию времени
	Klines(ctx context.Context, c *http.Client, sym string, from int64) ([]Tick, error)
	// Symbols — все монеты рынка
	Symbols(ctx context.Context, c *http.Client) (map[string]bool, error)
}

func getJSON(ctx context.Context, c *http.Client, u string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	res, err := c.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if err != nil {
		return err
	}
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d: %.200s", res.StatusCode, body)
	}
	return json.Unmarshal(body, out)
}

// klineLimit — сколько минутных свечей запросить, чтобы покрыть время с from до сейчас.
// Меньше свечей — меньше «вес» запроса в лимитах биржи.
func klineLimit(from int64) int {
	n := int((time.Now().UnixMilli()-from)/minute) + 2
	return max(2, min(n, 1000))
}

func chunks(list []string, n int) [][]string {
	var out [][]string
	for len(list) > n {
		out = append(out, list[:n])
		list = list[n:]
	}
	if len(list) > 0 {
		out = append(out, list)
	}
	return out
}

// ---------- Binance ----------

type binance struct {
	market string
	id     int
	// адреса можно подменить в тестах
	ws, rest string
}

func newBinance(market string) *binance {
	b := &binance{market: market}
	if market == "spot" {
		b.ws = "wss://stream.binance.com:9443/stream"
		b.rest = "https://data-api.binance.vision/api/v3"
	} else {
		// у фьючерсов рыночные данные идут только по путям /market/
		b.ws = "wss://fstream.binance.com/market/stream"
		b.rest = "https://fapi.binance.com/fapi/v1"
	}
	return b
}

func (b *binance) Venue() Venue  { return Venue{"binance", b.market} }
func (b *binance) WSURL() string { return b.ws }
func (b *binance) Ping() []byte  { return nil } // Binance сам шлёт ping, библиотека отвечает pong

func (b *binance) SubMsgs(syms []string, on bool) [][]byte {
	method := "UNSUBSCRIBE"
	if on {
		method = "SUBSCRIBE"
	}
	var out [][]byte
	for _, part := range chunks(syms, 100) {
		params := make([]string, len(part))
		for i, s := range part {
			params[i] = strings.ToLower(s) + "@kline_1m"
		}
		b.id++
		msg, _ := json.Marshal(map[string]any{"method": method, "params": params, "id": b.id})
		out = append(out, msg)
	}
	return out
}

// В свече Binance есть поля, различающиеся только регистром (t/T, l/L), а encoding/json
// сопоставляет имена без учёта регистра, поэтому описаны обе пары.
type binanceKline struct {
	Start  int64  `json:"t"`
	End    int64  `json:"T"`
	Close  string `json:"c"`
	High   string `json:"h"`
	Low    string `json:"l"`
	LastID int64  `json:"L"`
}

type binanceMsg struct {
	Data struct {
		Event string       `json:"e"`
		Time  int64        `json:"E"`
		Sym   string       `json:"s"`
		K     binanceKline `json:"k"`
	} `json:"data"`
	Error *struct {
		Msg string `json:"msg"`
	} `json:"error"`
}

func (b *binance) Parse(msg []byte) ([]Tick, error) {
	var m binanceMsg
	if err := json.Unmarshal(msg, &m); err != nil {
		return nil, err
	}
	if m.Error != nil {
		return nil, fmt.Errorf("binance: %s", m.Error.Msg)
	}
	if m.Data.Event != "kline" {
		return nil, nil
	}
	k := m.Data.K
	return []Tick{{Key: SymKey{b.Venue(), m.Data.Sym}, Start: k.Start, High: parseF(k.High), Low: parseF(k.Low), Close: parseF(k.Close)}}, nil
}

func (b *binance) Klines(ctx context.Context, c *http.Client, sym string, from int64) ([]Tick, error) {
	var rows [][]any
	u := fmt.Sprintf("%s/klines?symbol=%s&interval=1m&startTime=%d&limit=%d", b.rest, url.QueryEscape(sym), from, klineLimit(from))
	if err := getJSON(ctx, c, u, &rows); err != nil {
		return nil, err
	}
	out := make([]Tick, 0, len(rows))
	for _, r := range rows {
		if len(r) < 5 {
			continue
		}
		start, _ := r[0].(float64)
		h, _ := r[2].(string)
		l, _ := r[3].(string)
		cl, _ := r[4].(string)
		out = append(out, Tick{Key: SymKey{b.Venue(), sym}, Start: int64(start), High: parseF(h), Low: parseF(l), Close: parseF(cl), Hist: true})
	}
	return out, nil
}

func (b *binance) Symbols(ctx context.Context, c *http.Client) (map[string]bool, error) {
	var rows []struct {
		Symbol string `json:"symbol"`
	}
	if err := getJSON(ctx, c, b.rest+"/ticker/price", &rows); err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, r := range rows {
		out[r.Symbol] = true
	}
	return out, nil
}

// ---------- Bybit ----------

type bybit struct {
	market   string
	category string
	ws, rest string
}

func newBybit(market string) *bybit {
	cat := "spot"
	if market == "futures" {
		cat = "linear"
	}
	return &bybit{market: market, category: cat, ws: "wss://stream.bybit.com/v5/public/" + cat, rest: "https://api.bybit.com/v5/market"}
}

func (b *bybit) Venue() Venue  { return Venue{"bybit", b.market} }
func (b *bybit) WSURL() string { return b.ws }
func (b *bybit) Ping() []byte  { return []byte(`{"op":"ping"}`) }

func (b *bybit) SubMsgs(syms []string, on bool) [][]byte {
	op := "unsubscribe"
	if on {
		op = "subscribe"
	}
	var out [][]byte
	// спот принимает не больше 10 тем в одном запросе
	for _, part := range chunks(syms, 10) {
		args := make([]string, len(part))
		for i, s := range part {
			args[i] = "kline.1." + s
		}
		msg, _ := json.Marshal(map[string]any{"op": op, "args": args})
		out = append(out, msg)
	}
	return out
}

type bybitMsg struct {
	Topic   string `json:"topic"`
	Op      string `json:"op"`
	Success *bool  `json:"success"`
	RetMsg  string `json:"ret_msg"`
	Data    []struct {
		Start int64  `json:"start"`
		Close string `json:"close"`
		High  string `json:"high"`
		Low   string `json:"low"`
	} `json:"data"`
}

func (b *bybit) Parse(msg []byte) ([]Tick, error) {
	var m bybitMsg
	if err := json.Unmarshal(msg, &m); err != nil {
		return nil, err
	}
	if m.Success != nil && !*m.Success {
		return nil, fmt.Errorf("bybit %s: %s", m.Op, m.RetMsg)
	}
	sym, ok := strings.CutPrefix(m.Topic, "kline.1.")
	if !ok {
		return nil, nil
	}
	out := make([]Tick, 0, len(m.Data))
	for _, d := range m.Data {
		out = append(out, Tick{Key: SymKey{b.Venue(), sym}, Start: d.Start, High: parseF(d.High), Low: parseF(d.Low), Close: parseF(d.Close)})
	}
	return out, nil
}

type bybitRes struct {
	RetCode int    `json:"retCode"`
	RetMsg  string `json:"retMsg"`
	Result  struct {
		List json.RawMessage `json:"list"`
	} `json:"result"`
}

func (b *bybit) Klines(ctx context.Context, c *http.Client, sym string, from int64) ([]Tick, error) {
	var res bybitRes
	u := fmt.Sprintf("%s/kline?category=%s&symbol=%s&interval=1&start=%d&limit=%d", b.rest, b.category, url.QueryEscape(sym), from, klineLimit(from))
	if err := getJSON(ctx, c, u, &res); err != nil {
		return nil, err
	}
	if res.RetCode != 0 {
		return nil, fmt.Errorf("bybit: %s", res.RetMsg)
	}
	var rows [][]string
	if err := json.Unmarshal(res.Result.List, &rows); err != nil {
		return nil, err
	}
	out := make([]Tick, 0, len(rows))
	// Bybit отдаёт свечи от новых к старым
	for i := len(rows) - 1; i >= 0; i-- {
		r := rows[i]
		if len(r) < 5 {
			continue
		}
		start, _ := strconv.ParseInt(r[0], 10, 64)
		out = append(out, Tick{Key: SymKey{b.Venue(), sym}, Start: start, High: parseF(r[2]), Low: parseF(r[3]), Close: parseF(r[4]), Hist: true})
	}
	return out, nil
}

func (b *bybit) Symbols(ctx context.Context, c *http.Client) (map[string]bool, error) {
	var res bybitRes
	if err := getJSON(ctx, c, b.rest+"/tickers?category="+b.category, &res); err != nil {
		return nil, err
	}
	if res.RetCode != 0 {
		return nil, fmt.Errorf("bybit: %s", res.RetMsg)
	}
	var rows []struct {
		Symbol string `json:"symbol"`
	}
	if err := json.Unmarshal(res.Result.List, &rows); err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, r := range rows {
		out[r.Symbol] = true
	}
	return out, nil
}
