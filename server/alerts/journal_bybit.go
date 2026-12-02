package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// Bybit V5, только чтение: бессрочные контракты с расчётами в USDT и USDC (category=linear).
// Перенос extension/src/exchanges/bybit.ts.
//
// История исполнений отдаётся окнами не длиннее 7 дней, по 100 записей на страницу, глубиной
// до двух лет. Фандинг приходит в том же списке (execType=Funding).
type jBybit struct {
	x     *exHTTP
	hosts []string
	kind  string
	page  int
	// какой из адресов ответил в прошлый раз
	preferred int
}

const (
	bybitDepth     = 729 * dayMs
	bbRecvWindow   = "10000"
	bbPagesPerCall = 10
	secondD        = time.Second
	msD            = time.Millisecond
)

// Виды исполнений, которые меняют позицию.
var bbTradeTypes = map[string]bool{"Trade": true, "AdlTrade": true, "BustTrade": true, "Delivery": true, "BlockTrade": true, "MovePosition": true}

type bbCursor struct {
	V     int    `json:"v"`
	Since int64  `json:"since"`
	Until int64  `json:"until"`
	From  int64  `json:"from"`
	Page  string `json:"page"`
}

type bbRes struct {
	RetCode int             `json:"retCode"`
	RetMsg  string          `json:"retMsg"`
	Result  json.RawMessage `json:"result"`
	Time    int64           `json:"time"`
}

func retryAfter(res *http.Response, def int) time.Duration {
	if v, err := strconv.Atoi(res.Header.Get("Retry-After")); err == nil && v > 0 && v < 3600 {
		return time.Duration(v) * time.Second
	}
	return time.Duration(def) * time.Second
}

func (b *jBybit) get(ctx context.Context, pathAndQuery string, headers map[string]string) (*http.Response, []byte, error) {
	var lastErr error
	b.x.mu.Lock()
	pref := b.preferred
	b.x.mu.Unlock()
	for i := range b.hosts {
		idx := (pref + i) % len(b.hosts)
		res, body, err := b.x.get(ctx, 1, b.hosts[idx]+pathAndQuery, headers)
		if err == nil {
			b.x.mu.Lock()
			b.preferred = idx
			b.x.mu.Unlock()
			return res, body, nil
		}
		lastErr = err
	}
	return nil, nil, lastErr
}

func (b *jBybit) fail(res *http.Response, r *bbRes) error {
	msg := httpMsg(res, r.RetMsg)
	c := r.RetCode
	switch {
	case res.StatusCode == 401 || c == 10003 || c == 10004 || c == 10005 || c == 10010 || c == 33004:
		return jerr("auth", msg)
	case res.StatusCode == 429 || c == 10006 || c == 10018:
		b.x.gate.pause(retryAfter(res, 10))
		return jerr("rate", msg)
	case res.StatusCode == 403 || res.StatusCode == 451:
		return jerr("geo", msg)
	case c == 10032:
		// запрос не поддерживается для демо-счёта
		return jerr("unsupported", msg)
	}
	return jerr("exchange", msg)
}

func (b *jBybit) syncTime(ctx context.Context) error {
	res, body, err := b.get(ctx, "/v5/market/time", nil)
	if err != nil {
		return err
	}
	var r bbRes
	_ = json.Unmarshal(body, &r)
	if res.StatusCode != 200 {
		return b.fail(res, &r)
	}
	b.x.mu.Lock()
	if r.Time > 0 {
		b.x.offset = r.Time - b.x.now().UnixMilli()
	}
	b.x.synced = true
	b.x.mu.Unlock()
	return nil
}

// recode — метка страницы в виде, годном для адреса, вне зависимости от того, закодирована ли она уже.
func recode(cursor string) string {
	if dec, err := url.QueryUnescape(cursor); err == nil {
		cursor = dec
	}
	return url.QueryEscape(cursor)
}

func (b *jBybit) signedGet(ctx context.Context, c Creds, path string, out any, rawCursor string, kv ...string) error {
	b.x.mu.Lock()
	synced := b.x.synced
	b.x.mu.Unlock()
	if !synced {
		if err := b.syncTime(ctx); err != nil {
			return err
		}
	}
	for attempt := 0; ; attempt++ {
		qs := query(kv...)
		if rawCursor != "" {
			if qs != "" {
				qs += "&"
			}
			qs += "cursor=" + recode(rawCursor)
		}
		ts := itoa(b.x.ms())
		full := path
		if qs != "" {
			full += "?" + qs
		}
		res, body, err := b.get(ctx, full, map[string]string{
			"X-BAPI-API-KEY": c.Key, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": bbRecvWindow,
			"X-BAPI-SIGN": c.sign(ts + c.Key + bbRecvWindow + qs),
		})
		if err != nil {
			return err
		}
		var r bbRes
		parsed := json.Unmarshal(body, &r) == nil
		if parsed && r.RetCode == 10002 && attempt == 0 {
			if err := b.syncTime(ctx); err != nil {
				return err
			}
			continue
		}
		if res.StatusCode != 200 || !parsed || r.RetCode != 0 {
			return b.fail(res, &r)
		}
		if len(r.Result) == 0 {
			return nil
		}
		if err := json.Unmarshal(r.Result, out); err != nil {
			return jerr("exchange", "json")
		}
		return nil
	}
}

func (b *jBybit) Verify(ctx context.Context, c Creds) (int64, bool, error) {
	var r struct {
		ReadOnly    *int                `json:"readOnly"`
		Permissions map[string][]string `json:"permissions"`
		ExpiredAt   string              `json:"expiredAt"`
	}
	err := b.signedGet(ctx, c, "/v5/user/query-api", &r, "")
	if err != nil {
		code, _ := errCodeOf(err)
		// у демо-счёта сведений о ключе может не быть — достаточно того, что счёт им читается
		if b.kind != kindDemo || code == "auth" || code == "geo" || code == "network" || code == "rate" {
			return 0, false, err
		}
	} else if b.kind != kindDemo && (r.ReadOnly == nil || *r.ReadOnly != 1) {
		var perms []string
		for _, list := range r.Permissions {
			perms = append(perms, list...)
		}
		if len(perms) == 0 {
			perms = []string{"ReadWrite"}
		}
		if len(perms) > 12 {
			perms = perms[:12]
		}
		b, _ := json.Marshal(perms)
		return 0, false, jerr("not-readonly", string(b))
	}
	// счёт читается?
	var list struct {
		List []json.RawMessage `json:"list"`
	}
	if err := b.signedGet(ctx, c, "/v5/position/list", &list, "", "category", "linear", "settleCoin", "USDT", "limit", "1"); err != nil {
		return 0, false, err
	}
	// ключи с привязкой к IP бессрочные: биржа отдаёт для них дату из прошлого или пустую
	var exp int64
	if t, perr := time.Parse(time.RFC3339, r.ExpiredAt); perr == nil && t.After(b.x.now()) {
		exp = t.UnixMilli()
	}
	return exp, false, nil
}

func (b *jBybit) Pull(ctx context.Context, c Creds, since int64, cursor json.RawMessage) (*JChunk, error) {
	var cur bbCursor
	if len(cursor) > 0 {
		if err := json.Unmarshal(cursor, &cur); err != nil || cur.V != 1 || cur.Since < 0 || cur.Until < cur.Since || cur.From < cur.Since || len(cur.Page) > 2000 {
			return nil, jerr("bad-request", "cursor")
		}
	} else {
		now := b.x.now().UnixMilli()
		start := max(since, now-bybitDepth)
		cur = bbCursor{V: 1, Since: start, Until: now, From: start}
	}
	out := &JChunk{}
	end := min(cur.From+weekMs-1, cur.Until)
	page := cur.Page
	more := false
	for n := 0; n < bbPagesPerCall; n++ {
		var r struct {
			List []struct {
				Symbol     string  `json:"symbol"`
				ExecID     string  `json:"execId"`
				ExecTime   fnum    `json:"execTime"`
				ExecType   string  `json:"execType"`
				Side       string  `json:"side"`
				ExecPrice  fnum    `json:"execPrice"`
				ExecQty    fnum    `json:"execQty"`
				ExecFee    fnum    `json:"execFee"`
				IsMaker    bool    `json:"isMaker"`
				ClosedSize *string `json:"closedSize"`
			} `json:"list"`
			Next string `json:"nextPageCursor"`
		}
		if err := b.signedGet(ctx, c, "/v5/execution/list", &r, page, "category", "linear", "startTime", itoa(cur.From), "endTime", itoa(end), "limit", strconv.Itoa(b.page)); err != nil {
			return nil, err
		}
		for _, x := range r.List {
			if x.Symbol == "" || x.ExecID == "" || len(x.Symbol) > 40 || len(x.ExecID) > 80 {
				continue
			}
			t := int64(x.ExecTime)
			if x.ExecType == "Funding" {
				// у фандинга execFee положителен, когда платим мы
				out.Funding = append(out.Funding, JFunding{ID: x.ExecID, T: t, Sym: x.Symbol, Amt: -float64(x.ExecFee)})
			} else if bbTradeTypes[x.ExecType] {
				f := JFill{ID: x.ExecID, T: t, Sym: x.Symbol, Side: -1, Px: float64(x.ExecPrice), Qty: float64(x.ExecQty), Fee: float64(x.ExecFee), Maker: x.IsMaker}
				if x.Side == "Buy" {
					f.Side = 1
				}
				if x.ClosedSize != nil && *x.ClosedSize != "" {
					v, _ := strconv.ParseFloat(*x.ClosedSize, 64)
					f.Closed = &v
				}
				out.Fills = append(out.Fills, f)
			}
		}
		page = r.Next
		more = page != "" && len(r.List) > 0
		if !more {
			break
		}
	}
	switch {
	case more:
		cur.Page = page
	case cur.From+weekMs <= cur.Until:
		cur.From, cur.Page = cur.From+weekMs, ""
	default:
		out.Progress = 1
		return out, nil
	}
	out.Next, _ = json.Marshal(cur)
	out.Progress = min(0.99, float64(cur.From-cur.Since)/float64(max(1, cur.Until-cur.Since)))
	return out, nil
}

func (b *jBybit) Snapshot(ctx context.Context, c Creds) (*JSnapshot, error) {
	s := &JSnapshot{Positions: []JPosition{}}
	var w struct {
		List []struct {
			Wallet fnum `json:"totalWalletBalance"`
			Equity fnum `json:"totalEquity"`
			Upnl   fnum `json:"totalPerpUPL"`
		} `json:"list"`
	}
	if err := b.signedGet(ctx, c, "/v5/account/wallet-balance", &w, "", "accountType", "UNIFIED"); err != nil {
		// у счёта старого типа единого баланса нет — показываем позиции без него
		if code, _ := errCodeOf(err); code != "exchange" && code != "unsupported" {
			return nil, err
		}
	} else if len(w.List) > 0 {
		s.Wallet, s.Equity, s.Upnl = float64(w.List[0].Wallet), float64(w.List[0].Equity), float64(w.List[0].Upnl)
	}
	for _, coin := range []string{"USDT", "USDC"} {
		var r struct {
			List []struct {
				Symbol   string `json:"symbol"`
				Side     string `json:"side"`
				Size     fnum   `json:"size"`
				Avg      fnum   `json:"avgPrice"`
				Mark     fnum   `json:"markPrice"`
				Upnl     fnum   `json:"unrealisedPnl"`
				Leverage fnum   `json:"leverage"`
			} `json:"list"`
		}
		if err := b.signedGet(ctx, c, "/v5/position/list", &r, "", "category", "linear", "settleCoin", coin, "limit", "200"); err != nil {
			return nil, err
		}
		for _, p := range r.List {
			if p.Size == 0 || (p.Side != "Buy" && p.Side != "Sell") {
				continue
			}
			pos := JPosition{Sym: p.Symbol, Side: 1, Qty: float64(p.Size), Entry: float64(p.Avg), Mark: float64(p.Mark), Upnl: float64(p.Upnl), Leverage: float64(p.Leverage)}
			if p.Side == "Sell" {
				pos.Side = -1
			}
			s.Positions = append(s.Positions, pos)
		}
	}
	if s.Equity == 0 && s.Wallet == 0 {
		s.Upnl = 0
		for _, p := range s.Positions {
			s.Upnl += p.Upnl
		}
	}
	s.At = b.x.now().UnixMilli()
	return s, nil
}
