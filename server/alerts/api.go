package main

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// API для терминала. Ключ устройства — в заголовке Authorization: Bearer <ключ>.
//
//	POST   /v1/device     {lang}                 → {token}         устройство для пуш-уведомлений
//	POST   /v1/link       {lang} [+ключ]         → {url[, token]}  ссылка на бота; без ключа — новый ключ,
//	                                                                который заработает после Start в боте
//	GET    /v1/me                                → {device, telegram, push, alerts, max}
//	DELETE /v1/me                                — удалить устройство
//	DELETE /v1/telegram                          → {device}  отвязать Telegram
//	GET    /v1/push/key                          → {key}     открытый ключ VAPID для подписки
//	PUT    /v1/push       PushSubscription.toJSON()
//	DELETE /v1/push                              → {device}
//	PUT    /v1/alerts     {alerts:[…]}           → {fired, rejected, watching}  полный набор оповещений;
//	       у оповещения кроме цены и стороны — условие (cond), «каждый раз» (repeat), срок (expires), название и сообщение
//	POST   /v1/test                              — тестовое уведомление во все каналы
//	GET    /healthz                              — сервер жив
type API struct {
	cfg   Config
	e     *Engine
	bot   string // имя бота для ссылки
	vapid *vapid // nil — пуши выключены
	// Journal — сборщик сделок для журнала; nil — выключен
	Journal *Journal

	perIP     *limiter // все запросы с одного адреса
	create    *limiter // новые ключи и ссылки с одного адреса
	badAuth   *limiter // неверные ключи с одного адреса
	syncLimit *limiter // синхронизации одного устройства
	testLimit *limiter
}

func NewAPI(cfg Config, e *Engine, botName string, v *vapid) *API {
	return &API{cfg: cfg, e: e, bot: botName, vapid: v,
		perIP:     newLimiter(600, time.Minute),
		create:    newLimiter(10, time.Hour),
		badAuth:   newLimiter(20, 10*time.Minute),
		syncLimit: newLimiter(120, time.Minute),
		testLimit: newLimiter(3, time.Minute),
	}
}

func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", a.health)
	mux.HandleFunc("POST /v1/device", a.device)
	mux.HandleFunc("POST /v1/link", a.link)
	mux.HandleFunc("GET /v1/me", a.auth(a.me))
	mux.HandleFunc("DELETE /v1/me", a.auth(a.unlink))
	mux.HandleFunc("DELETE /v1/telegram", a.auth(a.unlinkTelegram))
	mux.HandleFunc("GET /v1/push/key", a.pushKey)
	mux.HandleFunc("PUT /v1/push", a.auth(a.pushOn))
	mux.HandleFunc("DELETE /v1/push", a.auth(a.pushOff))
	mux.HandleFunc("PUT /v1/alerts", a.auth(a.sync))
	mux.HandleFunc("POST /v1/test", a.auth(a.test))
	a.mountJournal(mux, a.Journal)
	return a.guard(mux)
}

// guard — общие правила для всех запросов: заголовки безопасности, CORS, лимит на адрес, размер тела.
func (a *API) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Cache-Control", "no-store")

		origin := strings.TrimRight(r.Header.Get("Origin"), "/")
		allowed := false
		for _, o := range a.cfg.Origins {
			if o == "*" || o == origin {
				allowed = true
			}
		}
		h.Add("Vary", "Origin")
		if origin != "" && allowed {
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			h.Set("Access-Control-Max-Age", "86400")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		// браузер с чужого сайта сюда не пускаем; запросы без Origin (curl, проверки) — можно
		if origin != "" && !allowed {
			writeErr(w, 403, "origin")
			return
		}
		if !a.perIP.allow(a.clientIP(r)) {
			writeErr(w, 429, "rate_limited")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
		next.ServeHTTP(w, r)
	})
}

// auth проверяет ключ устройства. С адреса, откуда часто приходят неверные ключи, запросы
// временно не принимаются: перебрать ключ (256 бит) и так нереально, но и пытаться незачем.
func (a *API) auth(next func(w http.ResponseWriter, r *http.Request, key string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ip := a.clientIP(r)
		if a.badAuth.count(ip) >= a.badAuth.n {
			writeErr(w, 429, "rate_limited")
			return
		}
		key := bearer(r)
		known := false
		if key != "" {
			a.e.Do(func() { known = a.e.users[key] != nil || a.e.Me(key) != nil })
		}
		if !known {
			a.badAuth.allow(ip)
			writeErr(w, 401, "unauthorized")
			return
		}
		next(w, r, key)
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func (a *API) clientIP(r *http.Request) string {
	if a.cfg.IPHeader != "" {
		// последний адрес в списке дописал наш прокси; первые мог подставить сам клиент
		parts := strings.Split(r.Header.Get(a.cfg.IPHeader), ",")
		if v := strings.TrimSpace(parts[len(parts)-1]); v != "" {
			if ip, err := netip.ParseAddr(v); err == nil {
				return ip.String()
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func bearer(r *http.Request) string {
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	tok = strings.TrimSpace(tok)
	if !ok || len(tok) < 40 || len(tok) > 64 {
		return ""
	}
	return HashToken(tok)
}

func readJSON(r *http.Request, v any) bool {
	dec := json.NewDecoder(r.Body)
	return dec.Decode(v) == nil
}

func (a *API) health(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{"ok": true}
	// счётчики — только изнутри (healthcheck в контейнере), не наружу
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	if ip, err := netip.ParseAddr(host); err == nil && ip.IsLoopback() && r.Header.Get(a.cfg.IPHeader) == "" {
		var s map[string]int
		a.e.Do(func() { s = a.e.Stats() })
		if a.Journal != nil {
			for k, v := range a.Journal.Stats() {
				s[k] = v
			}
		}
		out["stats"] = s
	}
	writeJSON(w, 200, out)
}

type langBody struct {
	Lang string `json:"lang"`
	// For — откуда подключают Telegram: "journal" — из журнала сделок
	For string `json:"for"`
}

func (a *API) device(w http.ResponseWriter, r *http.Request) {
	if a.vapid == nil {
		writeErr(w, 404, "push_off")
		return
	}
	if !a.create.allow(a.clientIP(r)) {
		writeErr(w, 429, "rate_limited")
		return
	}
	var body langBody
	readJSON(r, &body)
	var token string
	var err error
	a.e.Do(func() { token, err = a.e.NewDevice(body.Lang) })
	if err != nil {
		writeErr(w, 503, "full")
		return
	}
	writeJSON(w, 200, map[string]string{"token": token})
}

func (a *API) link(w http.ResponseWriter, r *http.Request) {
	ip := a.clientIP(r)
	if !a.create.allow(ip) {
		writeErr(w, 429, "rate_limited")
		return
	}
	var body langBody
	readJSON(r, &body)
	key := bearer(r)
	if key == "" && r.Header.Get("Authorization") != "" {
		a.badAuth.allow(ip)
		writeErr(w, 401, "unauthorized")
		return
	}
	var token, code string
	var err error
	a.e.Do(func() { token, code, err = a.e.NewLink(body.Lang, key, body.For == "journal") })
	switch {
	case errors.Is(err, ErrUnknown):
		a.badAuth.allow(ip)
		writeErr(w, 401, "unauthorized")
		return
	case err != nil:
		writeErr(w, 503, "full")
		return
	}
	out := map[string]string{"url": "https://t.me/" + a.bot + "?start=" + code}
	if token != "" {
		out["token"] = token
	}
	writeJSON(w, 200, out)
}

func (a *API) me(w http.ResponseWriter, r *http.Request, key string) {
	var s *Status
	a.e.Do(func() { s = a.e.Me(key) })
	if s == nil {
		writeErr(w, 401, "unauthorized")
		return
	}
	s.Push = s.Push && a.vapid != nil
	writeJSON(w, 200, s)
}

func (a *API) unlink(w http.ResponseWriter, r *http.Request, key string) {
	a.e.Do(func() { a.e.Unlink(key) })
	writeJSON(w, 200, map[string]bool{"device": false})
}

func (a *API) unlinkTelegram(w http.ResponseWriter, r *http.Request, key string) {
	var device bool
	a.e.Do(func() { device, _ = a.e.UnlinkTelegram(key) })
	writeJSON(w, 200, map[string]bool{"device": device})
}

func (a *API) pushKey(w http.ResponseWriter, r *http.Request) {
	if a.vapid == nil {
		writeErr(w, 404, "push_off")
		return
	}
	writeJSON(w, 200, map[string]string{"key": a.vapid.PublicKey()})
}

func (a *API) pushOn(w http.ResponseWriter, r *http.Request, key string) {
	if a.vapid == nil {
		writeErr(w, 404, "push_off")
		return
	}
	var body struct {
		Endpoint string `json:"endpoint"`
		Keys     struct {
			P256dh string `json:"p256dh"`
			Auth   string `json:"auth"`
		} `json:"keys"`
	}
	if !readJSON(r, &body) {
		writeErr(w, 400, "bad_request")
		return
	}
	sub := PushSub{Endpoint: body.Endpoint, P256dh: body.Keys.P256dh, Auth: body.Keys.Auth}
	if code := checkPushSub(sub); code != "" {
		writeErr(w, 400, code)
		return
	}
	a.e.Do(func() { a.e.SetPush(key, sub) })
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *API) pushOff(w http.ResponseWriter, r *http.Request, key string) {
	var device bool
	a.e.Do(func() { device, _ = a.e.ClearPush(key) })
	writeJSON(w, 200, map[string]bool{"device": device})
}

func (a *API) test(w http.ResponseWriter, r *http.Request, key string) {
	if !a.testLimit.allow(key) {
		writeErr(w, 429, "rate_limited")
		return
	}
	a.e.Do(func() { a.e.Test(key) })
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *API) sync(w http.ResponseWriter, r *http.Request, key string) {
	if !a.syncLimit.allow(key) {
		writeErr(w, 429, "rate_limited")
		return
	}
	var body struct {
		Alerts []InAlert `json:"alerts"`
	}
	if !readJSON(r, &body) {
		writeErr(w, 400, "bad_request")
		return
	}
	// с запасом: сработавшие тоже приходят в наборе
	if len(body.Alerts) > a.cfg.MaxAlerts*3 {
		writeErr(w, 400, "too_many")
		return
	}
	var res *SyncResult
	var code string
	a.e.Do(func() { res, code = a.e.Sync(key, body.Alerts) })
	switch code {
	case "":
		writeJSON(w, 200, res)
	case "no_channel":
		writeErr(w, 409, code)
	default:
		writeErr(w, 401, code)
	}
}

// ---------- ограничение частоты ----------

// limiter — не больше n событий за окно на ключ (фиксированные окна). Память ограничена:
// если ключей слишком много (например, запросы с огромного числа адресов), новые ключи не
// пропускаются до конца окна.
type limiter struct {
	mu     sync.Mutex
	n      int
	window time.Duration
	start  time.Time
	hits   map[string]int
}

const limiterKeys = 200_000

func newLimiter(n int, window time.Duration) *limiter {
	return &limiter{n: n, window: window, start: time.Now(), hits: map[string]int{}}
}

func (l *limiter) roll() {
	if time.Since(l.start) > l.window {
		l.start = time.Now()
		l.hits = map[string]int{}
	}
}

func (l *limiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.roll()
	c, ok := l.hits[key]
	if !ok && len(l.hits) >= limiterKeys {
		return false
	}
	l.hits[key] = c + 1
	return c+1 <= l.n
}

func (l *limiter) count(key string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.roll()
	return l.hits[key]
}
