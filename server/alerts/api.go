package main

import (
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// API для терминала. Ключ доступа — в заголовке Authorization: Bearer <ключ>.
//
//	POST   /v1/link    {lang}       → {token, url}  ключ и ссылка на бота; ключ заработает после Start в боте
//	GET    /v1/me                   → {linked, alerts, max}
//	DELETE /v1/me                   — отключить это устройство
//	PUT    /v1/alerts  {alerts:[…]} → {fired, rejected, watching}  полный набор оповещений устройства
//	POST   /v1/test                 — тестовое сообщение в Telegram
//	GET    /healthz                 — сервер жив
type API struct {
	cfg Config
	e   *Engine
	bot string // имя бота для ссылки

	linkLimit *limiter
	syncLimit *limiter
	testLimit *limiter
}

func NewAPI(cfg Config, e *Engine, botName string) *API {
	return &API{cfg: cfg, e: e, bot: botName,
		linkLimit: newLimiter(10, time.Hour),    // ссылок с одного адреса в час
		syncLimit: newLimiter(120, time.Minute), // синхронизаций одного устройства в минуту
		testLimit: newLimiter(3, time.Minute),
	}
}

func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		var s map[string]int
		a.e.Do(func() { s = a.e.Stats() })
		writeJSON(w, 200, map[string]any{"ok": true, "stats": s})
	})
	mux.HandleFunc("POST /v1/link", a.link)
	mux.HandleFunc("GET /v1/me", a.me)
	mux.HandleFunc("DELETE /v1/me", a.unlink)
	mux.HandleFunc("PUT /v1/alerts", a.sync)
	mux.HandleFunc("POST /v1/test", a.test)
	return a.cors(mux)
}

func (a *API) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := strings.TrimRight(r.Header.Get("Origin"), "/")
		allowed := false
		for _, o := range a.cfg.Origins {
			if o == "*" || o == origin {
				allowed = true
			}
		}
		h := w.Header()
		h.Add("Vary", "Origin")
		if origin != "" && allowed {
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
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
		r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func (a *API) clientIP(r *http.Request) string {
	if a.cfg.IPHeader != "" {
		if v := strings.TrimSpace(strings.Split(r.Header.Get(a.cfg.IPHeader), ",")[0]); v != "" {
			return v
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
	if !ok || len(tok) < 20 || len(tok) > 100 {
		return ""
	}
	return HashToken(tok)
}

func (a *API) link(w http.ResponseWriter, r *http.Request) {
	if !a.linkLimit.allow(a.clientIP(r)) {
		writeErr(w, 429, "rate_limited")
		return
	}
	var body struct {
		Lang string `json:"lang"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	var token, code string
	var err error
	a.e.Do(func() { token, code, err = a.e.NewLink(body.Lang) })
	if err != nil {
		writeErr(w, 503, "full")
		return
	}
	writeJSON(w, 200, map[string]string{"token": token, "url": "https://t.me/" + a.bot + "?start=" + code})
}

func (a *API) me(w http.ResponseWriter, r *http.Request) {
	key := bearer(r)
	var s *Status
	if key != "" {
		a.e.Do(func() { s = a.e.Me(key) })
	}
	if s == nil {
		writeErr(w, 401, "unauthorized")
		return
	}
	writeJSON(w, 200, s)
}

func (a *API) unlink(w http.ResponseWriter, r *http.Request) {
	key := bearer(r)
	ok := false
	if key != "" {
		a.e.Do(func() { ok = a.e.Unlink(key) })
	}
	if !ok {
		writeErr(w, 401, "unauthorized")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *API) test(w http.ResponseWriter, r *http.Request) {
	key := bearer(r)
	if key == "" {
		writeErr(w, 401, "unauthorized")
		return
	}
	if !a.testLimit.allow(key) {
		writeErr(w, 429, "rate_limited")
		return
	}
	ok := false
	a.e.Do(func() { ok = a.e.Test(key) })
	if !ok {
		writeErr(w, 401, "unauthorized")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *API) sync(w http.ResponseWriter, r *http.Request) {
	key := bearer(r)
	if key == "" {
		writeErr(w, 401, "unauthorized")
		return
	}
	if !a.syncLimit.allow(key) {
		writeErr(w, 429, "rate_limited")
		return
	}
	var body struct {
		Alerts []InAlert `json:"alerts"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, 400, "bad_request")
		return
	}
	// с запасом: сработавшие тоже приходят в наборе
	if len(body.Alerts) > a.cfg.MaxAlerts*3 {
		writeErr(w, 400, "too_many")
		return
	}
	var res *SyncResult
	var ok bool
	a.e.Do(func() { res, ok = a.e.Sync(key, body.Alerts) })
	if !ok {
		writeErr(w, 401, "unauthorized")
		return
	}
	writeJSON(w, 200, res)
}

// limiter — не больше n событий за окно на один ключ (фиксированные окна, память чистится сама).
type limiter struct {
	mu     sync.Mutex
	n      int
	window time.Duration
	start  time.Time
	count  map[string]int
}

func newLimiter(n int, window time.Duration) *limiter {
	return &limiter{n: n, window: window, start: time.Now(), count: map[string]int{}}
}

func (l *limiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if time.Since(l.start) > l.window {
		l.start = time.Now()
		l.count = map[string]int{}
	}
	l.count[key]++
	return l.count[key] <= l.n
}
