package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

// Notifier отправляет сообщение в чат Telegram (через очередь с ограничением скорости).
type Notifier interface {
	Send(chat int64, text string)
	// SendRich — сообщение с кнопками
	SendRich(chat int64, m Msg)
}

// Subscriber получает полный список монет, по которым нужны цены, для каждого рынка.
type Subscriber interface {
	Want(v Venue, syms map[string]bool)
}

// PushSender отправляет пуш устройству (через очередь).
type PushSender interface {
	Push(key string, sub PushSub, msg pushPayload)
}

// Validator знает, какие монеты есть на бирже. Если список ещё не загружен — пропускает любые.
type Validator interface{ Known(k SymKey) bool }

const (
	firedKeep     = 7 * 24 * time.Hour // сколько помнить сработавшие
	tombKeep      = 7 * 24 * time.Hour // сколько помнить удалённые (для других устройств того же чата)
	clientFresh   = 15 * time.Minute   // сработавшее в терминале шлём в Telegram, только если это было недавно
	dedupeKeep    = time.Hour          // одно и то же оповещение в один чат дважды не шлём
	repeatGap     = time.Minute        // повторяющееся оповещение — не чаще раза в минуту, как в TradingView
	linkTTL       = 30 * time.Minute   // ссылка подключения действует полчаса
	maxPending    = 5000
	devicesInChat = 10
	userIdle      = 180 * 24 * time.Hour // устройство без оповещений, не заходившее полгода, забываем
	bareIdle      = 24 * time.Hour       // устройство без каналов (не включили пуши) удаляем через сутки
	offerAfter    = 24 * time.Hour       // пробный срок предлагаем не раньше чем через сутки после подключения
	offerEvery    = 180 * 24 * time.Hour // и не чаще раза в полгода
	thanksAfter   = 30 * 24 * time.Hour  // «спасибо» бесплатным пользователям — не раньше чем через месяц после подключения
)

// Engine владеет всем состоянием и работает в одной горутине: без блокировок и гонок.
// HTTP и Telegram передают ему работу через Do, цены приходят в канал Ticks.
type Engine struct {
	cfg    Config
	store  *Store
	notify Notifier
	// Pusher — пуш-уведомления браузера; nil — выключены
	Pusher PushSender
	subs   Subscriber
	valid  Validator
	now    func() time.Time
	// Thanks — ежемесячное «спасибо» с предложением поддержать проект (nil — не писать);
	// Paying — чат платит за подписку: таким не напоминаем
	Thanks func(lang string) Msg
	// Offer — предложение чату (пробный срок сбора сделок для журнала); ok == false — предлагать нечего
	Offer  func(chat int64, lang string) (Msg, bool)
	Paying func(chat int64) bool

	users   map[string]*User
	byChat  map[int64]map[string]*User
	index   map[SymKey]map[*Alert]*User
	pending map[string]*pending // код из ссылки → ожидающее подключение
	tombs   map[string]int64    // chat|id|версия → до какого времени помнить
	sent    map[string]int64    // chat|id|версия → когда отправили
	dirty   map[string]bool
	gone    map[string]bool // удалённые устройства: стереть файлы
	want    bool            // изменился список нужных монет

	calls chan func()
	Ticks chan Tick
}

type pending struct {
	key  string
	lang string
	exp  int64
	// journal — подключение начато из журнала сделок: ответ бота другой
	journal bool
}

func NewEngine(cfg Config, store *Store, users map[string]*User, n Notifier, s Subscriber, v Validator) *Engine {
	e := &Engine{
		cfg: cfg, store: store, notify: n, subs: s, valid: v, now: time.Now,
		users: map[string]*User{}, byChat: map[int64]map[string]*User{}, index: map[SymKey]map[*Alert]*User{},
		pending: map[string]*pending{}, tombs: map[string]int64{}, sent: map[string]int64{},
		dirty: map[string]bool{}, gone: map[string]bool{}, want: true,
		calls: make(chan func(), 64), Ticks: make(chan Tick, 4096),
	}
	for _, u := range users {
		e.addUser(u)
		for _, a := range u.Alerts {
			e.watch(u, a)
		}
	}
	return e
}

func (e *Engine) ms() int64 { return e.now().UnixMilli() }

// Run — главный цикл. Раз в секунду сохраняет изменения и обновляет подписки на цены.
func (e *Engine) Run(ctx context.Context) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	n := 0
	for {
		select {
		case <-ctx.Done():
			e.flush()
			return
		case f := <-e.calls:
			f()
		case tk := <-e.Ticks:
			e.OnTick(tk)
		case <-t.C:
			e.flush()
			if n++; n%30 == 0 {
				_ = e.store.SetAlive(e.ms())
			}
			if n%3600 == 0 {
				e.cleanup()
			}
		}
	}
}

// Do выполняет f в горутине движка и ждёт завершения.
func (e *Engine) Do(f func()) {
	done := make(chan struct{})
	e.calls <- func() { f(); close(done) }
	<-done
}

func (e *Engine) flush() {
	for key := range e.gone {
		if err := e.store.Delete(key); err != nil {
			logf("удаление %s: %v", key[:8], err)
		}
		delete(e.gone, key)
	}
	for key := range e.dirty {
		if u := e.users[key]; u != nil {
			if err := e.store.Save(u); err != nil {
				logf("запись %s: %v", key[:8], err)
				continue
			}
		}
		delete(e.dirty, key)
	}
	if e.want {
		e.want = false
		per := map[Venue]map[string]bool{}
		for _, v := range Venues {
			per[v] = map[string]bool{}
		}
		for k := range e.index {
			per[k.Venue][k.Symbol] = true
		}
		for v, syms := range per {
			e.subs.Want(v, syms)
		}
	}
}

func (e *Engine) cleanup() {
	now := e.ms()
	for k, exp := range e.tombs {
		if exp < now {
			delete(e.tombs, k)
		}
	}
	for k, at := range e.sent {
		if at+dedupeKeep.Milliseconds() < now {
			delete(e.sent, k)
		}
	}
	for code, p := range e.pending {
		if p.exp < now {
			delete(e.pending, code)
		}
	}
	e.thank()
	e.offer()
	for _, u := range e.users {
		e.pruneFired(u)
		bare := u.Chat == 0 && u.Push == nil
		if (len(u.Alerts) == 0 && u.Seen+userIdle.Milliseconds() < now) || (bare && u.Seen+bareIdle.Milliseconds() < now) {
			e.removeUser(u)
		}
	}
}

// ---------- устройства ----------

// Устройство (браузер с терминалом) получает свой ключ доступа и может иметь два канала:
// чат Telegram и пуш-подписку браузера. Устройство без каналов оповещения не отслеживает.

func newSecret(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func HashToken(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

func (e *Engine) addUser(u *User) {
	e.users[u.Key] = u
	if u.Chat != 0 {
		e.chatAdd(u)
	}
}

func (e *Engine) chatAdd(u *User) {
	if e.byChat[u.Chat] == nil {
		e.byChat[u.Chat] = map[string]*User{}
	}
	e.byChat[u.Chat][u.Key] = u
}

func (e *Engine) chatRemove(u *User) {
	if m := e.byChat[u.Chat]; m != nil {
		delete(m, u.Key)
		if len(m) == 0 {
			delete(e.byChat, u.Chat)
		}
	}
}

func (e *Engine) removeUser(u *User) {
	for _, a := range u.Alerts {
		e.unwatch(a)
	}
	delete(e.users, u.Key)
	if u.Chat != 0 {
		e.chatRemove(u)
	}
	delete(e.dirty, u.Key)
	e.gone[u.Key] = true
}

// attachChat привязывает устройство к чату; у чата не больше devicesInChat устройств — самое давнее отвязывается.
func (e *Engine) attachChat(u *User, chat int64) {
	if u.Chat == chat {
		return
	}
	if u.Chat != 0 {
		e.chatRemove(u)
	}
	if m := e.byChat[chat]; len(m) >= devicesInChat {
		var old *User
		for _, x := range m {
			if old == nil || x.Seen < old.Seen {
				old = x
			}
		}
		e.detachChat(old)
	}
	u.Chat = chat
	e.chatAdd(u)
	e.dirty[u.Key] = true
}

// detachChat отвязывает Telegram; если у устройства не осталось каналов, оно удаляется.
func (e *Engine) detachChat(u *User) {
	if u.Chat != 0 {
		e.chatRemove(u)
		u.Chat = 0
		e.dirty[u.Key] = true
	}
	if u.Push == nil {
		e.removeUser(u)
	}
}

var (
	ErrFull    = errors.New("full")
	ErrUnknown = errors.New("unknown")
)

func (e *Engine) newUser(key, l string, chat int64) *User {
	now := e.ms()
	u := &User{Key: key, Chat: chat, Lang: lang(l), Created: now, Seen: now, Alerts: map[string]*Alert{}, Fired: map[string]Fired{}}
	e.addUser(u)
	e.dirty[u.Key] = true
	return u
}

// NewDevice — устройство без Telegram (для пуш-уведомлений). Ключ работает сразу.
func (e *Engine) NewDevice(l string) (string, error) {
	if len(e.users) >= e.cfg.MaxUsers {
		return "", ErrFull
	}
	token := newSecret(32)
	e.newUser(HashToken(token), l, 0)
	return token, nil
}

// NewLink — код для ссылки t.me/<бот>?start=<код>. С ключом устройства (key) код привязывает к Telegram
// это устройство; без него создаётся новый ключ (token), который заработает после Start в боте.
func (e *Engine) NewLink(l, key string, journal bool) (token, code string, err error) {
	if len(e.pending) >= maxPending {
		e.cleanup()
		if len(e.pending) >= maxPending {
			return "", "", ErrFull
		}
	}
	if key != "" {
		u := e.users[key]
		if u == nil {
			return "", "", ErrUnknown
		}
		l = u.Lang
	} else {
		token = newSecret(32)
		key = HashToken(token)
	}
	code = newSecret(18)
	e.pending[code] = &pending{key: key, lang: lang(l), exp: e.ms() + linkTTL.Milliseconds(), journal: journal}
	return token, code, nil
}

// Start — пользователь нажал Start в боте (с кодом из ссылки или без него). Возвращает ответ бота.
func (e *Engine) Start(chat int64, code, tgLang string) string {
	if code == "" {
		return tr(tgLang, "hello")
	}
	p := e.pending[code]
	delete(e.pending, code) // код одноразовый
	if p == nil || p.exp < e.ms() {
		return tr(tgLang, "link_bad")
	}
	text := "linked"
	if p.journal {
		text = "linked_journal"
	}
	if u := e.users[p.key]; u != nil {
		e.attachChat(u, chat)
		return tr(u.Lang, text)
	}
	if len(e.users) >= e.cfg.MaxUsers {
		return tr(p.lang, "full")
	}
	u := e.newUser(p.key, p.lang, 0)
	e.attachChat(u, chat)
	return tr(u.Lang, text)
}

// thankAt — когда в этом месяце написать чату «спасибо»: случайный для чата день с 10-го по 15-е
// и случайный дневной час (UTC). Для одного чата и месяца ответ всегда один и тот же, у разных
// чатов — разный: сообщения не уходят всем разом.
func thankAt(chat int64, now time.Time) time.Time {
	y, m, _ := now.UTC().Date()
	h := sha256.Sum256([]byte(fmt.Sprintf("thanks|%d|%d|%d", chat, y, m)))
	return time.Date(y, m, 10+int(h[0])%6, 8+int(h[1])%10, int(h[2])%60, 0, 0, time.UTC)
}

// thank — раз в месяц, в случайный день с 10-го по 15-е, благодарит тех, кто пользуется уведомлениями
// бесплатно, и предлагает поддержать проект. Только живым чатам (терминал заходил за последний месяц),
// не раньше чем через месяц после подключения, и не тем, кто платит за подписку.
func (e *Engine) thank() {
	if e.Thanks == nil {
		return
	}
	now := e.now().UTC()
	if now.Day() < 10 || now.Day() > 15 {
		return
	}
	ms, month := now.UnixMilli(), thanksAfter.Milliseconds()
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	for chat, devices := range e.byChat {
		var last, seen int64
		first, l := ms, ""
		for _, u := range devices {
			last, seen, first = max(last, u.Thanked), max(seen, u.Seen), min(first, u.Created)
			l = u.Lang
		}
		// в этом месяце уже писали; подключён недавно; давно не заходил; его час ещё не настал; платит
		if last >= monthStart || ms-first < month || ms-seen > month || now.Before(thankAt(chat, now)) || (e.Paying != nil && e.Paying(chat)) {
			continue
		}
		for _, u := range devices {
			u.Thanked = ms
			e.dirty[u.Key] = true
		}
		e.notify.SendRich(chat, e.Thanks(l))
	}
}

// offer предлагает в Telegram пробный срок сбора сделок тем, кто подключён к боту и не подписан:
// не чаще раза в полгода на чат, не раньше чем через сутки после подключения и только днём (UTC).
// Кому предлагать, решает Offer — он знает о подписках.
func (e *Engine) offer() {
	if e.Offer == nil {
		return
	}
	now := e.now().UTC()
	if now.Hour() < 8 || now.Hour() >= 18 {
		return
	}
	ms := now.UnixMilli()
	for chat, devices := range e.byChat {
		var last int64
		first, l := ms, ""
		for _, u := range devices {
			last, first = max(last, u.Offered), min(first, u.Created)
			l = u.Lang
		}
		if ms-first < offerAfter.Milliseconds() || (last > 0 && ms-last < offerEvery.Milliseconds()) {
			continue
		}
		m, ok := e.Offer(chat, l)
		if !ok {
			continue
		}
		for _, u := range devices {
			u.Offered = ms
			e.dirty[u.Key] = true
		}
		e.notify.SendRich(chat, m)
	}
}

// SetLang меняет язык сообщений чата (выбран в боте). false — у чата нет устройств.
func (e *Engine) SetLang(chat int64, l string) bool {
	for _, u := range e.byChat[chat] {
		u.Lang = lang(l)
		e.dirty[u.Key] = true
	}
	return len(e.byChat[chat]) > 0
}

func (e *Engine) chatLang(chat int64, def string) string {
	for _, u := range e.byChat[chat] {
		return u.Lang
	}
	return lang(def)
}

// Status — для терминала: есть ли устройство и какие каналы включены.
type Status struct {
	Device   bool `json:"device"`
	Telegram bool `json:"telegram"`
	Push     bool `json:"push"`
	Alerts   int  `json:"alerts"`
	Max      int  `json:"max"`
}

// Me: nil — ключ неизвестен (и не ждёт подключения).
func (e *Engine) Me(key string) *Status {
	if u := e.users[key]; u != nil {
		return &Status{Device: true, Telegram: u.Chat != 0, Push: u.Push != nil, Alerts: len(u.Alerts), Max: e.cfg.MaxAlerts}
	}
	for _, p := range e.pending {
		if p.key == key && p.exp >= e.ms() {
			return &Status{Max: e.cfg.MaxAlerts}
		}
	}
	return nil
}

// Unlink удаляет устройство целиком.
func (e *Engine) Unlink(key string) bool {
	u := e.users[key]
	if u == nil {
		return false
	}
	if u.Chat != 0 {
		e.notify.Send(u.Chat, tr(u.Lang, "unlinked"))
	}
	e.removeUser(u)
	return true
}

// UnlinkTelegram отвязывает Telegram. device — осталось ли устройство (у него есть пуши).
func (e *Engine) UnlinkTelegram(key string) (device, ok bool) {
	u := e.users[key]
	if u == nil {
		return false, false
	}
	if u.Chat != 0 {
		e.notify.Send(u.Chat, tr(u.Lang, "unlinked"))
	}
	e.detachChat(u)
	return e.users[key] != nil, true
}

func (e *Engine) SetPush(key string, sub PushSub) bool {
	u := e.users[key]
	if u == nil {
		return false
	}
	u.Push = &sub
	e.dirty[u.Key] = true
	return true
}

// ClearPush выключает пуши. device — осталось ли устройство (у него есть Telegram).
func (e *Engine) ClearPush(key string) (device, ok bool) {
	u := e.users[key]
	if u == nil {
		return false, false
	}
	u.Push = nil
	e.dirty[u.Key] = true
	if u.Chat == 0 {
		e.removeUser(u)
		return false, true
	}
	return true, true
}

// PushGone — пуш-служба ответила, что подписки больше нет (разрешение отозвали в браузере).
func (e *Engine) PushGone(key, endpoint string) {
	if u := e.users[key]; u != nil && u.Push != nil && u.Push.Endpoint == endpoint {
		u.Push = nil
		e.dirty[u.Key] = true
	}
}

func (e *Engine) Test(key string) bool {
	u := e.users[key]
	if u == nil {
		return false
	}
	if u.Chat != 0 {
		e.notify.Send(u.Chat, tr(u.Lang, "test"))
	}
	if u.Push != nil && e.Pusher != nil {
		e.Pusher.Push(u.Key, *u.Push, pushPayload{Title: tr(u.Lang, "push_title"), Body: tr(u.Lang, "test"), Tag: "test"})
	}
	return true
}

// Stop — /stop в боте или бот заблокирован: Telegram отвязывается от всех устройств чата.
func (e *Engine) Stop(chat int64, tgLang string) string {
	m := e.byChat[chat]
	if len(m) == 0 {
		return tr(tgLang, "not_linked")
	}
	l := e.chatLang(chat, tgLang)
	for _, u := range m {
		e.detachChat(u)
	}
	return tr(l, "stopped")
}

func (e *Engine) List(chat int64, tgLang string) string {
	l := e.chatLang(chat, tgLang)
	seen := map[string]*Alert{}
	for _, u := range e.byChat[chat] {
		for _, a := range u.Alerts {
			seen[versionKey(chat, a.ID, a.Price, a.vdir(), a.Armed)] = a
		}
	}
	if len(seen) == 0 {
		if len(e.byChat[chat]) == 0 {
			return tr(tgLang, "not_linked")
		}
		return tr(l, "none")
	}
	list := make([]*Alert, 0, len(seen))
	for _, a := range seen {
		list = append(list, a)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Symbol != list[j].Symbol {
			return list[i].Symbol < list[j].Symbol
		}
		return list[i].Price < list[j].Price
	})
	lines := []string{tr(l, "list", len(list))}
	for i, a := range list {
		if i == 50 {
			lines = append(lines, tr(l, "more", len(list)-50))
			break
		}
		line := fmt.Sprintf("%s %s %s", title(l, a.SymKey), condSign(a), fmtPrice(a.Price))
		if a.Repeat {
			line += " 🔁"
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n")
}

// ---------- синхронизация оповещений ----------

// InAlert — оповещение, как его присылает терминал.
type InAlert struct {
	ID       string  `json:"id"`
	Exchange string  `json:"exchange"`
	Market   string  `json:"market"`
	Symbol   string  `json:"symbol"`
	Price    float64 `json:"price"`
	Dir      string  `json:"dir"`
	Armed    int64   `json:"armed"`
	// Triggered — терминал уже сам заметил срабатывание (мс); Last — цена в тот момент
	Triggered int64   `json:"triggered,omitempty"`
	Last      float64 `json:"last,omitempty"`
	// настройки, как в TradingView: условие, «каждый раз», ожидание возврата цены, срок, подпись
	Cond    string `json:"cond,omitempty"`
	Repeat  bool   `json:"repeat,omitempty"`
	Wait    bool   `json:"wait,omitempty"`
	Expires int64  `json:"expires,omitempty"`
	Name    string `json:"name,omitempty"`
	Msg     string `json:"msg,omitempty"`
}

type FiredOut struct {
	ID   string  `json:"id"`
	At   int64   `json:"at"`
	Last float64 `json:"last"`
	// у повторяющегося — в каком состоянии оно осталось: терминал продолжит с него
	Repeat bool   `json:"repeat,omitempty"`
	Dir    string `json:"dir,omitempty"`
	Wait   bool   `json:"wait,omitempty"`
}

type Rejected struct {
	ID    string `json:"id"`
	Error string `json:"error"`
}

type SyncResult struct {
	Fired    []FiredOut `json:"fired"`
	Rejected []Rejected `json:"rejected"`
	Watching int        `json:"watching"`
}

func versionKey(chat int64, id string, price float64, vd string, armed int64) string {
	return fmt.Sprintf("%d|%s|%v|%s|%d", chat, id, price, vd, armed)
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

func checkAlert(in *InAlert) string {
	in.Symbol = strings.ToUpper(strings.TrimSpace(in.Symbol))
	switch {
	case in.ID == "" || len(in.ID) > 64:
		return "bad_alert"
	case !validVenue(Venue{in.Exchange, in.Market}):
		return "bad_alert"
	case !symbolRe.MatchString(in.Symbol):
		return "bad_alert"
	case in.Dir != "up" && in.Dir != "down":
		return "bad_alert"
	case !(in.Price > 0) || math.IsInf(in.Price, 0):
		return "bad_alert"
	}
	switch in.Cond {
	case "cross":
		in.Cond = ""
	case "", "up", "down", "above", "below":
	default:
		return "bad_alert"
	}
	// у условия с одной стороной сторона задана им самим
	switch in.Cond {
	case "up", "above":
		in.Dir = "up"
	case "down", "below":
		in.Dir = "down"
	}
	if in.Cond == "above" || in.Cond == "below" {
		in.Wait = false
	}
	if in.Expires < 0 {
		in.Expires = 0
	}
	in.Name, in.Msg = clip(in.Name, 60), clip(in.Msg, 300)
	return ""
}

// Sync принимает полный набор оповещений устройства: новые начинает отслеживать, исчезнувшие удаляет.
// В ответе — какие из присланных уже сработали на сервере (терминал отметит их у себя).
func (e *Engine) Sync(key string, list []InAlert) (*SyncResult, string) {
	u := e.users[key]
	if u == nil {
		return nil, "unauthorized"
	}
	if u.Chat == 0 && u.Push == nil {
		// оповещения некуда присылать — не тратим на них подписки
		for _, a := range u.Alerts {
			e.dropAlert(u, a.ID)
		}
		return nil, "no_channel"
	}
	now := e.ms()
	res := &SyncResult{Fired: []FiredOut{}, Rejected: []Rejected{}}
	seen := map[string]bool{}
	watching := 0
	for i := range list {
		in := &list[i]
		if err := checkAlert(in); err != "" {
			res.Rejected = append(res.Rejected, Rejected{in.ID, err})
			continue
		}
		if seen[in.ID] {
			continue
		}
		seen[in.ID] = true
		k := SymKey{Venue{in.Exchange, in.Market}, in.Symbol}
		vd := vdir(in.Dir, in.Cond, in.Repeat)
		if in.Expires > 0 && in.Expires <= now {
			// срок вышел, пока набор шёл сюда
			e.dropAlert(u, in.ID)
			continue
		}
		if f, ok := u.Fired[in.ID]; ok && !in.Repeat && f.sameVersion(in.Price, vd, in.Armed) {
			if f.By == "server" {
				res.Fired = append(res.Fired, FiredOut{ID: in.ID, At: f.At, Last: f.Last})
			}
			e.dropAlert(u, in.ID)
			continue
		}
		if exp, ok := e.tombs[versionKey(u.Chat, in.ID, in.Price, vd, in.Armed)]; ok && exp > now {
			// это оповещение уже удалили на другом устройстве того же чата, а сюда пришла устаревшая копия
			e.dropAlert(u, in.ID)
			continue
		}
		if in.Triggered > 0 && !in.Repeat {
			e.dropAlert(u, in.ID)
			a := &Alert{ID: in.ID, SymKey: k, Price: in.Price, Dir: in.Dir, Armed: in.Armed, Cond: in.Cond, Name: in.Name, Msg: in.Msg}
			u.Fired[in.ID] = Fired{ID: in.ID, Price: in.Price, Dir: in.Dir, Armed: in.Armed, At: in.Triggered, Last: in.Last, By: "client", Cond: in.Cond}
			e.dirty[u.Key] = true
			if in.Triggered >= now-clientFresh.Milliseconds() {
				last := in.Last
				if !(last > 0) {
					last = in.Price
				}
				e.send(u, a, alertText(u.Lang, a, in.Dir, last, 0), 0)
			}
			continue
		}
		if old := u.Alerts[in.ID]; old != nil && old.SymKey == k && old.sameVersion(in.Price, vd, in.Armed) {
			// срок и подпись можно поменять, не включая оповещение заново
			if old.Expires != in.Expires || old.Name != in.Name || old.Msg != in.Msg {
				old.Expires, old.Name, old.Msg = in.Expires, in.Name, in.Msg
				e.dirty[u.Key] = true
			}
			if old.Repeat {
				e.syncRepeat(u, old, in, res)
			}
			watching++
			continue
		}
		if watching >= e.cfg.MaxAlerts {
			res.Rejected = append(res.Rejected, Rejected{in.ID, "limit"})
			continue
		}
		if !e.valid.Known(k) {
			res.Rejected = append(res.Rejected, Rejected{in.ID, "unknown_symbol"})
			continue
		}
		if old := u.Alerts[in.ID]; old != nil {
			// передвинули или включили снова: старая версия больше не нужна и на других устройствах
			e.retire(u, old)
		}
		a := &Alert{ID: in.ID, SymKey: k, Price: in.Price, Dir: in.Dir, Armed: in.Armed, Since: now,
			Cond: in.Cond, Repeat: in.Repeat, Wait: in.Wait, Expires: in.Expires, Name: in.Name, Msg: in.Msg}
		u.Alerts[a.ID] = a
		e.watch(u, a)
		e.dirty[u.Key] = true
		if a.Repeat {
			e.syncRepeat(u, a, in, res)
		}
		watching++
	}
	// чего в наборе больше нет — удалено на этом устройстве; копию на других устройствах чата тоже убираем
	for id, a := range u.Alerts {
		if !seen[id] {
			e.retire(u, a)
		}
	}
	e.pruneFired(u)
	u.Seen = now
	e.dirty[u.Key] = true
	res.Watching = len(u.Alerts)
	return res, ""
}

// syncRepeat сверяет повторяющееся оповещение с терминалом. Терминал сработал сам, а сервер это
// пересечение ещё не видел (их состояния расходятся) — сообщение уходит отсюда, и сервер продолжает
// с состояния терминала. Сервер сработал, пока терминал был закрыт, — терминал узнаёт об этом из ответа.
func (e *Engine) syncRepeat(u *User, a *Alert, in *InAlert, res *SyncResult) {
	now := e.ms()
	if f, ok := u.Fired[a.ID]; ok && f.By == "server" && f.sameVersion(a.Price, a.vdir(), a.Armed) && f.At > in.Triggered {
		res.Fired = append(res.Fired, FiredOut{ID: a.ID, At: f.At, Last: f.Last, Repeat: true, Dir: a.Dir, Wait: a.Wait})
		return
	}
	if in.Triggered <= a.LastFire || in.Triggered < now-clientFresh.Milliseconds() {
		return
	}
	level := a.Cond == "above" || a.Cond == "below"
	if !level && a.Dir == in.Dir && a.Wait == in.Wait {
		return // это пересечение сервер уже увидел сам
	}
	was := a.Dir
	a.Dir, a.Wait, a.Since = in.Dir, in.Wait, now
	e.dirty[u.Key] = true
	if in.Triggered-a.LastFire < repeatGap.Milliseconds() {
		return
	}
	a.LastFire = in.Triggered
	last := in.Last
	if !(last > 0) {
		last = a.Price
	}
	u.Fired[a.ID] = Fired{ID: a.ID, Price: a.Price, Dir: a.Dir, Armed: a.Armed, At: in.Triggered, Last: last, By: "client", Cond: a.Cond, Repeat: true}
	e.send(u, a, alertText(u.Lang, a, was, last, 0), in.Triggered)
}

// retire — эту версию оповещения удалили или заменили на устройстве u. Копии той же версии
// на других устройствах чата тоже убираем и запоминаем, чтобы устаревшая синхронизация их не вернула.
func (e *Engine) retire(u *User, a *Alert) {
	e.dropAlert(u, a.ID)
	e.tombs[versionKey(u.Chat, a.ID, a.Price, a.vdir(), a.Armed)] = e.ms() + tombKeep.Milliseconds()
	for _, other := range e.byChat[u.Chat] {
		if b := other.Alerts[a.ID]; other != u && b != nil && b.sameVersion(a.Price, a.vdir(), a.Armed) {
			e.dropAlert(other, a.ID)
		}
	}
}

func (e *Engine) pruneFired(u *User) {
	old := e.ms() - firedKeep.Milliseconds()
	for id, f := range u.Fired {
		if f.At < old {
			delete(u.Fired, id)
			e.dirty[u.Key] = true
		}
	}
}

func (e *Engine) dropAlert(u *User, id string) {
	if a := u.Alerts[id]; a != nil {
		e.unwatch(a)
		delete(u.Alerts, id)
		e.dirty[u.Key] = true
	}
}

func (e *Engine) watch(u *User, a *Alert) {
	m := e.index[a.SymKey]
	if m == nil {
		m = map[*Alert]*User{}
		e.index[a.SymKey] = m
		e.want = true
	}
	m[a] = u
}

func (e *Engine) unwatch(a *Alert) {
	if m := e.index[a.SymKey]; m != nil {
		delete(m, a)
		if len(m) == 0 {
			delete(e.index, a.SymKey)
			e.want = true
		}
	}
}

// ---------- проверка цены ----------

// hits — дошла ли цена до уровня в этой свече. Свеча, в которой сервер начал следить,
// учитывается только последней ценой: её high/low могли быть до появления оповещения.
func hits(a *Alert, t Tick) bool {
	if t.Start+minute <= a.Since {
		return false
	}
	hi, lo := t.High, t.Low
	if t.Start <= a.Since {
		hi, lo = t.Close, t.Close
	}
	if a.Dir == "up" {
		return hi >= a.Price
	}
	return lo <= a.Price
}

// beyond — цена по ту сторону уровня, откуда начинается пересечение в сторону dir.
func beyond(dir string, price, last float64) bool {
	if dir == "up" {
		return last < price
	}
	return last > price
}

func (e *Engine) OnTick(t Tick) {
	if !(t.Close > 0) {
		return
	}
	now := e.ms()
	for a, u := range e.index[t.Key] {
		if a.Expires > 0 && now >= a.Expires {
			e.dropAlert(u, a.ID)
			continue
		}
		level := a.Cond == "above" || a.Cond == "below"
		if a.Wait && !level {
			// пересечение в одну сторону: сначала цена должна вернуться за уровень
			if t.Start+minute > a.Since && beyond(a.Dir, a.Price, t.Close) {
				a.Wait, a.Since = false, now
				e.dirty[u.Key] = true
			}
			continue
		}
		if hits(a, t) {
			e.fire(u, a, t)
		}
	}
}

func (e *Engine) fire(u *User, a *Alert, t Tick) {
	now := e.ms()
	last := t.Close
	var histAt int64
	if t.Hist {
		histAt = t.Start
		// в исторической свече «сейчас» — это не текущая цена, показываем уровень
		last = a.Price
	}
	was := a.Dir
	if !a.Repeat {
		e.dropAlert(u, a.ID)
	} else {
		// остаётся ждать следующего раза. Свеча срабатывания дальше учитывается только последней ценой:
		// её high и low уже «потрачены» на это пересечение
		quiet := now-a.LastFire < repeatGap.Milliseconds()
		if a.Cond == "" {
			if a.Dir == "up" {
				a.Dir = "down"
			} else {
				a.Dir = "up"
			}
		}
		if a.Cond != "above" && a.Cond != "below" {
			a.Wait = !beyond(a.Dir, a.Price, t.Close)
		}
		a.Since = now
		e.dirty[u.Key] = true
		if quiet {
			return // пересечение в «тихую» минуту состояние меняет, но не сообщает
		}
		a.LastFire = now
	}
	u.Fired[a.ID] = Fired{ID: a.ID, Price: a.Price, Dir: a.Dir, Armed: a.Armed, At: now, Last: last, By: "server", Cond: a.Cond, Repeat: a.Repeat}
	e.dirty[u.Key] = true
	var seq int64
	if a.Repeat {
		seq = now
	}
	e.send(u, a, alertText(u.Lang, a, was, last, histAt), seq)
}

// send — оповещение в Telegram и пушем. В один чат одно и то же оповещение приходит один раз,
// даже если оно есть на нескольких устройствах (синхронизация); пуш — на каждое устройство.
// seq — время срабатывания повторяющегося оповещения: у него «одно и то же» — в пределах минуты.
func (e *Engine) send(u *User, a *Alert, text string, seq int64) {
	now := e.ms()
	once := func(k string) bool {
		if at, ok := e.sent[k]; ok && at+dedupeKeep.Milliseconds() > now {
			return false
		}
		e.sent[k] = now
		return true
	}
	ver := a.vdir()
	if seq > 0 {
		ver += fmt.Sprintf("#%d", seq/repeatGap.Milliseconds())
	}
	if u.Chat != 0 && once(versionKey(u.Chat, a.ID, a.Price, ver, a.Armed)) {
		e.notify.Send(u.Chat, text)
	}
	if u.Push != nil && e.Pusher != nil && once("p|"+u.Key+"|"+versionKey(0, a.ID, a.Price, ver, a.Armed)) {
		e.Pusher.Push(u.Key, *u.Push, pushPayload{Title: tr(u.Lang, "push_title"), Body: text, Tag: a.ID})
	}
}

// Stats — числа для /healthz.
func (e *Engine) Stats() map[string]int {
	n := 0
	for _, u := range e.users {
		n += len(u.Alerts)
	}
	push := 0
	for _, u := range e.users {
		if u.Push != nil {
			push++
		}
	}
	return map[string]int{"devices": len(e.users), "chats": len(e.byChat), "push": push, "alerts": n, "symbols": len(e.index)}
}
