package main

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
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

type fakePusher struct{ out []pushPayload }

func (p *fakePusher) Push(key string, sub PushSub, msg pushPayload) { p.out = append(p.out, msg) }

type apiRig struct {
	t   *testing.T
	r   *rig
	srv *httptest.Server
	pu  *fakePusher
}

func newAPIRig(t *testing.T) *apiRig {
	r := newRig(t)
	cfg := Config{Origins: []string{"https://app.example"}, MaxAlerts: 10, MaxUsers: 10}
	r.e.cfg = cfg
	pu := &fakePusher{}
	r.e.Pusher = pu
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go r.e.Run(ctx)
	v, err := loadVAPID(t.TempDir(), "", "https://app.example")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(NewAPI(cfg, r.e, "test_bot", v).Handler())
	t.Cleanup(srv.Close)
	return &apiRig{t, r, srv, pu}
}

func (a *apiRig) do(method, path, token, body, origin string) (*http.Response, map[string]any) {
	a.t.Helper()
	req, _ := http.NewRequest(method, a.srv.URL+path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		a.t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res, out
}

const app = "https://app.example"

func TestAPITelegram(t *testing.T) {
	a := newAPIRig(t)
	res, _ := a.do("OPTIONS", "/v1/alerts", "", "", app)
	if res.StatusCode != 204 || res.Header.Get("Access-Control-Allow-Origin") != app || !strings.Contains(res.Header.Get("Access-Control-Allow-Methods"), "PUT") {
		t.Fatalf("preflight: %d %v", res.StatusCode, res.Header)
	}
	if res, _ := a.do("POST", "/v1/link", "", `{}`, "https://evil.example"); res.StatusCode != 403 {
		t.Fatalf("чужой сайт: %d", res.StatusCode)
	}

	res, out := a.do("POST", "/v1/link", "", `{"lang":"en"}`, app)
	token, _ := out["token"].(string)
	link, _ := out["url"].(string)
	if res.StatusCode != 200 || len(token) < 40 || !strings.HasPrefix(link, "https://t.me/test_bot?start=") {
		t.Fatalf("ссылка: %d %v", res.StatusCode, out)
	}
	if res.Header.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(res.Header.Get("Content-Security-Policy"), "default-src 'none'") {
		t.Fatalf("заголовки безопасности: %v", res.Header)
	}
	if res, out := a.do("GET", "/v1/me", token, "", ""); res.StatusCode != 200 || out["device"] != false {
		t.Fatalf("до Start: %d %v", res.StatusCode, out)
	}
	code := strings.TrimPrefix(link, "https://t.me/test_bot?start=")
	a.r.e.Do(func() { a.r.e.Start(42, code, "en") })
	if res, out := a.do("GET", "/v1/me", token, "", ""); res.StatusCode != 200 || out["telegram"] != true || out["push"] != false {
		t.Fatalf("после Start: %d %v", res.StatusCode, out)
	}

	body := `{"alerts":[{"id":"a1","exchange":"bybit","market":"spot","symbol":"ethusdt","price":2500,"dir":"down","armed":5}]}`
	res, out = a.do("PUT", "/v1/alerts", token, body, app)
	if res.StatusCode != 200 || out["watching"] != float64(1) || res.Header.Get("Access-Control-Allow-Origin") == "" {
		t.Fatalf("синхронизация: %d %v", res.StatusCode, out)
	}
	if res, _ := a.do("PUT", "/v1/alerts", token, `не json`, ""); res.StatusCode != 400 {
		t.Fatalf("плохое тело: %d", res.StatusCode)
	}
	if res, _ := a.do("POST", "/v1/test", token, "", ""); res.StatusCode != 200 {
		t.Fatalf("тест: %d", res.StatusCode)
	}
	if res, out := a.do("DELETE", "/v1/telegram", token, "", ""); res.StatusCode != 200 || out["device"] != false {
		t.Fatalf("отвязка Telegram без пушей удаляет устройство: %d %v", res.StatusCode, out)
	}
	if res, _ := a.do("GET", "/v1/me", token, "", ""); res.StatusCode != 401 {
		t.Fatalf("после отключения: %d", res.StatusCode)
	}
	var texts []string
	a.r.e.Do(func() {
		for _, s := range a.r.bot.out {
			texts = append(texts, s.text)
		}
	})
	if len(texts) != 2 || !strings.Contains(texts[0], "Test") || !strings.Contains(texts[1], "disconnected") {
		t.Fatalf("сообщения в Telegram: %q", texts)
	}
	// счётчики видны только изнутри (в тесте запрос идёт с 127.0.0.1)
	if res, out := a.do("GET", "/healthz", "", "", ""); res.StatusCode != 200 || out["ok"] != true || out["stats"] == nil {
		t.Fatalf("healthz изнутри: %d %v", res.StatusCode, out)
	}
}

func TestAPIPush(t *testing.T) {
	a := newAPIRig(t)
	res, out := a.do("GET", "/v1/push/key", "", "", app)
	if key, _ := out["key"].(string); res.StatusCode != 200 || len(key) != 87 {
		t.Fatalf("ключ VAPID: %d %v", res.StatusCode, out)
	}
	res, out = a.do("POST", "/v1/device", "", `{"lang":"ru"}`, app)
	token, _ := out["token"].(string)
	if res.StatusCode != 200 || len(token) < 40 {
		t.Fatalf("устройство: %d %v", res.StatusCode, out)
	}
	body := `{"alerts":[{"id":"a1","exchange":"binance","market":"futures","symbol":"BTCUSDT","price":100000,"dir":"up","armed":1}]}`
	if res, out := a.do("PUT", "/v1/alerts", token, body, ""); res.StatusCode != 409 || out["error"] != "no_channel" {
		t.Fatalf("без каналов оповещения не отслеживаются: %d %v", res.StatusCode, out)
	}

	uaPriv, _ := ecdh.P256().GenerateKey(rand.Reader)
	p256 := b64.EncodeToString(uaPriv.PublicKey().Bytes())
	sub := func(endpoint string) string {
		return fmt.Sprintf(`{"endpoint":%q,"expirationTime":null,"keys":{"p256dh":%q,"auth":"MDEyMzQ1Njc4OWFiY2RlZg"}}`, endpoint, p256)
	}
	for _, bad := range []string{"https://169.254.169.254/latest", "http://fcm.googleapis.com/x", "https://evil.example/x"} {
		if res, out := a.do("PUT", "/v1/push", token, sub(bad), ""); res.StatusCode != 400 || out["error"] != "bad_endpoint" {
			t.Fatalf("адрес %s не должен приниматься: %d %v", bad, res.StatusCode, out)
		}
	}
	if res, _ := a.do("PUT", "/v1/push", token, sub("https://fcm.googleapis.com/fcm/send/abc"), ""); res.StatusCode != 200 {
		t.Fatalf("подписка: %d", res.StatusCode)
	}
	if res, out := a.do("GET", "/v1/me", token, "", ""); out["push"] != true || out["telegram"] != false {
		t.Fatalf("me: %d %v", res.StatusCode, out)
	}
	if res, out := a.do("PUT", "/v1/alerts", token, body, ""); res.StatusCode != 200 || out["watching"] != float64(1) {
		t.Fatalf("с пушами оповещения отслеживаются: %d %v", res.StatusCode, out)
	}
	// срабатывание — пуш
	a.r.e.Do(func() {
		a.r.now = a.r.now.Add(time.Minute)
		a.r.e.OnTick(Tick{Key: btcKey, Start: a.r.now.UnixMilli(), High: 100500, Low: 99000, Close: 100200})
	})
	var pushes []pushPayload
	a.r.e.Do(func() { pushes = append(pushes, a.pu.out...) })
	if len(pushes) != 1 || pushes[0].Tag != "a1" || pushes[0].Title != "Оповещение о цене" || !strings.Contains(pushes[0].Body, "цена поднялась до 100 000") {
		t.Fatalf("пуш о срабатывании: %+v", pushes)
	}
	// Telegram к тому же устройству: ссылка с ключом не создаёт новый ключ
	res, out = a.do("POST", "/v1/link", token, `{}`, "")
	if _, has := out["token"]; res.StatusCode != 200 || has {
		t.Fatalf("привязка Telegram к устройству: %d %v", res.StatusCode, out)
	}
	code := strings.TrimPrefix(out["url"].(string), "https://t.me/test_bot?start=")
	a.r.e.Do(func() { a.r.e.Start(9, code, "ru") })
	if _, out := a.do("GET", "/v1/me", token, "", ""); out["push"] != true || out["telegram"] != true {
		t.Fatalf("оба канала: %v", out)
	}
	// /stop в боте — пуши остаются
	a.r.e.Do(func() { a.r.e.Stop(9, "ru") })
	if _, out := a.do("GET", "/v1/me", token, "", ""); out["push"] != true || out["telegram"] != false {
		t.Fatalf("после /stop: %v", out)
	}
	// подписку отозвали в браузере — пуш-служба ответила 410
	a.r.e.Do(func() { a.r.e.PushGone(HashToken(token), "https://fcm.googleapis.com/fcm/send/abc") })
	if _, out := a.do("GET", "/v1/me", token, "", ""); out["push"] != false || out["device"] != true {
		t.Fatalf("после отзыва подписки: %v", out)
	}
	a.do("PUT", "/v1/push", token, sub("https://fcm.googleapis.com/fcm/send/new"), "")
	if res, out := a.do("DELETE", "/v1/push", token, "", ""); res.StatusCode != 200 || out["device"] != false {
		t.Fatalf("выключили пуши — устройство без каналов удаляется: %d %v", res.StatusCode, out)
	}
}

func TestClientIP(t *testing.T) {
	a := &API{cfg: Config{IPHeader: "X-Forwarded-For"}}
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "172.18.0.5:41000"
	r.Header.Set("X-Forwarded-For", "1.2.3.4, 203.0.113.7")
	if got := a.clientIP(r); got != "203.0.113.7" {
		t.Fatalf("берётся адрес, дописанный прокси, а не подставленный клиентом: %s", got)
	}
	r.Header.Set("X-Forwarded-For", "не адрес")
	if got := a.clientIP(r); got != "172.18.0.5" {
		t.Fatalf("мусор в заголовке — адрес соединения: %s", got)
	}
	a.cfg.IPHeader = ""
	r.Header.Set("X-Forwarded-For", "1.2.3.4")
	if got := a.clientIP(r); got != "172.18.0.5" {
		t.Fatalf("без IP_HEADER заголовок не учитывается: %s", got)
	}
}

func TestAPILimits(t *testing.T) {
	a := newAPIRig(t)
	// перебор ключей: после 20 неверных с одного адреса — пауза, даже для верного ключа
	_, out := a.do("POST", "/v1/device", "", `{}`, "")
	good, _ := out["token"].(string)
	for i := 0; i < 20; i++ {
		if res, _ := a.do("GET", "/v1/me", strings.Repeat("x", 43), "", ""); res.StatusCode != 401 {
			t.Fatalf("неверный ключ: %d", res.StatusCode)
		}
	}
	if res, _ := a.do("GET", "/v1/me", good, "", ""); res.StatusCode != 429 {
		t.Fatalf("после перебора адрес временно закрыт: %d", res.StatusCode)
	}
	// новые устройства и ссылки — не больше 10 в час с адреса (одно уже создано)
	n := 0
	for i := 0; i < 12; i++ {
		if res, _ := a.do("POST", "/v1/link", "", `{}`, ""); res.StatusCode == 200 {
			n++
		}
	}
	if n != 9 {
		t.Fatalf("ссылок пропущено %d, ожидалось 9", n)
	}
	// большое тело отклоняется
	big := `{"alerts":[` + strings.Repeat(`{"id":"x"},`, 30000) + `{}]}`
	if res, _ := a.do("PUT", "/v1/alerts", good, big, ""); res.StatusCode != 429 && res.StatusCode != 400 {
		t.Fatalf("большое тело: %d", res.StatusCode)
	}
	l := newLimiter(1, time.Minute)
	for i := 0; i < limiterKeys; i++ {
		l.hits[fmt.Sprint(i)] = 1
	}
	if l.allow("новый") {
		t.Fatal("при переполнении счётчиков новые ключи не пропускаются")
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
