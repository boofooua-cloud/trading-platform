package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---------- учебные биржи ----------

const fakeSecret = "fake-secret-0123456789"

type fakeFill struct {
	id, sym   string
	t         int64
	side      int
	px, qty   float64
	closed    float64
	funding   bool
	fundingID string
}

// fakeExchange отвечает как Binance USDⓈ-M и Bybit V5 на запросы сборщика: проверяет подпись,
// окна времени и отдаёт историю постранично.
type fakeExchange struct {
	mu       sync.Mutex
	rows     []fakeFill
	readOnly bool
	dead     bool // ключ перестал работать
	calls    map[string]int
	now      func() time.Time
}

func sign(text string) string {
	m := hmac.New(sha256.New, []byte(fakeSecret))
	m.Write([]byte(text))
	return hex.EncodeToString(m.Sum(nil))
}

func (f *fakeExchange) add(rows ...fakeFill) {
	f.mu.Lock()
	f.rows = append(f.rows, rows...)
	sort.SliceStable(f.rows, func(i, j int) bool { return f.rows[i].t < f.rows[j].t })
	f.mu.Unlock()
}

func (f *fakeExchange) window(q map[string]string) (from, to int64) {
	from, _ = strconv.ParseInt(q["startTime"], 10, 64)
	to, _ = strconv.ParseInt(q["endTime"], 10, 64)
	return
}

func (f *fakeExchange) handler() http.Handler {
	mux := http.NewServeMux()
	// --- Binance ---
	bn := func(w http.ResponseWriter, r *http.Request) (map[string]string, bool) {
		f.mu.Lock()
		f.calls[r.URL.Path]++
		dead := f.dead
		f.mu.Unlock()
		raw := r.URL.RawQuery
		cut := strings.LastIndex(raw, "&signature=")
		if dead || r.Header.Get("X-MBX-APIKEY") != "bn-key-12345678" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"code":-2015,"msg":"Invalid API-key, IP, or permissions for action."}`)
			return nil, false
		}
		if cut < 0 || sign(raw[:cut]) != raw[cut+11:] {
			w.WriteHeader(400)
			fmt.Fprint(w, `{"code":-1022,"msg":"Signature for this request is not valid."}`)
			return nil, false
		}
		q := map[string]string{}
		for k, v := range r.URL.Query() {
			q[k] = v[0]
		}
		return q, true
	}
	mux.HandleFunc("/bnf/fapi/v1/time", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"serverTime":%d}`, f.now().UnixMilli())
	})
	mux.HandleFunc("/bns/sapi/v1/account/apiRestrictions", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := bn(w, r); ok {
			fmt.Fprintf(w, `{"enableReading":true,"enableFutures":%v,"enableWithdrawals":false}`, !f.readOnly)
		}
	})
	mux.HandleFunc("/bnf/fapi/v3/account", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := bn(w, r); ok {
			fmt.Fprint(w, `{"totalWalletBalance":"1000.5","totalUnrealizedProfit":"2.5","totalMarginBalance":"1003"}`)
		}
	})
	mux.HandleFunc("/bnf/fapi/v3/positionRisk", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := bn(w, r); ok {
			fmt.Fprint(w, `[{"symbol":"BTCUSDT","positionAmt":"-0.5","entryPrice":"100","markPrice":"95","unRealizedProfit":"2.5"},{"symbol":"ETHUSDT","positionAmt":"0"}]`)
		}
	})
	mux.HandleFunc("/bnf/fapi/v1/income", func(w http.ResponseWriter, r *http.Request) {
		q, ok := bn(w, r)
		if !ok {
			return
		}
		from, to := f.window(q)
		limit, _ := strconv.Atoi(q["limit"])
		out := []map[string]any{}
		f.mu.Lock()
		for _, x := range f.rows {
			if x.t < from || x.t > to || len(out) >= limit {
				continue
			}
			if x.funding {
				out = append(out, map[string]any{"symbol": x.sym, "incomeType": "FUNDING_FEE", "income": fmt.Sprint(x.px), "asset": "USDT", "time": x.t, "tranId": x.fundingID})
			} else {
				n, _ := strconv.Atoi(x.id)
				out = append(out, map[string]any{"symbol": x.sym, "incomeType": "COMMISSION", "income": "-0.1", "asset": "USDT", "time": x.t, "tranId": n * 10})
			}
		}
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(out)
	})
	mux.HandleFunc("/bnf/fapi/v1/userTrades", func(w http.ResponseWriter, r *http.Request) {
		q, ok := bn(w, r)
		if !ok {
			return
		}
		from, to := f.window(q)
		if to-from > weekMs {
			w.WriteHeader(400)
			fmt.Fprint(w, `{"code":-4165,"msg":"Invalid time interval"}`)
			return
		}
		limit, _ := strconv.Atoi(q["limit"])
		out := []map[string]any{}
		f.mu.Lock()
		for _, x := range f.rows {
			if x.funding || x.sym != q["symbol"] || x.t < from || x.t > to || len(out) >= limit {
				continue
			}
			side := "SELL"
			if x.side > 0 {
				side = "BUY"
			}
			n, _ := strconv.Atoi(x.id)
			out = append(out, map[string]any{"id": n, "time": x.t, "side": side, "price": fmt.Sprint(x.px), "qty": fmt.Sprint(x.qty),
				"commission": "0.1", "commissionAsset": "USDT", "realizedPnl": "0", "maker": true, "positionSide": "BOTH"})
		}
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(out)
	})

	// --- Bybit ---
	bb := func(w http.ResponseWriter, r *http.Request) bool {
		f.mu.Lock()
		f.calls[r.URL.Path]++
		dead := f.dead
		f.mu.Unlock()
		key, ts := r.Header.Get("X-BAPI-API-KEY"), r.Header.Get("X-BAPI-TIMESTAMP")
		if dead || key != "bb-key-12345678" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"retCode":10003,"retMsg":"API key is invalid."}`)
			return false
		}
		if sign(ts+key+r.Header.Get("X-BAPI-RECV-WINDOW")+r.URL.RawQuery) != r.Header.Get("X-BAPI-SIGN") {
			fmt.Fprint(w, `{"retCode":10004,"retMsg":"Error sign"}`)
			return false
		}
		return true
	}
	ok := func(w http.ResponseWriter, result any) {
		_ = json.NewEncoder(w).Encode(map[string]any{"retCode": 0, "retMsg": "OK", "result": result, "time": f.now().UnixMilli()})
	}
	mux.HandleFunc("/bb/v5/market/time", func(w http.ResponseWriter, r *http.Request) { ok(w, map[string]any{}) })
	mux.HandleFunc("/bb/v5/user/query-api", func(w http.ResponseWriter, r *http.Request) {
		if bb(w, r) {
			ro := 0
			if f.readOnly {
				ro = 1
			}
			ok(w, map[string]any{"readOnly": ro, "permissions": map[string][]string{"ContractTrade": {"Order", "Position"}},
				"expiredAt": f.now().Add(60 * 24 * time.Hour).UTC().Format(time.RFC3339)})
		}
	})
	mux.HandleFunc("/bb/v5/account/wallet-balance", func(w http.ResponseWriter, r *http.Request) {
		if bb(w, r) {
			ok(w, map[string]any{"list": []map[string]any{{"totalWalletBalance": "500", "totalEquity": "510", "totalPerpUPL": "10"}}})
		}
	})
	mux.HandleFunc("/bb/v5/position/list", func(w http.ResponseWriter, r *http.Request) {
		if bb(w, r) {
			list := []map[string]any{}
			if r.URL.Query().Get("settleCoin") == "USDT" {
				list = append(list, map[string]any{"symbol": "SOLUSDT", "side": "Buy", "size": "3", "avgPrice": "150", "markPrice": "153.33", "unrealisedPnl": "10", "leverage": "5"})
			}
			ok(w, map[string]any{"list": list})
		}
	})
	mux.HandleFunc("/bb/v5/execution/list", func(w http.ResponseWriter, r *http.Request) {
		if !bb(w, r) {
			return
		}
		q := r.URL.Query()
		from, _ := strconv.ParseInt(q.Get("startTime"), 10, 64)
		to, _ := strconv.ParseInt(q.Get("endTime"), 10, 64)
		limit, _ := strconv.Atoi(q.Get("limit"))
		skip, _ := strconv.Atoi(strings.TrimPrefix(q.Get("cursor"), "p="))
		if to-from >= weekMs {
			fmt.Fprint(w, `{"retCode":10001,"retMsg":"The time range between startTime and endTime cannot exceed 7 days."}`)
			return
		}
		var all []map[string]any
		f.mu.Lock()
		// Bybit отдаёт от новых к старым
		for i := len(f.rows) - 1; i >= 0; i-- {
			x := f.rows[i]
			if x.t < from || x.t > to {
				continue
			}
			if x.funding {
				all = append(all, map[string]any{"symbol": x.sym, "execId": x.fundingID, "execTime": fmt.Sprint(x.t), "execType": "Funding", "execFee": fmt.Sprint(-x.px), "side": "Buy", "execPrice": "0", "execQty": "0"})
				continue
			}
			side := "Sell"
			if x.side > 0 {
				side = "Buy"
			}
			all = append(all, map[string]any{"symbol": x.sym, "execId": "e-" + x.id, "execTime": fmt.Sprint(x.t), "execType": "Trade", "side": side,
				"execPrice": fmt.Sprint(x.px), "execQty": fmt.Sprint(x.qty), "execFee": "0.05", "isMaker": false, "closedSize": fmt.Sprint(x.closed)})
		}
		f.mu.Unlock()
		page := all[min(skip, len(all)):]
		next := ""
		if len(page) > limit {
			page = page[:limit]
			next = "p%3D" + strconv.Itoa(skip+limit) // как у биржи: уже закодировано для адреса
		}
		if page == nil {
			page = []map[string]any{}
		}
		ok(w, map[string]any{"list": page, "nextPageCursor": next})
	})
	return mux
}

// ---------- учебный Crypto Pay ----------

type fakePay struct {
	mu       sync.Mutex
	invoices map[int64]*cpInvoice
	next     int64
	created  []map[string]any
}

func (p *fakePay) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Crypto-Pay-API-Token") != "1:pay-token" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"ok":false,"error":{"code":401,"name":"UNAUTHORIZED"}}`)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		p.mu.Lock()
		defer p.mu.Unlock()
		switch strings.TrimPrefix(r.URL.Path, "/api/") {
		case "getMe":
			fmt.Fprint(w, `{"ok":true,"result":{"app_id":1,"name":"test"}}`)
		case "createInvoice":
			p.next++
			inv := &cpInvoice{ID: p.next, Status: "active", Payload: body["payload"].(string), URL: fmt.Sprintf("https://t.me/CryptoBot?start=IV%d", p.next)}
			p.invoices[inv.ID] = inv
			p.created = append(p.created, body)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": inv})
		case "getInvoices":
			items := []*cpInvoice{}
			for _, s := range strings.Split(body["invoice_ids"].(string), ",") {
				id, _ := strconv.ParseInt(s, 10, 64)
				if inv := p.invoices[id]; inv != nil {
					items = append(items, inv)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": map[string]any{"items": items}})
		}
	})
}

func (p *fakePay) set(id int64, status string) {
	p.mu.Lock()
	p.invoices[id].Status = status
	p.mu.Unlock()
}

// ---------- стенд ----------

// jBot — сообщения в Telegram; сборщик пишет их из нескольких горутин.
type jBot struct {
	mu   sync.Mutex
	out  []string
	rich []Msg
}

func (b *jBot) Send(chat int64, text string) {
	b.mu.Lock()
	b.out = append(b.out, text)
	b.mu.Unlock()
}

func (b *jBot) SendRich(chat int64, m Msg) {
	b.mu.Lock()
	b.out = append(b.out, m.Text)
	b.rich = append(b.rich, m)
	b.mu.Unlock()
}

func (b *jBot) all() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string{}, b.out...)
}

type jRig struct {
	t     *testing.T
	j     *Journal
	ex    *fakeExchange
	pay   *fakePay
	bot   *jBot
	now   time.Time
	dir   string
	hosts ExchangeHosts
	cfg   JConfig
}

func (r *jRig) clock() time.Time { return r.now }

func newJRig(t *testing.T, withPay bool) *jRig {
	t.Helper()
	r := &jRig{t: t, now: time.UnixMilli(1_800_000_000_000), bot: &jBot{}, dir: t.TempDir()}
	r.ex = &fakeExchange{readOnly: true, calls: map[string]int{}, now: r.clock}
	exSrv := httptest.NewServer(r.ex.handler())
	t.Cleanup(exSrv.Close)
	r.hosts = ExchangeHosts{BinanceFutures: exSrv.URL + "/bnf", BinanceSpot: exSrv.URL + "/bns", BinanceDemo: exSrv.URL + "/bnf",
		Bybit: []string{"http://127.0.0.1:1", exSrv.URL + "/bb"}, BybitDemo: []string{exSrv.URL + "/bb"}}
	vault, err := NewVault(GenMasterKey())
	if err != nil {
		t.Fatal(err)
	}
	r.cfg = JConfig{On: true, Vault: vault, Price: "5", Slots: 2, Period: 30 * 24 * time.Hour, Interval: 15 * time.Minute, Workers: 2,
		Keep: 30 * 24 * time.Hour, MaxOwners: 10, Free: map[int64]bool{}, Hosts: r.hosts, IPs: []string{"203.0.113.7"}}
	if withPay {
		r.pay = &fakePay{invoices: map[int64]*cpInvoice{}}
		paySrv := httptest.NewServer(r.pay.handler())
		t.Cleanup(paySrv.Close)
		r.cfg.PayToken, r.cfg.PayAPI = "1:pay-token", paySrv.URL
	}
	r.start(map[int64]*Owner{})
	return r
}

func (r *jRig) start(owners map[int64]*Owner) {
	store, err := NewJStore(r.dir)
	if err != nil {
		r.t.Fatal(err)
	}
	if owners == nil {
		if owners, err = store.LoadAll(); err != nil {
			r.t.Fatal(err)
		}
	}
	clients := newClients(r.hosts, &http.Client{Timeout: 5 * time.Second}, r.clock, false)
	// маленькие страницы — чтобы проверить постраничную загрузку
	for _, c := range clients {
		switch x := c.(type) {
		case *jBinance:
			x.page = 3
		case *jBybit:
			x.page = 3
		}
	}
	r.j = NewJournal(r.cfg, store, owners, r.bot, clients)
	r.j.now = r.clock
}

// syncAll запускает загрузку всех счетов, которым пора, и ждёт её конца.
func (r *jRig) syncAll() {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r.j.schedule(ctx)
	for ctx.Err() == nil {
		if r.j.Stats()["journal_busy"] == 0 {
			r.j.flush()
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	r.t.Fatal("загрузка не закончилась")
}

func (r *jRig) rows(chat int64, id string) (fills []JFill, funding []JFunding, d *JData) {
	r.t.Helper()
	d, err := r.j.Data(chat, id, 0, 0, 0)
	if err != nil {
		r.t.Fatal(err)
	}
	if json.Unmarshal(d.Fills, &fills) != nil || json.Unmarshal(d.Funding, &funding) != nil {
		r.t.Fatal("история не разбирается")
	}
	return
}

var (
	bnCreds = Creds{Key: "bn-key-12345678", Secret: fakeSecret}
	bbCreds = Creds{Key: "bb-key-12345678", Secret: fakeSecret}
)

// ---------- проверки ----------

func TestVault(t *testing.T) {
	key := GenMasterKey()
	v, _ := NewVault(key)
	sealed := v.Seal([]byte("secret"), "1|a")
	if out, err := v.Open(sealed, "1|a"); err != nil || string(out) != "secret" {
		t.Fatalf("не расшифровалось: %v", err)
	}
	if _, err := v.Open(sealed, "2|a"); err == nil {
		t.Fatal("запись другого владельца расшифровалась")
	}
	other, _ := NewVault(GenMasterKey())
	if _, err := other.Open(sealed, "1|a"); err == nil {
		t.Fatal("расшифровалось чужим главным ключом")
	}
	// то, что шифрует браузер
	pub, _ := decodeB64(v.BoxPublic())
	box, err := boxSeal(pub, []byte(`{"k":"a","s":"b"}`), "device")
	if err != nil {
		t.Fatal(err)
	}
	if out, err := v.Unbox(box, "device"); err != nil || string(out) != `{"k":"a","s":"b"}` {
		t.Fatalf("ящик не открылся: %v", err)
	}
	if _, err := v.Unbox(box, "other-device"); err == nil {
		t.Fatal("ящик открылся для другого устройства")
	}
	// тот же главный ключ даёт тот же открытый ключ — после перезапуска браузеры шифруют им же
	again, _ := NewVault(key)
	if again.BoxPublic() != v.BoxPublic() {
		t.Fatal("открытый ключ изменился")
	}
	if _, err := NewVault("short"); err == nil {
		t.Fatal("принят короткий главный ключ")
	}
}

func TestJournalBybitHistory(t *testing.T) {
	r := newJRig(t, false)
	now := r.now.UnixMilli()
	// 12 исполнений за три недели и два начисления фандинга
	for i := 0; i < 12; i++ {
		r.ex.add(fakeFill{id: strconv.Itoa(i), sym: "SOLUSDT", t: now - 20*dayMs + int64(i)*36*3600_000, side: 1 - 2*(i%2), px: 150 + float64(i), qty: 1, closed: float64(i % 2)})
	}
	r.ex.add(fakeFill{funding: true, fundingID: "fund-1", sym: "SOLUSDT", t: now - 10*dayMs, px: -0.25})
	r.ex.add(fakeFill{funding: true, fundingID: "fund-2", sym: "SOLUSDT", t: now - 9*dayMs, px: 0.5})

	v, err := r.j.AddAccount(context.Background(), 7, "ru", "bybit", kindLive, "  Основной   счёт ", bbCreds, 30)
	if err != nil {
		t.Fatal(err)
	}
	if v.Label != "Основной счёт" || v.Hint != "5678" || v.ExpiresAt == 0 {
		t.Fatalf("счёт: %+v", v)
	}
	r.syncAll()
	fills, funding, d := r.rows(7, v.ID)
	if len(fills) != 12 || len(funding) != 2 {
		t.Fatalf("исполнений %d, фандинга %d", len(fills), len(funding))
	}
	if funding[0].Amt != -0.25 && funding[1].Amt != -0.25 {
		t.Fatalf("знак фандинга: %+v", funding)
	}
	var closing *JFill
	for i := range fills {
		if fills[i].ID == "e-1" {
			closing = &fills[i]
		}
	}
	if closing == nil || closing.Closed == nil || *closing.Closed != 1 || closing.Side != -1 || closing.Fee != 0.05 {
		t.Fatalf("исполнение: %+v", closing)
	}
	if d.Snapshot == nil || d.Snapshot.Equity != 510 || len(d.Snapshot.Positions) != 1 || d.Snapshot.Positions[0].Leverage != 5 {
		t.Fatalf("состояние: %+v", d.Snapshot)
	}
	st := r.j.Status(7).Accounts[0].Status
	if st.Rev != 1 || st.PulledAt != now || st.Progress != 1 || st.Error != "" {
		t.Fatalf("ход загрузки: %+v", st)
	}

	// через 15 минут: новое исполнение; старые (с запасом назад) не повторяются
	r.ex.add(fakeFill{id: "100", sym: "SOLUSDT", t: now - 10*60_000, side: 1, px: 170, qty: 2}) // задним числом
	r.now = r.now.Add(16 * time.Minute)
	r.ex.add(fakeFill{id: "101", sym: "SOLUSDT", t: r.now.UnixMilli() - 60_000, side: -1, px: 171, qty: 2, closed: 2})
	r.syncAll()
	fills, _, d2 := r.rows(7, v.ID)
	if len(fills) != 14 {
		t.Fatalf("после догрузки исполнений %d", len(fills))
	}
	// журнал забирает только новое — с позиции, до которой дошёл
	tail, err := r.j.Data(7, v.ID, d.Gen, d.FillsPos, d.FundingPos)
	if err != nil {
		t.Fatal(err)
	}
	var fresh []JFill
	_ = json.Unmarshal(tail.Fills, &fresh)
	if len(fresh) != 2 || string(tail.Funding) != "[]" || tail.FillsPos != d2.FillsPos || tail.Rev != 2 {
		t.Fatalf("хвост: %s rev=%d", tail.Fills, tail.Rev)
	}
	// другое поколение истории — отдаётся с начала
	if again, _ := r.j.Data(7, v.ID, d.Gen+1, d.FillsPos, d.FundingPos); !bytes.Equal(again.Fills, d2.Fills) {
		t.Fatal("при смене поколения история не отдана с начала")
	}

	// ничего нового — версия не растёт
	r.now = r.now.Add(16 * time.Minute)
	r.syncAll()
	if rev := r.j.Status(7).Accounts[0].Status.Rev; rev != 2 {
		t.Fatalf("версия выросла без изменений: %d", rev)
	}
	// чужой чат счёт не видит
	if _, err := r.j.Data(8, v.ID, 0, 0, 0); err != errJNotFound {
		t.Fatalf("чужой чат: %v", err)
	}
}

func TestJournalBinanceHistory(t *testing.T) {
	r := newJRig(t, false)
	now := r.now.UnixMilli()
	// два инструмента; у BTC за одну неделю больше страницы (3) исполнений
	for i := 0; i < 8; i++ {
		r.ex.add(fakeFill{id: strconv.Itoa(1000 + i), sym: "BTCUSDT", t: now - 3*dayMs + int64(i)*3600_000, side: 1 - 2*(i%2), px: 100, qty: 0.5})
	}
	r.ex.add(fakeFill{id: "2000", sym: "ETHUSDT", t: now - 40*dayMs, side: -1, px: 3000, qty: 1})
	r.ex.add(fakeFill{funding: true, fundingID: "77", sym: "BTCUSDT", t: now - 2*dayMs, px: -1.5})
	// старше трёх месяцев — биржа не отдаёт, сборщик и не просит
	r.ex.add(fakeFill{id: "1", sym: "BTCUSDT", t: now - 120*dayMs, side: 1, px: 90, qty: 1})

	v, err := r.j.AddAccount(context.Background(), 7, "en", "binance", kindLive, "", bnCreds, 365)
	if err != nil {
		t.Fatal(err)
	}
	r.syncAll()
	fills, funding, d := r.rows(7, v.ID)
	if len(fills) != 9 || len(funding) != 1 || funding[0].ID != "F77" || funding[0].Amt != -1.5 {
		t.Fatalf("исполнений %d, фандинг %+v", len(fills), funding)
	}
	ids := map[string]bool{}
	for _, f := range fills {
		ids[f.ID] = true
		if f.Pnl == nil || !f.Maker || f.Fee != 0.1 {
			t.Fatalf("исполнение: %+v", f)
		}
	}
	if !ids["BTCUSDT:1000"] || !ids["BTCUSDT:1007"] || !ids["ETHUSDT:2000"] || ids["BTCUSDT:1"] {
		t.Fatalf("набор исполнений: %v", ids)
	}
	if d.Snapshot == nil || d.Snapshot.Wallet != 1000.5 || len(d.Snapshot.Positions) != 1 || d.Snapshot.Positions[0].Side != -1 || d.Snapshot.Positions[0].Qty != 0.5 {
		t.Fatalf("состояние: %+v", d.Snapshot)
	}
	// обычная догрузка — один запрос доходов и ни одного запроса сделок, если ничего не было
	before := r.ex.calls["/bnf/fapi/v1/userTrades"]
	r.now = r.now.Add(16 * time.Minute)
	r.syncAll()
	if got := r.ex.calls["/bnf/fapi/v1/userTrades"] - before; got > 2 {
		t.Fatalf("лишние запросы сделок при догрузке: %d", got)
	}
	if n, _, _ := r.rows(7, v.ID); len(n) != 9 {
		t.Fatalf("повторы после догрузки: %d", len(n))
	}
}

func TestJournalKeys(t *testing.T) {
	r := newJRig(t, false)
	ctx := context.Background()
	// ключ с правом торговли не принимается
	r.ex.readOnly = false
	for _, c := range []struct {
		ex    string
		creds Creds
	}{{"binance", bnCreds}, {"bybit", bbCreds}} {
		_, err := r.j.AddAccount(ctx, 7, "ru", c.ex, kindLive, "", c.creds, 30)
		if code, _ := errCodeOf(err); err == nil || code != "not-readonly" {
			t.Fatalf("%s: ключ с торговлей принят: %v", c.ex, err)
		}
	}
	// для демо-счёта права не проверяются: деньги ненастоящие
	if _, err := r.j.AddAccount(ctx, 7, "ru", "bybit", kindDemo, "демо", bbCreds, 30); err != nil {
		t.Fatalf("демо: %v", err)
	}
	r.ex.readOnly = true
	// неверный секрет
	if _, err := r.j.AddAccount(ctx, 7, "ru", "binance", kindLive, "", Creds{Key: bnCreds.Key, Secret: "wrong-secret-000"}, 30); err == nil {
		t.Fatal("неверный секрет принят")
	} else if code, _ := errCodeOf(err); code != "auth" {
		t.Fatalf("код ошибки: %s", code)
	}
	// тот же ключ дважды
	if _, err := r.j.AddAccount(ctx, 7, "ru", "bybit", kindLive, "", bbCreds, 30); err != errJDup {
		t.Fatalf("повтор ключа: %v", err)
	}
	if _, err := r.j.AddAccount(ctx, 7, "ru", "binance", kindLive, "", bnCreds, 30); err != nil {
		t.Fatal(err)
	}
	// мест больше нет (Slots = 2)
	if _, err := r.j.AddAccount(ctx, 7, "ru", "binance", kindCopy, "", Creds{Key: "another-key-1", Secret: fakeSecret}, 30); err != errJLimit {
		t.Fatalf("лимит счетов: %v", err)
	}
	// неизвестная биржа или вид счёта
	if _, err := r.j.AddAccount(ctx, 9, "ru", "okx", kindLive, "", bnCreds, 30); err == nil {
		t.Fatal("неизвестная биржа принята")
	}

	// ключи на диске — только в зашифрованном виде
	r.j.flush()
	raw, _ := os.ReadFile(filepath.Join(r.dir, "journal", "7.json"))
	if len(raw) == 0 || bytes.Contains(raw, []byte(fakeSecret)) || bytes.Contains(raw, []byte(bnCreds.Key)) {
		t.Fatal("ключ лежит на диске открытым текстом")
	}
	// и наружу не отдаются
	out, _ := json.Marshal(r.j.Status(7))
	if bytes.Contains(out, []byte(fakeSecret)) || bytes.Contains(out, []byte("sealed")) || bytes.Contains(out, []byte(bnCreds.Key)) {
		t.Fatalf("ключ в ответе: %s", out)
	}

	// ключ перестал работать: ошибка у счёта и одно сообщение в Telegram
	r.syncAll()
	r.ex.dead = true
	r.now = r.now.Add(time.Hour)
	r.syncAll()
	r.now = r.now.Add(7 * time.Hour)
	r.syncAll()
	for _, a := range r.j.Status(7).Accounts {
		if a.Status.Error != "auth" {
			t.Fatalf("ошибка счёта: %+v", a.Status)
		}
	}
	if n := len(r.bot.all()); n != 2 {
		t.Fatalf("сообщений о ключах: %d (%v)", n, r.bot.all())
	}

	// удаление счёта стирает ключ и историю
	id := r.j.Status(7).Accounts[0].ID
	if err := r.j.RemoveAccount(7, id); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(r.dir, "journal", "7", id+".fills")); err == nil {
		t.Fatal("история удалённого счёта осталась")
	}
	r.j.Wipe(7)
	if len(r.j.Status(7).Accounts) != 0 {
		t.Fatal("счета остались после полного удаления")
	}
}

func TestJournalResume(t *testing.T) {
	r := newJRig(t, false)
	now := r.now.UnixMilli()
	for i := 0; i < 10; i++ {
		r.ex.add(fakeFill{id: strconv.Itoa(i), sym: "SOLUSDT", t: now - 60*dayMs + int64(i)*5*dayMs, side: 1, px: 150, qty: 1})
	}
	v, err := r.j.AddAccount(context.Background(), 7, "ru", "bybit", kindLive, "", bbCreds, 90)
	if err != nil {
		t.Fatal(err)
	}
	r.syncAll()
	if fills, _, _ := r.rows(7, v.ID); len(fills) != 10 {
		t.Fatalf("исполнений %d", len(fills))
	}
	// сервер упал посреди дозаписи: в файле лишний хвост, которого нет в сохранённом состоянии
	path := filepath.Join(r.dir, "journal", "7", v.ID+".fills")
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	_, _ = f.WriteString(`{"id":"torn","t":1,"sym":"X","side":1,"px":1,"qty`)
	f.Close()
	r.start(nil) // перезапуск: состояние читается с диска
	fills, _, _ := r.rows(7, v.ID)
	if len(fills) != 10 {
		t.Fatalf("после перезапуска исполнений %d", len(fills))
	}
	r.ex.add(fakeFill{id: "50", sym: "SOLUSDT", t: now + 60_000, side: -1, px: 151, qty: 1})
	r.now = r.now.Add(16 * time.Minute)
	r.syncAll()
	fills, _, _ = r.rows(7, v.ID)
	if len(fills) != 11 || fills[10].ID != "e-50" {
		t.Fatalf("после перезапуска и догрузки: %d", len(fills))
	}
}

func TestJournalDepth(t *testing.T) {
	r := newJRig(t, false)
	now := r.now.UnixMilli()
	r.ex.add(fakeFill{id: "1", sym: "SOLUSDT", t: now - 100*dayMs, side: 1, px: 150, qty: 1})
	r.ex.add(fakeFill{id: "2", sym: "SOLUSDT", t: now - 20*dayMs, side: -1, px: 151, qty: 1})
	v, err := r.j.AddAccount(context.Background(), 7, "ru", "bybit", kindLive, "", bbCreds, 30)
	if err != nil {
		t.Fatal(err)
	}
	r.syncAll()
	view := func() AccountView { return r.j.Status(7).Accounts[0] }
	if fills, _, _ := r.rows(7, v.ID); len(fills) != 1 || view().Status.From != now-30*dayMs || view().DepthDays != 30 {
		t.Fatalf("за 30 дней: %d исполнений, с %d", len(fills), view().Status.From)
	}
	gen, rev := view().Gen, view().Status.Rev

	// меньше загруженного — ничего не стирается и заново не грузится
	if err := r.j.SetDepth(7, v.ID, 10); err != nil {
		t.Fatal(err)
	}
	if fills, _, _ := r.rows(7, v.ID); len(fills) != 1 || view().Gen != gen || view().Status.PulledAt == 0 {
		t.Fatal("уменьшение глубины тронуло историю")
	}

	// глубже — история загружается заново; журнал до конца загрузки видит прежнюю версию
	r.now = r.now.Add(time.Minute)
	if err := r.j.SetDepth(7, v.ID, 365); err != nil {
		t.Fatal(err)
	}
	if fills, _, _ := r.rows(7, v.ID); len(fills) != 0 || view().Gen == gen || view().Status.Rev != rev || view().Status.PulledAt != 0 {
		t.Fatalf("история не начата заново: gen %d→%d, rev %d→%d", gen, view().Gen, rev, view().Status.Rev)
	}
	r.syncAll()
	if fills, _, _ := r.rows(7, v.ID); len(fills) != 2 || view().Status.From != r.now.UnixMilli()-365*dayMs || view().Status.Rev != rev+1 {
		t.Fatalf("после догрузки: %d исполнений, с %d", len(fills), view().Status.From)
	}
	if err := r.j.SetDepth(7, v.ID, 0); err == nil {
		t.Fatal("принята глубина 0")
	}
	if err := r.j.SetDepth(7, "nope", 30); err != errJNotFound {
		t.Fatalf("чужой счёт: %v", err)
	}

	// глубже, чем отдаёт биржа, — не повод грузить заново
	gen = view().Gen
	if err := r.j.SetDepth(7, v.ID, 730); err != nil {
		t.Fatal(err)
	}
	r.syncAll()
	if view().Gen == gen || view().Status.From != r.now.UnixMilli()-bybitDepth {
		t.Fatalf("до глубины биржи не догрузилось: с %d", view().Status.From)
	}
	gen = view().Gen
	for _, d := range []int{729, 730, 400} {
		r.now = r.now.Add(16 * time.Minute)
		if err := r.j.SetDepth(7, v.ID, d); err != nil {
			t.Fatal(err)
		}
		r.syncAll()
	}
	if view().Gen != gen {
		t.Fatal("история загружена заново, хотя глубже биржа не отдаёт")
	}
}

func TestJournalDepthWhileBusy(t *testing.T) {
	r := newJRig(t, false)
	now := r.now.UnixMilli()
	r.ex.add(fakeFill{id: "1", sym: "SOLUSDT", t: now - 100*dayMs, side: 1, px: 150, qty: 1})
	r.ex.add(fakeFill{id: "2", sym: "SOLUSDT", t: now - 20*dayMs, side: -1, px: 151, qty: 1})
	v, err := r.j.AddAccount(context.Background(), 7, "ru", "bybit", kindLive, "", bbCreds, 30)
	if err != nil {
		t.Fatal(err)
	}
	r.syncAll()
	gen := r.j.Status(7).Accounts[0].Gen
	// загрузка идёт: история стирается не сразу, а когда она закончится
	r.j.mu.Lock()
	_, a := r.j.find(7, v.ID)
	a.busy = true
	r.j.mu.Unlock()
	if err := r.j.SetDepth(7, v.ID, 180); err != nil {
		t.Fatal(err)
	}
	if fills, _, _ := r.rows(7, v.ID); len(fills) != 1 || r.j.Status(7).Accounts[0].Gen != gen {
		t.Fatal("история стёрта посреди загрузки")
	}
	r.j.syncAccount(context.Background(), 7, v.ID)
	if r.j.Status(7).Accounts[0].Gen == gen {
		t.Fatal("после загрузки история не начата заново")
	}
	r.syncAll()
	if fills, _, _ := r.rows(7, v.ID); len(fills) != 2 {
		t.Fatalf("исполнений %d", len(fills))
	}
}

func TestJournalDepthLegacy(t *testing.T) {
	r := newJRig(t, false)
	r.ex.add(fakeFill{id: "1", sym: "SOLUSDT", t: r.now.UnixMilli() - 20*dayMs, side: 1, px: 150, qty: 1})
	v, err := r.j.AddAccount(context.Background(), 7, "ru", "binance", kindLive, "", bnCreds, 365)
	if err != nil {
		t.Fatal(err)
	}
	r.syncAll()
	added := r.j.Status(7).Accounts[0].AddedAt
	// Binance глубже 88 дней не отдаёт
	if from := r.j.Status(7).Accounts[0].Status.From; from != added-binanceDepth {
		t.Fatalf("с %d, ждали %d", from, added-binanceDepth)
	}
	// счёт загружен до того, как сервер запоминал начало истории: оно считается от даты добавления
	r.j.mu.Lock()
	_, a := r.j.find(7, v.ID)
	a.St.From = 0
	a.DepthDays = 30
	r.j.mu.Unlock()
	if from := r.j.Status(7).Accounts[0].Status.From; from != added-30*dayMs {
		t.Fatalf("старый счёт: с %d", from)
	}
	r.now = r.now.Add(time.Hour)
	if err := r.j.SetDepth(7, v.ID, 10); err != nil {
		t.Fatal(err)
	}
	if from := r.j.Status(7).Accounts[0].Status.From; from != added-30*dayMs {
		t.Fatalf("после уменьшения глубины начало сдвинулось: %d", from)
	}
}

func TestJournalSubscription(t *testing.T) {
	r := newJRig(t, true)
	ctx := context.Background()
	day := 24 * time.Hour
	// без оплаты счёт не добавить
	if _, err := r.j.AddAccount(ctx, 7, "ru", "bybit", kindLive, "", bbCreds, 30); err != errJInactive {
		t.Fatalf("без подписки: %v", err)
	}
	url, err := r.j.Pay(ctx, 7, "ru", 0)
	if err != nil || !strings.HasPrefix(url, "https://t.me/") {
		t.Fatalf("счёт: %v %s", err, url)
	}
	req := r.pay.created[0]
	if req["amount"] != "5" || req["fiat"] != "USD" || req["currency_type"] != "fiat" || req["payload"] != "7" {
		t.Fatalf("запрос счёта: %v", req)
	}
	// повторный запрос отдаёт тот же счёт
	if again, _ := r.j.Pay(ctx, 7, "ru", 0); again != url || len(r.pay.created) != 1 {
		t.Fatal("выставлен второй счёт при действующем первом")
	}
	r.j.checkInvoices(ctx)
	if r.j.Status(7).Active {
		t.Fatal("подписка включилась без оплаты")
	}
	// чужой счёт с подставленным получателем не засчитывается
	r.pay.mu.Lock()
	r.pay.invoices[99] = &cpInvoice{ID: 99, Status: "paid", Payload: "8"}
	r.pay.mu.Unlock()
	r.pay.set(1, "paid")
	r.j.checkInvoices(ctx)
	r.j.checkInvoices(ctx) // второй раз тот же счёт не продлевает
	s := r.j.Status(7)
	if !s.Active || s.PaidUntil != r.now.Add(30*day).UnixMilli() || s.Invoice != "" {
		t.Fatalf("после оплаты: %+v", s)
	}
	if r.j.Status(8).Active {
		t.Fatal("подписка включилась у чужого чата")
	}
	if msgs := r.bot.all(); len(msgs) != 1 || !strings.Contains(msgs[0], "Оплата получена") {
		t.Fatalf("сообщение об оплате: %v", msgs)
	}
	v, err := r.j.AddAccount(ctx, 7, "ru", "bybit", kindLive, "", bbCreds, 30)
	if err != nil {
		t.Fatal(err)
	}
	r.syncAll()

	// продление до конца срока прибавляется к оставшемуся
	r.now = r.now.Add(28 * day)
	r.j.housekeeping()
	if msgs := r.bot.all(); !strings.Contains(msgs[len(msgs)-1], "заканчивается") {
		t.Fatalf("напоминание: %v", msgs)
	}
	if _, err := r.j.Pay(ctx, 7, "ru", 0); err != nil {
		t.Fatal(err)
	}
	r.pay.set(2, "paid")
	r.j.checkInvoices(ctx)
	if got := r.j.Status(7).PaidUntil; got != r.now.Add(32*day).UnixMilli() {
		t.Fatalf("продление: %d", got)
	}

	// подписка закончилась: счёт не обновляется, но собранное отдаётся
	r.now = r.now.Add(33 * day)
	r.j.housekeeping()
	calls := r.ex.calls["/bb/v5/execution/list"]
	r.syncAll()
	if r.ex.calls["/bb/v5/execution/list"] != calls {
		t.Fatal("счёт обновляется без подписки")
	}
	if _, err := r.j.Data(7, v.ID, 0, 0, 0); err != nil {
		t.Fatalf("собранное недоступно: %v", err)
	}
	if err := r.j.Refresh(7, v.ID); err != errJInactive {
		t.Fatalf("обновление без подписки: %v", err)
	}
	// давно не оплачено: предупреждение, затем ключи и история удаляются
	r.now = r.now.Add(28 * day)
	r.j.housekeeping()
	r.now = r.now.Add(4 * day)
	r.j.housekeeping()
	if len(r.j.Status(7).Accounts) != 0 {
		t.Fatal("данные не удалены")
	}
	if _, err := os.Stat(filepath.Join(r.dir, "journal", "7.json")); err == nil {
		t.Fatal("файл владельца остался")
	}
	msgs := strings.Join(r.bot.all(), "\n")
	for _, want := range []string{"закончилась", "Через три дня", "удалены с сервера"} {
		if !strings.Contains(msgs, want) {
			t.Fatalf("нет сообщения «%s»: %s", want, msgs)
		}
	}
}

// Запись, сделанная до появления сроков (один счёт в поле invoice), читается и оплачивается.
func TestJournalLegacyInvoice(t *testing.T) {
	r := newJRig(t, true)
	r.pay.invoices[5] = &cpInvoice{ID: 5, Status: "paid", Payload: "7"}
	r.start(map[int64]*Owner{7: {Chat: 7, Lang: "ru", Invoice: &JInvoice{ID: 5, URL: "https://t.me/x", Expires: r.now.Add(time.Hour).UnixMilli()}}})
	r.j.checkInvoices(context.Background())
	if s := r.j.Status(7); !s.Active || s.PaidUntil != r.now.Add(30*24*time.Hour).UnixMilli() {
		t.Fatalf("старый счёт: %+v", s)
	}
	if periodText("ru", 30) != "30 дней" || periodText("ru", 180) != "6 месяцев" || periodText("ru", 60) != "2 месяца" || periodText("en", 180) != "6 months" || periodText("ru", 21) != "21 день" {
		t.Fatal("срок словами")
	}
}

func TestJournalFreeAndTrial(t *testing.T) {
	r := newJRig(t, true)
	r.cfg.Free[5] = true
	r.cfg.Trial, r.cfg.TrialEvery = 7*24*time.Hour, 180*24*time.Hour
	r.start(map[int64]*Owner{})
	ctx := context.Background()
	if _, err := r.j.AddAccount(ctx, 5, "ru", "bybit", kindLive, "", bbCreds, 30); err != nil {
		t.Fatalf("бесплатный чат: %v", err)
	}
	if _, err := r.j.Pay(ctx, 5, "ru", 0); err != errJNoPay {
		t.Fatalf("счёт бесплатному чату: %v", err)
	}
	// пробный срок: сам не включается, его включает пользователь
	if _, err := r.j.AddAccount(ctx, 6, "ru", "bybit", kindLive, "", bbCreds, 30); err != errJInactive {
		t.Fatalf("без пробного срока: %v", err)
	}
	if s := r.j.Status(6); s.Trial != 7 || s.Active {
		t.Fatalf("пробный срок доступен: %+v", s)
	}
	if r.j.Status(5).Trial != 0 {
		t.Fatal("пробный срок предложен бесплатному чату")
	}
	until, ok := r.j.StartTrial(6, "ru")
	if !ok || until != r.now.Add(7*24*time.Hour).UnixMilli() {
		t.Fatalf("включение пробного срока: %v %d", ok, until)
	}
	if _, err := r.j.AddAccount(ctx, 6, "ru", "bybit", kindLive, "", bbCreds, 30); err != nil {
		t.Fatalf("счёт на пробном сроке: %v", err)
	}
	if s := r.j.Status(6); !s.Active || s.Free || s.Trial != 0 {
		t.Fatalf("на пробном сроке: %+v", s)
	}
	// второй раз подряд нельзя — ни во время срока, ни сразу после
	if _, ok := r.j.StartTrial(6, "ru"); ok {
		t.Fatal("пробный срок включён повторно")
	}
	r.now = r.now.Add(20 * 24 * time.Hour)
	if _, ok := r.j.StartTrial(6, "ru"); ok || r.j.Status(6).Trial != 0 {
		t.Fatal("пробный срок включён второй раз за полгода")
	}
	if _, ok := r.j.TrialOffer(6, "ru"); ok {
		t.Fatal("пробный срок предложен раньше чем через полгода")
	}
	// через полгода после прошлого — снова можно, если подписки нет
	r.now = r.now.Add(170 * 24 * time.Hour)
	if m, ok := r.j.TrialOffer(6, "ru"); !ok || !strings.Contains(m.Text, "7 дней бесплатно") || m.Rows[0][0].Data != "/trial" {
		t.Fatalf("предложение через полгода: %v %+v", ok, m)
	}
	if _, ok := r.j.StartTrial(6, "ru"); !ok {
		t.Fatal("через полгода пробный срок не включился")
	}
}

// ---------- API ----------

func TestJournalAPI(t *testing.T) {
	r := newJRig(t, true)
	er := newRig(t)
	api := NewAPI(er.e.cfg, er.e, "tvx_bot", nil)
	api.cfg.Origins = []string{"https://app.example"}
	api.Journal = r.j
	srv := httptest.NewServer(api.Handler())
	defer srv.Close()
	runEngine(t, er.e)

	call := func(method, path, token string, body any) (int, map[string]any) {
		t.Helper()
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, srv.URL+path, rd)
		req.Header.Set("Origin", "https://app.example")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out map[string]any
		var src io.Reader = res.Body
		if res.Header.Get("Content-Encoding") == "gzip" {
			src, _ = gzip.NewReader(res.Body)
		}
		_ = json.NewDecoder(src).Decode(&out)
		return res.StatusCode, out
	}

	code, info := call("GET", "/v1/journal/info", "", nil)
	if code != 200 || info["on"] != true || info["pay"] != true || info["price"] != "5" || info["key"] == "" {
		t.Fatalf("info: %d %v", code, info)
	}
	if code, _ := call("GET", "/v1/journal", "", nil); code != 401 {
		t.Fatalf("без ключа: %d", code)
	}
	// подключение через бота, начатое из журнала
	_, link := call("POST", "/v1/link", "", map[string]string{"lang": "ru", "for": "journal"})
	token := link["token"].(string)
	if _, st := call("GET", "/v1/journal", token, nil); st["telegram"] != false {
		t.Fatalf("до Start: %v", st)
	}
	if code, out := call("POST", "/v1/journal/pay", token, nil); code != 409 || out["error"] != "no_telegram" {
		t.Fatalf("оплата без Telegram: %d %v", code, out)
	}
	var reply string
	startCode := strings.TrimPrefix(link["url"].(string), "https://t.me/tvx_bot?start=")
	er.e.Do(func() { reply = er.e.Start(42, startCode, "ru") })
	if !strings.Contains(reply, "журнал сделок подключён") {
		t.Fatalf("ответ бота: %s", reply)
	}
	_, st := call("GET", "/v1/journal", token, nil)
	if st["telegram"] != true || st["active"] != false || st["slots"] != float64(2) {
		t.Fatalf("состояние: %v", st)
	}

	pub, _ := decodeB64(info["key"].(string))
	seal := func(c Creds, device string) string {
		raw, _ := json.Marshal(c)
		box, _ := boxSeal(pub, raw, HashToken(device))
		return box
	}
	add := map[string]any{"exchange": "bybit", "kind": "live", "label": "Мой", "box": seal(bbCreds, token), "depthDays": 30}
	if code, out := call("POST", "/v1/journal/accounts", token, add); code != 402 || out["error"] != "inactive" {
		t.Fatalf("счёт без подписки: %d %v", code, out)
	}
	code, payOut := call("POST", "/v1/journal/pay", token, nil)
	if code != 200 || payOut["url"] == "" {
		t.Fatalf("оплата: %d %v", code, payOut)
	}
	r.pay.set(1, "paid")
	r.j.checkInvoices(t.Context())

	// ключ, зашифрованный для другого устройства, не принимается
	bad := map[string]any{"exchange": "bybit", "kind": "live", "box": seal(bbCreds, "another-device-token-0000000000000000000000")}
	if code, out := call("POST", "/v1/journal/accounts", token, bad); code != 400 || out["error"] != "bad_box" {
		t.Fatalf("чужой ящик: %d %v", code, out)
	}
	// ключ с правом торговли — понятный отказ
	r.ex.readOnly = false
	if code, out := call("POST", "/v1/journal/accounts", token, add); code != 422 || out["code"] != "not-readonly" {
		t.Fatalf("ключ с торговлей: %d %v", code, out)
	}
	r.ex.readOnly = true
	r.ex.add(fakeFill{id: "1", sym: "SOLUSDT", t: r.now.UnixMilli() - dayMs, side: 1, px: 150, qty: 1})
	code, acc := call("POST", "/v1/journal/accounts", token, add)
	if code != 200 || acc["label"] != "Мой" || acc["hint"] != "5678" || acc["sealed"] != nil {
		t.Fatalf("счёт: %d %v", code, acc)
	}
	id := acc["id"].(string)
	r.syncAll()
	code, data := call("GET", "/v1/journal/accounts/"+id+"/data?gen=0&f=0&u=0", token, nil)
	if code != 200 || len(data["fills"].([]any)) != 1 || data["more"] != false || data["snapshot"] == nil {
		t.Fatalf("история: %d %v", code, data)
	}
	if code, _ := call("PATCH", "/v1/journal/accounts/"+id, token, map[string]string{"label": "Новое имя"}); code != 200 {
		t.Fatalf("переименование: %d", code)
	}
	if code, _ := call("PATCH", "/v1/journal/accounts/"+id, token, map[string]int{"depthDays": 0}); code != 400 {
		t.Fatalf("глубина 0: %d", code)
	}
	if code, _ := call("PATCH", "/v1/journal/accounts/"+id, token, map[string]any{}); code != 400 {
		t.Fatalf("пустая правка: %d", code)
	}
	if code, _ := call("PATCH", "/v1/journal/accounts/"+id, token, map[string]int{"depthDays": 7}); code != 200 {
		t.Fatalf("глубина: %d", code)
	}
	if code, _ := call("POST", "/v1/journal/accounts/"+id+"/refresh", token, nil); code != 200 {
		t.Fatalf("обновление: %d", code)
	}
	_, st = call("GET", "/v1/journal", token, nil)
	if list := st["accounts"].([]any); len(list) != 1 || list[0].(map[string]any)["label"] != "Новое имя" || st["active"] != true {
		t.Fatalf("состояние: %v", st)
	}

	// другое устройство другого чата чужой счёт не видит
	_, link2 := call("POST", "/v1/link", "", map[string]string{"lang": "en"})
	er.e.Do(func() { er.e.Start(43, strings.TrimPrefix(link2["url"].(string), "https://t.me/tvx_bot?start="), "en") })
	other := link2["token"].(string)
	for _, p := range []string{"/data", ""} {
		method := "GET"
		if p == "" {
			method = "DELETE"
		}
		if code, _ := call(method, "/v1/journal/accounts/"+id+p, other, nil); code != 404 {
			t.Fatalf("чужой счёт %s: %d", method, code)
		}
	}
	if code, _ := call("GET", "/v1/journal/accounts/..%2f..%2f7/data", token, nil); code == 200 {
		t.Fatal("принят идентификатор счёта с путём")
	}
	if code, _ := call("DELETE", "/v1/journal/accounts/"+id, token, nil); code != 200 {
		t.Fatalf("удаление: %d", code)
	}
	if code, _ := call("DELETE", "/v1/journal", token, nil); code != 200 {
		t.Fatalf("полное удаление: %d", code)
	}
}
