package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strconv"
)

// Binance USDⓈ-M Futures, только чтение. Перенос extension/src/exchanges/binance.ts.
//
// История сделок отдаётся лишь по одному инструменту за запрос, окнами не длиннее 7 дней и не
// глубже 3 месяцев. Поэтому загрузка идёт в два шага: сначала история доходов (она без
// инструмента) — из неё берём фандинг и узнаём, какими инструментами и когда торговали; затем
// сделки только по этим инструментам и только за недели, где была активность.
type jBinance struct {
	x             *exHTTP
	futures, spot string
	kind          string
	page          int
}

const (
	binanceDepth   = 88 * dayMs
	bnRecvWindow   = "10000"
	bnIncomePages  = 4
	bnTasksPerCall = 8
)

// Права ключа, с которыми сборщик его не принимает.
var bnRisky = []string{
	"enableWithdrawals", "enableInternalTransfer", "permitsUniversalTransfer", "enableSpotAndMarginTrading",
	"enableMargin", "enableFutures", "enableVanillaOptions", "enablePortfolioMarginTrading", "enableFixApiTrade",
}

// Валюты, которые считаем долларом как есть.
var bnUSD = map[string]bool{"USDT": true, "USDC": true, "BUSD": true, "FDUSD": true, "BFUSD": true, "USD": true}

type bnTask struct {
	Sym  string
	Week int64
}

func (t bnTask) MarshalJSON() ([]byte, error) { return json.Marshal([]any{t.Sym, t.Week}) }
func (t *bnTask) UnmarshalJSON(b []byte) error {
	var raw []json.RawMessage
	if err := json.Unmarshal(b, &raw); err != nil || len(raw) != 2 {
		return fmt.Errorf("task")
	}
	if err := json.Unmarshal(raw[0], &t.Sym); err != nil {
		return err
	}
	return json.Unmarshal(raw[1], &t.Week)
}

type bnCursor struct {
	V          int      `json:"v"`
	Since      int64    `json:"since"`
	Until      int64    `json:"until"`
	Phase      string   `json:"phase"`
	IncomeFrom int64    `json:"incomeFrom"`
	Tasks      []bnTask `json:"tasks"`
	Total      int      `json:"total"`
}

var bnSymRe = regexp.MustCompile(`^[A-Z0-9_]{2,40}$`)

func (b *jBinance) fail(res *http.Response, body []byte) error {
	var e struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
	}
	_ = json.Unmarshal(body, &e)
	msg := httpMsg(res, e.Msg)
	switch {
	case res.StatusCode == 451 || res.StatusCode == 403:
		return jerr("geo", msg)
	case res.StatusCode == 429 || res.StatusCode == 418:
		// биржа просит остановиться: придерживаем все запросы с этого адреса
		b.x.gate.pause(retryAfter(res, 60))
		return jerr("rate", msg)
	case res.StatusCode == 401 || e.Code == -2014 || e.Code == -2015 || e.Code == -2008 || e.Code == -1022:
		return jerr("auth", msg)
	}
	return jerr("exchange", msg)
}

func (b *jBinance) syncTime(ctx context.Context) error {
	res, body, err := b.x.get(ctx, 1, b.futures+"/fapi/v1/time", nil)
	if err != nil {
		return err
	}
	if res.StatusCode != 200 {
		return b.fail(res, body)
	}
	var t struct {
		ServerTime int64 `json:"serverTime"`
	}
	_ = json.Unmarshal(body, &t)
	b.x.mu.Lock()
	if t.ServerTime > 0 {
		b.x.offset = t.ServerTime - b.x.now().UnixMilli()
	}
	b.x.synced = true
	b.x.mu.Unlock()
	return nil
}

func (b *jBinance) signedGet(ctx context.Context, c Creds, weight int, base, path string, out any, kv ...string) error {
	b.x.mu.Lock()
	synced := b.x.synced
	b.x.mu.Unlock()
	if !synced {
		if err := b.syncTime(ctx); err != nil {
			return err
		}
	}
	for attempt := 0; ; attempt++ {
		qs := query(append(append([]string{}, kv...), "recvWindow", bnRecvWindow, "timestamp", itoa(b.x.ms()))...)
		res, body, err := b.x.get(ctx, weight, base+path+"?"+qs+"&signature="+c.sign(qs), map[string]string{"X-MBX-APIKEY": c.Key})
		if err != nil {
			return err
		}
		if res.StatusCode != 200 {
			var e struct {
				Code int `json:"code"`
			}
			_ = json.Unmarshal(body, &e)
			// часы разошлись с биржей — сверяем и повторяем один раз
			if e.Code == -1021 && attempt == 0 {
				if err := b.syncTime(ctx); err != nil {
					return err
				}
				continue
			}
			return b.fail(res, body)
		}
		// близко к лимиту запросов — притормаживаем всех, пока минутное окно не сдвинется
		if used, _ := strconv.Atoi(res.Header.Get("x-mbx-used-weight-1m")); used > 1800 {
			b.x.gate.pause(8 * secondD)
		} else if used > 1200 {
			b.x.gate.pause(1500 * msD)
		}
		if err := json.Unmarshal(body, out); err != nil {
			return jerr("exchange", "json")
		}
		return nil
	}
}

func (b *jBinance) Verify(ctx context.Context, c Creds) (int64, bool, error) {
	unchecked := false
	if b.kind != kindDemo {
		var r map[string]any
		err := b.signedGet(ctx, c, 1, b.spot, "/sapi/v1/account/apiRestrictions", &r)
		switch {
		case err == nil:
			var risky []string
			for _, k := range bnRisky {
				if v, _ := r[k].(bool); v {
					risky = append(risky, k)
				}
			}
			if len(risky) > 0 {
				return 0, false, jerr("not-readonly", fmt.Sprint(risky))
			}
		case b.kind == kindCopy:
			// ключ портфеля ведущего трейдера может не читаться этим запросом — тогда права не проверены
			if code, _ := errCodeOf(err); code != "auth" && code != "exchange" {
				return 0, false, err
			}
			unchecked = true
		default:
			return 0, false, err
		}
	}
	// убеждаемся, что фьючерсный счёт этим ключом читается
	var acc map[string]any
	if err := b.signedGet(ctx, c, 5, b.futures, "/fapi/v3/account", &acc); err != nil {
		return 0, false, err
	}
	return 0, unchecked, nil
}

func (b *jBinance) Pull(ctx context.Context, c Creds, since int64, cursor json.RawMessage) (*JChunk, error) {
	var cur bnCursor
	if len(cursor) > 0 {
		if err := json.Unmarshal(cursor, &cur); err != nil || cur.V != 1 || (cur.Phase != "income" && cur.Phase != "trades") ||
			cur.Since < 0 || cur.Until < cur.Since || len(cur.Tasks) > 20000 {
			return nil, jerr("bad-request", "cursor")
		}
		for _, t := range cur.Tasks {
			if !bnSymRe.MatchString(t.Sym) || t.Week < 0 {
				return nil, jerr("bad-request", "cursor")
			}
		}
	} else {
		now := b.x.now().UnixMilli()
		start := max(since, now-binanceDepth)
		cur = bnCursor{V: 1, Since: start, Until: now, Phase: "income", IncomeFrom: start}
	}
	if cur.Phase == "income" {
		return b.pullIncome(ctx, c, cur)
	}
	return b.pullTrades(ctx, c, cur)
}

func (b *jBinance) pullIncome(ctx context.Context, c Creds, cur bnCursor) (*JChunk, error) {
	out := &JChunk{}
	tasks := map[bnTask]bool{}
	for _, t := range cur.Tasks {
		tasks[t] = true
	}
	from := cur.IncomeFrom
	done := false
	for page := 0; page < bnIncomePages && !done; page++ {
		var rows []struct {
			Symbol     string `json:"symbol"`
			IncomeType string `json:"incomeType"`
			Income     fnum   `json:"income"`
			Asset      string `json:"asset"`
			Time       int64  `json:"time"`
			TranID     fstr   `json:"tranId"`
		}
		if err := b.signedGet(ctx, c, 30, b.futures, "/fapi/v1/income", &rows, "startTime", itoa(from), "endTime", itoa(cur.Until), "limit", strconv.Itoa(b.page)); err != nil {
			return nil, err
		}
		last := from
		for _, r := range rows {
			last = max(last, r.Time)
			if r.Symbol == "" || !bnSymRe.MatchString(r.Symbol) {
				continue
			}
			switch r.IncomeType {
			case "FUNDING_FEE":
				if bnUSD[r.Asset] {
					out.Funding = append(out.Funding, JFunding{ID: "F" + string(r.TranID), T: r.Time, Sym: r.Symbol, Amt: float64(r.Income)})
				}
			case "REALIZED_PNL", "COMMISSION":
				week := (r.Time - cur.Since) / weekMs
				if week < 0 {
					continue
				}
				tasks[bnTask{r.Symbol, week}] = true
				// вход мог быть неделей раньше и без комиссии (акции с нулевой комиссией) — заглянем и туда
				if week > 0 {
					tasks[bnTask{r.Symbol, week - 1}] = true
				}
			}
		}
		if len(rows) < b.page {
			done = true
		} else if last > from {
			// следующая страница — с последнего времени включительно; повторы отсекаются по идентификатору
			from = last
		} else {
			from++
		}
	}
	list := make([]bnTask, 0, len(tasks))
	for t := range tasks {
		list = append(list, t)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Week != list[j].Week {
			return list[i].Week < list[j].Week
		}
		return list[i].Sym < list[j].Sym
	})
	cur.Tasks = list
	if done {
		cur.Phase, cur.Total = "trades", len(list)
		if len(list) == 0 {
			out.Progress = 1
			return out, nil
		}
	} else {
		cur.IncomeFrom = from
	}
	out.Next, _ = json.Marshal(cur)
	out.Progress = 0.05
	return out, nil
}

type bnTrade struct {
	ID              fstr   `json:"id"`
	Time            int64  `json:"time"`
	Side            string `json:"side"`
	Price           fnum   `json:"price"`
	Qty             fnum   `json:"qty"`
	Commission      fnum   `json:"commission"`
	CommissionAsset string `json:"commissionAsset"`
	RealizedPnl     fnum   `json:"realizedPnl"`
	Maker           bool   `json:"maker"`
	PositionSide    string `json:"positionSide"`
}

func (b *jBinance) pullTrades(ctx context.Context, c Creds, cur bnCursor) (*JChunk, error) {
	out := &JChunk{}
	tasks := cur.Tasks
	prices := map[string]map[int64]float64{}
	for n := 0; n < bnTasksPerCall && len(tasks) > 0; n++ {
		t := tasks[0]
		tasks = tasks[1:]
		start := cur.Since + t.Week*weekMs
		end := min(start+weekMs-1, cur.Until)
		seen := map[string]bool{}
		from := start
		for {
			var rows []bnTrade
			if err := b.signedGet(ctx, c, 5, b.futures, "/fapi/v1/userTrades", &rows, "symbol", t.Sym, "startTime", itoa(from), "endTime", itoa(end), "limit", strconv.Itoa(b.page)); err != nil {
				return nil, err
			}
			fresh := 0
			last := from
			for _, r := range rows {
				id := t.Sym + ":" + string(r.ID)
				if seen[id] {
					continue
				}
				seen[id] = true
				fresh++
				last = max(last, r.Time)
				fee := float64(r.Commission)
				if fee != 0 && r.CommissionAsset != "" && !bnUSD[r.CommissionAsset] {
					// комиссия не в долларах (например, в BNB) — пересчитываем по дневной цене
					m, ok := prices[r.CommissionAsset]
					if !ok {
						m = b.dailyPrices(ctx, r.CommissionAsset, start, end)
						prices[r.CommissionAsset] = m
					}
					fee *= m[r.Time/dayMs]
				}
				pnl := float64(r.RealizedPnl)
				f := JFill{ID: id, T: r.Time, Sym: t.Sym, Side: -1, Px: float64(r.Price), Qty: float64(r.Qty), Fee: fee, Pnl: &pnl, Maker: r.Maker}
				if r.Side == "BUY" {
					f.Side = 1
				}
				switch r.PositionSide {
				case "LONG":
					f.PS = "L"
				case "SHORT":
					f.PS = "S"
				}
				out.Fills = append(out.Fills, f)
			}
			if len(rows) < b.page || fresh == 0 {
				break
			}
			from = last
		}
	}
	cur.Tasks = tasks
	if len(tasks) == 0 {
		out.Progress = 1
		return out, nil
	}
	out.Next, _ = json.Marshal(cur)
	out.Progress = 0.05 + 0.95*float64(cur.Total-len(tasks))/float64(max(1, cur.Total))
	return out, nil
}

// dailyPrices — дневные цены закрытия актива в долларах. Цены нет — комиссия в этой валюте останется неучтённой.
func (b *jBinance) dailyPrices(ctx context.Context, asset string, from, to int64) map[int64]float64 {
	out := map[int64]float64{}
	if !bnSymRe.MatchString(asset) {
		return out
	}
	qs := query("symbol", asset+"USDT", "interval", "1d", "startTime", itoa(from-dayMs), "endTime", itoa(to), "limit", "20")
	res, body, err := b.x.get(ctx, 2, b.futures+"/fapi/v1/klines?"+qs, nil)
	if err != nil || res.StatusCode != 200 {
		return out
	}
	var rows [][]fnum
	if json.Unmarshal(body, &rows) != nil {
		return out
	}
	for _, r := range rows {
		if len(r) > 4 {
			out[int64(r[0])/dayMs] = float64(r[4])
		}
	}
	return out
}

func (b *jBinance) Snapshot(ctx context.Context, c Creds) (*JSnapshot, error) {
	var acc struct {
		Wallet fnum `json:"totalWalletBalance"`
		Upnl   fnum `json:"totalUnrealizedProfit"`
		Equity fnum `json:"totalMarginBalance"`
	}
	if err := b.signedGet(ctx, c, 5, b.futures, "/fapi/v3/account", &acc); err != nil {
		return nil, err
	}
	var rows []struct {
		Symbol string `json:"symbol"`
		Amt    fnum   `json:"positionAmt"`
		Entry  fnum   `json:"entryPrice"`
		Mark   fnum   `json:"markPrice"`
		Upnl   fnum   `json:"unRealizedProfit"`
	}
	if err := b.signedGet(ctx, c, 5, b.futures, "/fapi/v3/positionRisk", &rows); err != nil {
		return nil, err
	}
	s := &JSnapshot{At: b.x.now().UnixMilli(), Wallet: float64(acc.Wallet), Upnl: float64(acc.Upnl), Equity: float64(acc.Equity), Positions: []JPosition{}}
	for _, r := range rows {
		amt := float64(r.Amt)
		if amt == 0 {
			continue
		}
		p := JPosition{Sym: r.Symbol, Side: 1, Qty: amt, Entry: float64(r.Entry), Mark: float64(r.Mark), Upnl: float64(r.Upnl)}
		if amt < 0 {
			p.Side, p.Qty = -1, -amt
		}
		s.Positions = append(s.Positions, p)
	}
	return s, nil
}
