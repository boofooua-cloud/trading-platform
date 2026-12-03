package main

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// API сборщика журнала. Доступ — тем же ключом устройства, что и у уведомлений; устройство должно
// быть привязано к Telegram: подписка и счета принадлежат чату.
//
//	GET    /v1/journal/info                       → {on, pay, price, days, slots, trial, key, ips}   без ключа
//	GET    /v1/journal                            → {telegram, active, free, paidUntil, slots, invoice, accounts}
//	DELETE /v1/journal                            — удалить все счета с ключами и историей
//	POST   /v1/journal/trial                      → {paidUntil}   включить пробный срок (раз в полгода, пока нет подписки)
//	POST   /v1/journal/pay       {days}            → {url}   счёт на оплату в Crypto Bot
//	POST   /v1/journal/accounts  {exchange, kind, label, box, depthDays} → счёт
//	PATCH  /v1/journal/accounts/{id}  {label?, depthDays?}   имя и глубина истории (глубже — история загружается заново)
//	DELETE /v1/journal/accounts/{id}              — удалить счёт, его ключ и историю
//	POST   /v1/journal/accounts/{id}/refresh      — догрузить сейчас
//	GET    /v1/journal/accounts/{id}/data?gen=&f=&u=  → порция исполнений и фандинга
//
// box — ключ и секрет биржи, зашифрованные в браузере открытым ключом сервера (key из info).
// Запросов, которые отдают ключ биржи обратно или что-либо меняют на бирже, нет.
type JournalAPI struct {
	a *API
	j *Journal

	add     *limiter // проверки ключей на бирже — на чат
	pay     *limiter
	refresh *limiter
	data    *limiter
}

func (a *API) mountJournal(mux *http.ServeMux, j *Journal) {
	mux.HandleFunc("GET /v1/journal/info", func(w http.ResponseWriter, r *http.Request) {
		if j == nil {
			writeJSON(w, 200, map[string]any{"on": false})
			return
		}
		writeJSON(w, 200, map[string]any{
			"on": true, "pay": j.pay != nil, "price": j.cfg.Price, "days": int(j.cfg.Period.Hours() / 24), "slots": j.cfg.Slots,
			"plans": j.cfg.Plans(),
			"trial": int(j.cfg.Trial.Hours() / 24), "key": j.cfg.Vault.BoxPublic(), "ips": j.cfg.IPs,
		})
	})
	if j == nil {
		return
	}
	ja := &JournalAPI{a: a, j: j,
		add:     newLimiter(12, time.Hour),
		pay:     newLimiter(10, time.Hour),
		refresh: newLimiter(12, time.Minute),
		data:    newLimiter(240, time.Minute),
	}
	mux.HandleFunc("GET /v1/journal", a.auth(ja.status))
	mux.HandleFunc("DELETE /v1/journal", a.auth(ja.chat(ja.wipe)))
	mux.HandleFunc("POST /v1/journal/pay", a.auth(ja.chat(ja.payLink)))
	mux.HandleFunc("POST /v1/journal/trial", a.auth(ja.chat(ja.trial)))
	mux.HandleFunc("POST /v1/journal/accounts", a.auth(ja.chat(ja.addAccount)))
	mux.HandleFunc("PATCH /v1/journal/accounts/{id}", a.auth(ja.chat(ja.rename)))
	mux.HandleFunc("DELETE /v1/journal/accounts/{id}", a.auth(ja.chat(ja.remove)))
	mux.HandleFunc("POST /v1/journal/accounts/{id}/refresh", a.auth(ja.chat(ja.refreshNow)))
	mux.HandleFunc("GET /v1/journal/accounts/{id}/data", a.auth(ja.chat(ja.getData)))
}

type jReq struct {
	chat int64
	lang string
	key  string // хеш ключа устройства
}

// who — чат устройства; заодно отмечает, что устройство живо (иначе его со временем забудут).
func (ja *JournalAPI) who(key string) (q jReq) {
	q.key = key
	ja.a.e.Do(func() {
		if u := ja.a.e.users[key]; u != nil {
			q.chat, q.lang = u.Chat, u.Lang
			if now := ja.a.e.ms(); now-u.Seen > dayMs {
				u.Seen = now
				ja.a.e.dirty[key] = true
			}
		}
	})
	return q
}

// chat пропускает только устройства, привязанные к Telegram.
func (ja *JournalAPI) chat(next func(w http.ResponseWriter, r *http.Request, q jReq)) func(http.ResponseWriter, *http.Request, string) {
	return func(w http.ResponseWriter, r *http.Request, key string) {
		q := ja.who(key)
		if q.chat == 0 {
			writeErr(w, 409, "no_telegram")
			return
		}
		next(w, r, q)
	}
}

func (ja *JournalAPI) status(w http.ResponseWriter, r *http.Request, key string) {
	q := ja.who(key)
	if q.chat == 0 {
		writeJSON(w, 200, map[string]any{"telegram": false})
		return
	}
	writeJSON(w, 200, struct {
		Telegram bool `json:"telegram"`
		JStatus
	}{true, ja.j.Status(q.chat)})
}

func (ja *JournalAPI) wipe(w http.ResponseWriter, r *http.Request, q jReq) {
	ja.j.Wipe(q.chat)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func chatKey(chat int64) string { return strconv.FormatInt(chat, 10) }

// trial включает пробный срок: 409 — сейчас он недоступен.
func (ja *JournalAPI) trial(w http.ResponseWriter, r *http.Request, q jReq) {
	if !ja.pay.allow(chatKey(q.chat)) {
		writeErr(w, 429, "rate_limited")
		return
	}
	until, ok := ja.j.StartTrial(q.chat, q.lang)
	if !ok {
		writeErr(w, 409, "no_trial")
		return
	}
	writeJSON(w, 200, map[string]int64{"paidUntil": until})
}

func (ja *JournalAPI) payLink(w http.ResponseWriter, r *http.Request, q jReq) {
	if !ja.pay.allow(chatKey(q.chat)) {
		writeErr(w, 429, "rate_limited")
		return
	}
	var body struct {
		Days int `json:"days"`
	}
	readJSON(r, &body)
	url, err := ja.j.Pay(r.Context(), q.chat, q.lang, body.Days)
	switch {
	case errors.Is(err, errJNoPay):
		writeErr(w, 409, "no_pay")
	case errors.Is(err, errJNotFound):
		writeErr(w, 400, "bad_request")
	case errors.Is(err, errJFull):
		writeErr(w, 503, "full")
	case err != nil:
		writeErr(w, 502, "pay_failed")
	default:
		writeJSON(w, 200, map[string]string{"url": url})
	}
}

func (ja *JournalAPI) addAccount(w http.ResponseWriter, r *http.Request, q jReq) {
	if !ja.add.allow(chatKey(q.chat)) {
		writeErr(w, 429, "rate_limited")
		return
	}
	var body struct {
		Exchange  string `json:"exchange"`
		Kind      string `json:"kind"`
		Label     string `json:"label"`
		Box       string `json:"box"`
		DepthDays int    `json:"depthDays"`
	}
	if !readJSON(r, &body) {
		writeErr(w, 400, "bad_request")
		return
	}
	raw, err := ja.j.cfg.Vault.Unbox(body.Box, q.key)
	var creds Creds
	if err != nil || json.Unmarshal(raw, &creds) != nil {
		writeErr(w, 400, "bad_box")
		return
	}
	creds.Key, creds.Secret = strings.TrimSpace(creds.Key), strings.TrimSpace(creds.Secret)
	if body.DepthDays == 0 {
		body.DepthDays = 180
	}
	v, err := ja.j.AddAccount(r.Context(), q.chat, q.lang, body.Exchange, body.Kind, body.Label, creds, body.DepthDays)
	var je *JError
	switch {
	case errors.Is(err, errJInactive):
		writeErr(w, 402, "inactive")
	case errors.Is(err, errJLimit):
		writeErr(w, 409, "limit")
	case errors.Is(err, errJDup):
		writeErr(w, 409, "duplicate")
	case errors.Is(err, errJFull):
		writeErr(w, 503, "full")
	case errors.As(err, &je) && je.Code == "bad-request":
		writeErr(w, 400, "bad_request")
	case errors.As(err, &je):
		// ключ не прошёл проверку на бирже: код — как у моста, журнал объясняет его теми же словами
		writeJSON(w, 422, map[string]string{"error": "key", "code": je.Code, "message": je.Msg})
	case err != nil:
		writeErr(w, 500, "server")
	default:
		writeJSON(w, 200, v)
	}
}

func (ja *JournalAPI) acct(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := r.PathValue("id")
	if !acctIDRe.MatchString(id) {
		writeErr(w, 404, "not_found")
		return "", false
	}
	return id, true
}

func (ja *JournalAPI) done(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errJNotFound):
		writeErr(w, 404, "not_found")
	case errors.Is(err, errJInactive):
		writeErr(w, 402, "inactive")
	case err != nil:
		writeErr(w, 500, "server")
	default:
		writeJSON(w, 200, map[string]bool{"ok": true})
	}
}

func (ja *JournalAPI) rename(w http.ResponseWriter, r *http.Request, q jReq) {
	id, ok := ja.acct(w, r)
	if !ok {
		return
	}
	var body struct {
		Label     *string `json:"label"`
		DepthDays *int    `json:"depthDays"`
	}
	if !readJSON(r, &body) || (body.Label == nil && body.DepthDays == nil) {
		writeErr(w, 400, "bad_request")
		return
	}
	var err error
	if body.DepthDays != nil {
		err = ja.j.SetDepth(q.chat, id, *body.DepthDays)
	}
	if err == nil && body.Label != nil {
		err = ja.j.Rename(q.chat, id, *body.Label)
	}
	var je *JError
	if errors.As(err, &je) && je.Code == "bad-request" {
		writeErr(w, 400, "bad_request")
		return
	}
	ja.done(w, err)
}

func (ja *JournalAPI) remove(w http.ResponseWriter, r *http.Request, q jReq) {
	if id, ok := ja.acct(w, r); ok {
		ja.done(w, ja.j.RemoveAccount(q.chat, id))
	}
}

func (ja *JournalAPI) refreshNow(w http.ResponseWriter, r *http.Request, q jReq) {
	id, ok := ja.acct(w, r)
	if !ok {
		return
	}
	if !ja.refresh.allow(chatKey(q.chat)) {
		writeErr(w, 429, "rate_limited")
		return
	}
	ja.done(w, ja.j.Refresh(q.chat, id))
}

func (ja *JournalAPI) getData(w http.ResponseWriter, r *http.Request, q jReq) {
	id, ok := ja.acct(w, r)
	if !ok {
		return
	}
	if !ja.data.allow(chatKey(q.chat)) {
		writeErr(w, 429, "rate_limited")
		return
	}
	num := func(name string) int64 {
		v, _ := strconv.ParseInt(r.URL.Query().Get(name), 10, 64)
		return max(v, 0)
	}
	d, err := ja.j.Data(q.chat, id, num("gen"), num("f"), num("u"))
	if err != nil {
		ja.done(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	// история хорошо сжимается, а первая загрузка счёта — мегабайты
	if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Add("Vary", "Accept-Encoding")
		gz := gzip.NewWriter(w)
		defer gz.Close()
		_ = json.NewEncoder(gz).Encode(d)
		return
	}
	_ = json.NewEncoder(w).Encode(d)
}
