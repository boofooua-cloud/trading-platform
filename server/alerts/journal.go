package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Сборщик журнала сделок: по ключам только для чтения сам, круглосуточно, загружает историю счетов
// с биржи и хранит её, а журнал забирает готовые исполнения. Платная часть сервера: подписка
// привязана к чату Telegram и оплачивается счётом в Crypto Bot (journal_pay.go).
//
// Сделки и статистику сервер не считает — журнал собирает их из исполнений сам, тем же кодом, что
// и при работе через расширение. Серверу остаётся ходить на биржу и дописывать файлы.

// JConfig — настройки сборщика (см. README).
type JConfig struct {
	On    bool
	Vault *Vault
	// подписка: цена в долларах за Period, число счетов
	Price  string
	Slots  int
	Period time.Duration
	// More — другие сроки подписки (например, полгода дешевле); первый срок — Price за Period
	More []Plan
	// Trial — пробный срок без оплаты; взять его можно раз в TrialEvery, пока подписки нет
	Trial      time.Duration
	TrialEvery time.Duration
	// Crypto Pay; без токена оплаты нет и сборщик открыт всем, кто подключился (свой сервер)
	PayToken, PayAPI string
	// чаты с бесплатным доступом
	Free map[int64]bool
	// как часто догружать историю счёта и сколько счетов обновлять одновременно
	Interval time.Duration
	Workers  int
	// сколько хранить данные после окончания подписки
	Keep      time.Duration
	MaxOwners int
	// IPs — адреса, с которых сервер ходит на биржи: пользователь привязывает к ним ключ
	IPs []string
	// JournalURL — адрес журнала для кнопок бота; пусто — кнопки «открыть журнал» нет
	JournalURL string
	Hosts      ExchangeHosts
}

// Plan — срок подписки и его цена в долларах.
type Plan struct {
	Days  int    `json:"days"`
	Price string `json:"price"`
}

// Plans — все сроки подписки: основной и дополнительные.
func (c JConfig) Plans() []Plan {
	return append([]Plan{{Days: int(c.Period.Hours() / 24), Price: c.Price}}, c.More...)
}

// plan — срок по числу дней; 0 — основной.
func (c JConfig) plan(days int) (Plan, bool) {
	for i, p := range c.Plans() {
		if p.Days == days || (days == 0 && i == 0) {
			return p, true
		}
	}
	return Plan{}, false
}

// JInvoice — выставленный и ещё не оплаченный счёт. Days — на какой срок (0 — основной).
type JInvoice struct {
	Days    int    `json:"days,omitempty"`
	ID      int64  `json:"id"`
	URL     string `json:"url"`
	Expires int64  `json:"expires"`
}

// Owner — владелец подписки: чат Telegram.
type Owner struct {
	Chat      int64       `json:"chat"`
	Lang      string      `json:"lang"`
	Created   int64       `json:"created"`
	PaidUntil int64       `json:"paidUntil"`
	Accounts  []*JAccount `json:"accounts"`
	// Invoices — выставленные счета, по одному на срок; Invoice — прежний вид записи (один счёт)
	Invoices []JInvoice `json:"invoices,omitempty"`
	Invoice  *JInvoice  `json:"invoice,omitempty"`
	// PaidIDs — уже зачтённые счета: один счёт дважды не продлевает
	PaidIDs []int64 `json:"paidIds,omitempty"`
	// TrialAt — когда последний раз включали пробный срок
	TrialAt int64 `json:"trialAt,omitempty"`
	// Warned — о чём уже напомнили: 1 — скоро конец подписки, 2 — закончилась, 3 — данные скоро удалятся
	Warned int `json:"warned,omitempty"`
}

// JAccount — счёт: одна пара ключей на одной бирже.
type JAccount struct {
	ID        string `json:"id"`
	Exchange  string `json:"exchange"`
	Kind      string `json:"kind"`
	Label     string `json:"label"`
	Hint      string `json:"hint"`
	AddedAt   int64  `json:"addedAt"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	// Unchecked — биржа не дала проверить, что ключ только для чтения
	Unchecked bool `json:"unchecked,omitempty"`
	// Sealed — зашифрованные ключ и секрет; KeyHash — чтобы не добавить один ключ дважды
	Sealed    string `json:"sealed"`
	KeyHash   string `json:"keyHash"`
	DepthDays int    `json:"depthDays"`
	// Gen меняется, когда история счёта начата заново: журнал выбрасывает то, что успел забрать
	Gen int64  `json:"gen"`
	St  JState `json:"st"`

	busy bool
	// restart — глубину увеличили во время загрузки: историю начнём заново, когда загрузка закончится
	restart bool
}

// JState — ход загрузки счёта.
type JState struct {
	// PulledAt — когда история последний раз была загружена до конца
	PulledAt  int64 `json:"pulledAt"`
	StartedAt int64 `json:"startedAt"`
	Since     int64 `json:"since"`
	// From — с какого момента история загружена полностью; 0 — не записано (счёт загружен раньше)
	From int64 `json:"from,omitempty"`
	// Reload — история загружается заново после увеличения глубины
	Reload   bool            `json:"reload,omitempty"`
	Progress float64         `json:"progress"`
	Cursor   json.RawMessage `json:"cursor,omitempty"`
	// Rev растёт, когда у счёта появляются новые исполнения или меняется состояние
	Rev        int64  `json:"rev"`
	Err        string `json:"err,omitempty"`
	Msg        string `json:"msg,omitempty"`
	NextAt     int64  `json:"nextAt"`
	Fails      int    `json:"fails,omitempty"`
	LastFill   int64  `json:"lastFill,omitempty"`
	FillsPos   int64  `json:"fillsPos"`
	FundingPos int64  `json:"fundingPos"`
	// Recent — идентификаторы недавних записей: следующая загрузка идёт с запасом назад и не должна их повторить
	Recent   map[string]int64 `json:"recent,omitempty"`
	Snapshot *JSnapshot       `json:"snapshot,omitempty"`
	// о чём уже написали в Telegram
	AuthWarned bool `json:"authWarned,omitempty"`
	ExpWarned  bool `json:"expWarned,omitempty"`
}

const (
	jOverlap    = 30 * time.Minute // после первой загрузки берём с запасом назад: биржа дописывает задним числом
	jRecentKeep = 2 * time.Hour
	jMaxLabel   = 40
	jIdleAfter  = 7 * 24 * time.Hour // счёт без сделок неделю обновляется реже
	jIdleFactor = 4
)

type Journal struct {
	cfg     JConfig
	store   *JStore
	notify  Notifier
	pay     *CryptoPay
	clients map[string]JClient
	now     func() time.Time

	mu     sync.Mutex
	owners map[int64]*Owner
	dirty  map[int64]bool
	wake   chan struct{}
	sem    chan struct{}
	ctx    context.Context
}

func NewJournal(cfg JConfig, store *JStore, owners map[int64]*Owner, n Notifier, clients map[string]JClient) *Journal {
	j := &Journal{cfg: cfg, store: store, notify: n, clients: clients, now: time.Now,
		owners: owners, dirty: map[int64]bool{}, wake: make(chan struct{}, 1), sem: make(chan struct{}, max(1, cfg.Workers)), ctx: context.Background()}
	if cfg.PayToken != "" {
		j.pay = NewCryptoPay(cfg.PayAPI, cfg.PayToken)
	}
	return j
}

func (j *Journal) ms() int64 { return j.now().UnixMilli() }

// free — чату платить не нужно: он в списке бесплатных или оплата на сервере не настроена.
func (j *Journal) free(chat int64) bool { return j.pay == nil || j.cfg.Free[chat] }

func (j *Journal) active(o *Owner) bool {
	return j.free(o.Chat) || o.PaidUntil > j.ms()
}

func (j *Journal) kick() {
	select {
	case j.wake <- struct{}{}:
	default:
	}
}

// ---------- расписание ----------

// Run — главный цикл: раз в несколько секунд запускает загрузку счетов, которым пора, проверяет
// оплату выставленных счетов, сохраняет изменения; раз в час напоминает о подписке и чистит старое.
func (j *Journal) Run(ctx context.Context) {
	j.mu.Lock()
	j.ctx = ctx
	j.mu.Unlock()
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	j.housekeeping()
	for n := 1; ; n++ {
		select {
		case <-ctx.Done():
			j.flush()
			return
		case <-j.wake:
		case <-t.C:
			if n%3 == 0 {
				j.checkInvoices(ctx)
			}
			if n%1200 == 0 {
				j.housekeeping()
			}
		}
		j.schedule(ctx)
		j.flush()
	}
}

func (j *Journal) schedule(ctx context.Context) {
	j.mu.Lock()
	defer j.mu.Unlock()
	now := j.ms()
	for _, o := range j.owners {
		if !j.active(o) {
			continue
		}
		for _, a := range o.Accounts {
			if a.busy || a.St.NextAt > now {
				continue
			}
			select {
			case j.sem <- struct{}{}:
			default:
				return // все исполнители заняты — остальные счета подождут следующего круга
			}
			a.busy = true
			go func(chat int64, id string) {
				defer func() { <-j.sem; j.kick() }()
				j.syncAccount(ctx, chat, id)
			}(o.Chat, a.ID)
		}
	}
}

func (j *Journal) flush() {
	j.mu.Lock()
	defer j.mu.Unlock()
	for chat := range j.dirty {
		if o := j.owners[chat]; o != nil {
			if err := j.store.Save(o); err != nil {
				logf("журнал: запись: %v", err)
				continue
			}
		}
		delete(j.dirty, chat)
	}
}

// saveNow — запись сразу: место остановки загрузки должно попасть на диск вместе с размером истории.
func (j *Journal) saveNow(o *Owner) {
	if err := j.store.Save(o); err != nil {
		logf("журнал: запись: %v", err)
		j.dirty[o.Chat] = true
		return
	}
	delete(j.dirty, o.Chat)
}

func (j *Journal) find(chat int64, id string) (*Owner, *JAccount) {
	o := j.owners[chat]
	if o == nil {
		return nil, nil
	}
	for _, a := range o.Accounts {
		if a.ID == id {
			return o, a
		}
	}
	return o, nil
}

func (j *Journal) aad(chat int64, id string) string { return strconv.FormatInt(chat, 10) + "|" + id }

// syncAccount догружает историю счёта до текущего момента. Работает порциями и после каждой
// запоминает место остановки: перезапуск сервера продолжает с него.
func (j *Journal) syncAccount(ctx context.Context, chat int64, id string) {
	j.mu.Lock()
	o, a := j.find(chat, id)
	if a == nil {
		j.mu.Unlock()
		return
	}
	client := j.clients[a.Exchange+":"+a.Kind]
	raw, err := j.cfg.Vault.Open(a.Sealed, j.aad(chat, id))
	var creds Creds
	if err == nil {
		err = json.Unmarshal(raw, &creds)
	}
	if err != nil || client == nil {
		a.busy = false
		a.St.Err, a.St.Msg = "no-account", ""
		a.St.NextAt = j.ms() + (24 * time.Hour).Milliseconds()
		j.dirty[chat] = true
		j.mu.Unlock()
		return
	}
	st := &a.St
	if len(st.Cursor) == 0 {
		st.StartedAt = j.ms()
		if st.PulledAt > 0 {
			st.Since = st.PulledAt - jOverlap.Milliseconds()
		} else {
			st.Since = wantFrom(a, st.StartedAt)
		}
		st.Progress = 0
	}
	since, cursor, started := st.Since, st.Cursor, st.StartedAt
	seen := map[string]int64{}
	for k, v := range st.Recent {
		seen[k] = v
	}
	fillsPos, fundPos := st.FillsPos, st.FundingPos
	j.mu.Unlock()

	added := 0
	var runErr error
	for {
		chunk, err := client.Pull(ctx, creds, since, cursor)
		if err != nil {
			runErr = err
			break
		}
		fills := chunk.Fills[:0]
		lastFill := int64(0)
		for _, f := range chunk.Fills {
			if _, dup := seen[f.ID]; dup || f.ID == "" {
				continue
			}
			seen[f.ID] = f.T
			lastFill = max(lastFill, f.T)
			fills = append(fills, f)
		}
		funding := chunk.Funding[:0]
		for _, f := range chunk.Funding {
			if _, dup := seen[f.ID]; dup || f.ID == "" {
				continue
			}
			seen[f.ID] = f.T
			funding = append(funding, f)
		}
		if fillsPos, err = j.store.Append(chat, id, "fills", fillsPos, encodeRows(fills)); err == nil {
			fundPos, err = j.store.Append(chat, id, "funding", fundPos, encodeRows(funding))
		}
		if err != nil {
			logf("журнал: запись истории: %v", err)
			runErr = jerr("exchange", "storage")
			break
		}
		added += len(fills) + len(funding)
		cursor = chunk.Next

		j.mu.Lock()
		o, a = j.find(chat, id)
		if a == nil { // счёт удалили во время загрузки
			j.mu.Unlock()
			j.store.DeleteRows(chat, id)
			return
		}
		st = &a.St
		st.FillsPos, st.FundingPos = fillsPos, fundPos
		st.Cursor, st.Progress = cursor, chunk.Progress
		st.LastFill = max(st.LastFill, lastFill)
		j.saveNow(o)
		j.mu.Unlock()
		if len(cursor) == 0 {
			break
		}
	}

	var snap *JSnapshot
	if runErr == nil {
		// состояние счёта не критично: история уже загружена
		snap, _ = client.Snapshot(ctx, creds)
	}

	j.mu.Lock()
	defer j.mu.Unlock()
	o, a = j.find(chat, id)
	if a == nil {
		j.store.DeleteRows(chat, id)
		return
	}
	st = &a.St
	a.busy = false
	now := j.ms()
	if a.restart {
		// пока шла загрузка, глубину увеличили: всё, что она успела, будет загружено заново
		j.restartHistory(chat, o, a)
		return
	}
	if runErr != nil {
		code, msg := errCodeOf(runErr)
		if ctx.Err() != nil {
			// сервер останавливается — это не ошибка счёта
			st.NextAt = now
		} else {
			// сохранённое место остановки больше не годится — начнём заново
			if code == "bad-request" {
				st.Cursor = nil
			}
			st.Err, st.Msg = code, msg
			st.Fails++
			st.NextAt = now + j.backoff(code, st.Fails).Milliseconds()
			if code == "auth" && !st.AuthWarned {
				st.AuthWarned = true
				j.notify.SendRich(chat, j.msg(o.Lang, tr(o.Lang, "j_key_bad", accountTitle(a)), false))
			}
		}
		// историю, загружаемую заново, журнал заберёт целиком — иначе на время сбоя сделки пропали бы
		if added > 0 && !st.Reload {
			st.Rev++
		}
		j.dirty[chat] = true
		return
	}
	// помним только недавние идентификаторы: следующая загрузка заглянет назад не дальше
	recent := map[string]int64{}
	for k, t := range seen {
		if t >= started-jRecentKeep.Milliseconds() {
			recent[k] = t
		}
	}
	st.Recent = recent
	if snap != nil && !sameSnapshot(st.Snapshot, snap) {
		st.Snapshot = snap
		added++
	}
	if added > 0 || st.PulledAt == 0 {
		st.Rev++
	}
	if f := loadedFrom(a); f > 0 {
		st.From = min(f, since)
	} else {
		st.From = since
	}
	st.Reload = false
	st.PulledAt, st.Progress = started, 1
	st.Err, st.Msg, st.Fails, st.AuthWarned = "", "", 0, false
	every := j.cfg.Interval
	if st.LastFill < now-jIdleAfter.Milliseconds() && (snap == nil || len(snap.Positions) == 0) {
		every *= jIdleFactor
	}
	st.NextAt = now + every.Milliseconds()
	j.dirty[chat] = true
}

func (j *Journal) backoff(code string, fails int) time.Duration {
	switch code {
	case "auth", "geo":
		return 6 * time.Hour // ключ не подходит — от частых попыток лучше не станет
	}
	d := time.Minute << min(fails-1, 6)
	return min(d, time.Hour)
}

func sameSnapshot(a, b *JSnapshot) bool {
	if a == nil || b == nil {
		return a == b
	}
	x, y := *a, *b
	x.At, y.At = 0, 0
	bx, _ := json.Marshal(x)
	by, _ := json.Marshal(y)
	return string(bx) == string(by)
}

func accountTitle(a *JAccount) string {
	name := map[string]string{"binance": "Binance", "bybit": "Bybit"}[a.Exchange]
	if a.Label != "" {
		return name + " «" + a.Label + "»"
	}
	return name + " ••••" + a.Hint
}

// ---------- подписка ----------

// housekeeping — напоминания о подписке и ключах, удаление данных после долгой неоплаты.
func (j *Journal) housekeeping() {
	j.mu.Lock()
	defer j.mu.Unlock()
	now := j.ms()
	day := dayMs
	for chat, o := range j.owners {
		if o.dropInvoices(func(inv JInvoice) bool { return inv.Expires+300_000 < now }) {
			j.dirty[chat] = true
		}
		if !j.free(chat) {
			left := o.PaidUntil - now
			switch {
			case o.PaidUntil == 0:
				// ещё не платил: запись без счетов и без выставленного счёта не нужна
				if len(o.Accounts) == 0 && len(o.Invoices) == 0 && o.Created < now-day {
					delete(j.owners, chat)
					delete(j.dirty, chat)
					j.store.DeleteOwner(chat)
					continue
				}
			case left > 0 && left < 3*day && o.Warned < 1 && len(o.Accounts) > 0:
				o.Warned = 1
				j.dirty[chat] = true
				j.notify.SendRich(chat, j.msg(o.Lang, tr(o.Lang, "j_soon", fmtDay(o.PaidUntil)), true))
			case left <= 0 && o.Warned < 2:
				o.Warned = 2
				j.dirty[chat] = true
				if len(o.Accounts) > 0 {
					j.notify.SendRich(chat, j.msg(o.Lang, tr(o.Lang, "j_expired", int(j.cfg.Keep.Hours()/24)), true))
				}
			case left <= 0 && -left > j.cfg.Keep.Milliseconds()-3*day && o.Warned < 3 && len(o.Accounts) > 0:
				o.Warned = 3
				j.dirty[chat] = true
				j.notify.SendRich(chat, j.msg(o.Lang, tr(o.Lang, "j_wipe_soon"), true))
			case left <= 0 && -left > j.cfg.Keep.Milliseconds():
				// подписка давно закончилась — ключи и история удаляются
				had := len(o.Accounts) > 0
				delete(j.owners, chat)
				delete(j.dirty, chat)
				j.store.DeleteOwner(chat)
				if had {
					j.notify.Send(chat, tr(o.Lang, "j_wiped"))
				}
				continue
			}
		}
		for _, a := range o.Accounts {
			if a.ExpiresAt > 0 && a.ExpiresAt-now < 7*day && !a.St.ExpWarned {
				a.St.ExpWarned = true
				j.dirty[chat] = true
				j.notify.SendRich(chat, j.msg(o.Lang, tr(o.Lang, "j_key_exp", accountTitle(a), fmtDay(a.ExpiresAt)), false))
			}
		}
	}
}

func fmtDay(ms int64) string { return time.UnixMilli(ms).UTC().Format("02.01.2006") }

var (
	errJFull     = errors.New("full")
	errJInactive = errors.New("inactive")
	errJLimit    = errors.New("limit")
	errJDup      = errors.New("duplicate")
	errJNotFound = errors.New("not_found")
	errJBusy     = errors.New("busy")
	errJNoPay    = errors.New("no_pay")
)

// owner возвращает запись владельца, создавая её при первом обращении.
func (j *Journal) owner(chat int64, l string) (*Owner, error) {
	if o := j.owners[chat]; o != nil {
		return o, nil
	}
	if len(j.owners) >= j.cfg.MaxOwners {
		return nil, errJFull
	}
	now := j.ms()
	o := &Owner{Chat: chat, Lang: lang(l), Created: now}
	j.owners[chat] = o
	j.dirty[chat] = true
	return o, nil
}

// dropInvoices убирает счета, для которых gone вернула true; сообщает, изменился ли список.
func (o *Owner) dropInvoices(gone func(JInvoice) bool) bool {
	// запись прежнего вида: один счёт
	if o.Invoice != nil {
		o.Invoices = append(o.Invoices, *o.Invoice)
		o.Invoice = nil
	}
	kept := o.Invoices[:0]
	for _, inv := range o.Invoices {
		if !gone(inv) {
			kept = append(kept, inv)
		}
	}
	changed := len(kept) != len(o.Invoices)
	o.Invoices = kept
	return changed
}

// credit зачитывает оплаченный счёт: подписка продлевается на его срок от конца текущей (или от сейчас).
func (j *Journal) credit(o *Owner, inv JInvoice) bool {
	for _, id := range o.PaidIDs {
		if id == inv.ID {
			return false
		}
	}
	plan, ok := j.cfg.plan(inv.Days)
	if !ok {
		// срок с тех пор убрали из настроек — счёт был выставлен на него, его и засчитываем
		plan = Plan{Days: inv.Days}
	}
	now := j.ms()
	o.PaidUntil = max(o.PaidUntil, now) + int64(plan.Days)*dayMs
	o.PaidIDs = append(o.PaidIDs, inv.ID)
	if len(o.PaidIDs) > 50 {
		o.PaidIDs = o.PaidIDs[len(o.PaidIDs)-50:]
	}
	o.Warned = 0
	o.dropInvoices(func(x JInvoice) bool { return x.ID == inv.ID })
	// загрузка, стоявшая без подписки, продолжается сразу
	for _, a := range o.Accounts {
		a.St.NextAt = min(a.St.NextAt, now)
	}
	j.dirty[o.Chat] = true
	j.notify.SendRich(o.Chat, j.msg(o.Lang, tr(o.Lang, "j_paid", fmtDay(o.PaidUntil)), false))
	return true
}

// trialOpen — можно ли чату включить пробный срок: оплата на сервере есть, подписки сейчас нет,
// и с прошлого пробного срока прошло TrialEvery. Вызывается под блокировкой.
func (j *Journal) trialOpen(chat int64) bool {
	if j.cfg.Trial <= 0 || j.free(chat) {
		return false
	}
	o := j.owners[chat]
	if o == nil {
		return len(j.owners) < j.cfg.MaxOwners
	}
	now := j.ms()
	return o.PaidUntil <= now && (o.TrialAt == 0 || now-o.TrialAt >= j.cfg.TrialEvery.Milliseconds())
}

// StartTrial включает пробный срок. false — сейчас он недоступен.
func (j *Journal) StartTrial(chat int64, l string) (until int64, ok bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if !j.trialOpen(chat) {
		return 0, false
	}
	o, err := j.owner(chat, l)
	if err != nil {
		return 0, false
	}
	now := j.ms()
	o.TrialAt, o.PaidUntil, o.Warned = now, now+j.cfg.Trial.Milliseconds(), 0
	for _, a := range o.Accounts {
		a.St.NextAt = min(a.St.NextAt, now)
	}
	j.dirty[chat] = true
	j.kick()
	return o.PaidUntil, true
}

// TrialOffer — предложение пробного срока в Telegram тем, кто не подписан. ok == false — предлагать нечего.
func (j *Journal) TrialOffer(chat int64, l string) (Msg, bool) {
	j.mu.Lock()
	open := j.trialOpen(chat)
	j.mu.Unlock()
	if !open {
		return Msg{}, false
	}
	days := int(j.cfg.Trial.Hours() / 24)
	return Msg{Text: tr(l, "j_trial_offer", periodText(l, days), j.cfg.Slots, j.plansText(l)),
		Rows: [][]Button{{{Text: tr(l, "b_trial", periodText(l, days)), Data: "/trial"}}}}, true
}

// BotTrial — ответ на /trial.
func (j *Journal) BotTrial(chat int64, l string) Msg {
	until, ok := j.StartTrial(chat, l)
	if !ok {
		m := j.BotStatus(chat, l)
		m.Text = tr(l, "j_trial_no") + "\n\n" + m.Text
		return m
	}
	return j.msg(l, tr(l, "j_trial_on", fmtDay(until)), false)
}

// Pay возвращает ссылку на оплату срока days (0 — основной): действующий счёт на этот срок или новый.
func (j *Journal) Pay(ctx context.Context, chat int64, l string, days int) (string, error) {
	if j.pay == nil || j.cfg.Free[chat] {
		return "", errJNoPay
	}
	plan, ok := j.cfg.plan(days)
	if !ok {
		return "", errJNotFound
	}
	j.mu.Lock()
	o, err := j.owner(chat, l)
	if err != nil {
		j.mu.Unlock()
		return "", err
	}
	o.dropInvoices(func(JInvoice) bool { return false })
	for _, inv := range o.Invoices {
		if (inv.Days == plan.Days || (inv.Days == 0 && plan.Days == j.cfg.Plans()[0].Days)) && inv.Expires > j.ms()+60_000 {
			j.mu.Unlock()
			return inv.URL, nil
		}
	}
	lng := o.Lang
	j.mu.Unlock()

	const ttl = time.Hour
	inv, err := j.pay.CreateInvoice(ctx, plan.Price, strconv.FormatInt(chat, 10), tr(lng, "j_invoice", periodText(lng, plan.Days), j.cfg.Slots), int(ttl.Seconds()))
	if err != nil {
		logf("журнал: счёт: %v", err)
		return "", err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if o = j.owners[chat]; o == nil {
		return "", errJNotFound
	}
	o.Invoices = append(o.Invoices, JInvoice{ID: inv.ID, URL: inv.URL, Days: plan.Days, Expires: j.ms() + ttl.Milliseconds()})
	j.dirty[chat] = true
	return inv.URL, nil
}

// checkInvoices спрашивает у Crypto Pay состояние выставленных счетов (вебхук не нужен).
func (j *Journal) checkInvoices(ctx context.Context) {
	if j.pay == nil {
		return
	}
	j.mu.Lock()
	var ids []int64
	now := j.ms()
	for _, o := range j.owners {
		o.dropInvoices(func(JInvoice) bool { return false })
		for _, inv := range o.Invoices {
			// просроченный счёт спрашиваем ещё немного: оплата могла пройти в последнюю секунду
			if inv.Expires+120_000 > now {
				ids = append(ids, inv.ID)
			}
		}
	}
	j.mu.Unlock()
	for len(ids) > 0 {
		batch := ids[:min(len(ids), 100)]
		ids = ids[len(batch):]
		list, err := j.pay.Invoices(ctx, batch)
		if err != nil {
			if ctx.Err() == nil {
				logf("журнал: проверка оплаты: %v", err)
			}
			return
		}
		j.mu.Lock()
		for _, inv := range list {
			chat, err := strconv.ParseInt(inv.Payload, 10, 64)
			if err != nil {
				continue
			}
			o := j.owners[chat]
			if o == nil {
				continue
			}
			// счёт засчитывается только тому, кому выставлен
			for _, mine := range o.Invoices {
				if mine.ID != inv.ID {
					continue
				}
				switch inv.Status {
				case "paid":
					j.credit(o, mine)
				case "expired":
					o.dropInvoices(func(x JInvoice) bool { return x.ID == inv.ID })
					j.dirty[chat] = true
				}
				break
			}
		}
		j.mu.Unlock()
	}
}

// ---------- счета ----------

// AccountView — счёт для журнала: без ключей.
type AccountView struct {
	ID        string `json:"id"`
	Exchange  string `json:"exchange"`
	Kind      string `json:"kind"`
	Label     string `json:"label"`
	Hint      string `json:"hint"`
	AddedAt   int64  `json:"addedAt"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	Unchecked bool   `json:"unchecked,omitempty"`
	Gen       int64  `json:"gen"`
	// DepthDays — на сколько дней назад нужна история; больше, чем отдаёт биржа, — вся доступная
	DepthDays int `json:"depthDays"`
	Status    struct {
		Busy     bool    `json:"busy"`
		Progress float64 `json:"progress"`
		PulledAt int64   `json:"pulledAt"`
		Rev      int64   `json:"rev"`
		// From — с какого момента история загружена; 0 — ещё неизвестно
		From    int64  `json:"from,omitempty"`
		Error   string `json:"error,omitempty"`
		Message string `json:"message,omitempty"`
	} `json:"status"`
}

func viewOf(a *JAccount) AccountView {
	v := AccountView{ID: a.ID, Exchange: a.Exchange, Kind: a.Kind, Label: a.Label, Hint: a.Hint, AddedAt: a.AddedAt, ExpiresAt: a.ExpiresAt, Unchecked: a.Unchecked, Gen: a.Gen, DepthDays: a.DepthDays}
	v.Status.Busy, v.Status.Progress, v.Status.PulledAt, v.Status.Rev = a.busy, a.St.Progress, a.St.PulledAt, a.St.Rev
	if a.St.PulledAt > 0 {
		v.Status.From = loadedFrom(a)
	}
	if !a.busy {
		v.Status.Error, v.Status.Message = a.St.Err, a.St.Msg
	}
	return v
}

// JStatus — состояние подписки и счета владельца.
type JStatus struct {
	// Trial — сколько дней пробного срока можно включить сейчас; 0 — нельзя
	Trial     int           `json:"trial"`
	Active    bool          `json:"active"`
	Free      bool          `json:"free"`
	PaidUntil int64         `json:"paidUntil"`
	Slots     int           `json:"slots"`
	Invoice   string        `json:"invoice,omitempty"`
	Accounts  []AccountView `json:"accounts"`
}

func (j *Journal) Status(chat int64) JStatus {
	j.mu.Lock()
	defer j.mu.Unlock()
	s := JStatus{Free: j.free(chat), Slots: j.cfg.Slots, Accounts: []AccountView{}}
	if j.trialOpen(chat) {
		s.Trial = int(j.cfg.Trial.Hours() / 24)
	}
	s.Active = s.Free
	if o := j.owners[chat]; o != nil {
		s.Active = j.active(o)
		s.PaidUntil = o.PaidUntil
		for _, inv := range o.Invoices {
			if inv.Expires > j.ms() {
				s.Invoice = inv.URL
			}
		}
		if o.Invoice != nil && o.Invoice.Expires > j.ms() {
			s.Invoice = o.Invoice.URL
		}
		for _, a := range o.Accounts {
			s.Accounts = append(s.Accounts, viewOf(a))
		}
	}
	return s
}

func cleanLabel(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > jMaxLabel {
		s = string(r[:jMaxLabel])
	}
	return s
}

func newID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// AddAccount проверяет ключ на бирже (рабочий, только для чтения) и добавляет счёт.
func (j *Journal) AddAccount(ctx context.Context, chat int64, l, exchange, kind, label string, creds Creds, depthDays int) (*AccountView, error) {
	client := j.clients[exchange+":"+kind]
	if client == nil || len(creds.Key) < 8 || len(creds.Key) > 200 || len(creds.Secret) < 8 || len(creds.Secret) > 400 ||
		strings.ContainsAny(creds.Key+creds.Secret, " \t\r\n") {
		return nil, jerr("bad-request", "")
	}
	sum := sha256.Sum256([]byte(exchange + "|" + creds.Key))
	hash := hex.EncodeToString(sum[:])
	pre := func() (*Owner, error) {
		o, err := j.owner(chat, l)
		if err != nil {
			return nil, err
		}
		if !j.active(o) {
			return nil, errJInactive
		}
		if len(o.Accounts) >= j.cfg.Slots {
			return nil, errJLimit
		}
		for _, a := range o.Accounts {
			if a.KeyHash == hash {
				return nil, errJDup
			}
		}
		return o, nil
	}
	j.mu.Lock()
	_, err := pre()
	j.mu.Unlock()
	if err != nil {
		return nil, err
	}

	vctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	exp, unchecked, err := client.Verify(vctx, creds)
	cancel()
	if err != nil {
		return nil, err
	}

	j.mu.Lock()
	defer j.mu.Unlock()
	o, err := pre()
	if err != nil {
		return nil, err
	}
	hint := creds.Key
	if len(hint) > 4 {
		hint = hint[len(hint)-4:]
	}
	a := &JAccount{ID: newID(), Exchange: exchange, Kind: kind, Label: cleanLabel(label), Hint: hint, AddedAt: j.ms(),
		ExpiresAt: exp, Unchecked: unchecked, KeyHash: hash, DepthDays: min(max(depthDays, 1), jMaxDepthDays), Gen: j.ms()}
	raw, _ := json.Marshal(creds)
	a.Sealed = j.cfg.Vault.Seal(raw, j.aad(chat, a.ID))
	o.Accounts = append(o.Accounts, a)
	sort.SliceStable(o.Accounts, func(x, y int) bool { return o.Accounts[x].AddedAt < o.Accounts[y].AddedAt })
	j.saveNow(o)
	j.kick()
	v := viewOf(a)
	return &v, nil
}

func (j *Journal) Rename(chat int64, id, label string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	_, a := j.find(chat, id)
	if a == nil {
		return errJNotFound
	}
	a.Label = cleanLabel(label)
	j.dirty[chat] = true
	return nil
}

const jMaxDepthDays = 730

// historyDepth — на сколько назад биржа отдаёт историю, мс.
func historyDepth(exchange string) int64 {
	if exchange == "binance" {
		return binanceDepth
	}
	return bybitDepth
}

// wantFrom — с какого момента нужна история счёта: на выбранную глубину, но не глубже, чем отдаёт биржа.
func wantFrom(a *JAccount, now int64) int64 {
	return max(now-int64(a.DepthDays)*dayMs, now-historyDepth(a.Exchange))
}

// loadedFrom — с какого момента история счёта загружена. У счетов, загруженных до того, как это
// стали запоминать, — по дате добавления и глубине: первая загрузка шла сразу после добавления.
func loadedFrom(a *JAccount) int64 {
	if a.St.From > 0 {
		return a.St.From
	}
	if a.St.PulledAt == 0 {
		return 0
	}
	return wantFrom(a, a.AddedAt)
}

// SetDepth меняет глубину истории счёта. Если нужно глубже загруженного — история загружается заново
// с нового момента (по файлам только дописывают, поэтому старую часть не вставить перед новой);
// журнал заменит сделки, когда загрузка закончится. Если меньше — ничего не удаляется.
func (j *Journal) SetDepth(chat int64, id string, days int) error {
	if days < 1 || days > jMaxDepthDays {
		return jerr("bad-request", "")
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	o, a := j.find(chat, id)
	if a == nil {
		return errJNotFound
	}
	// без подписки история не загрузится — нельзя стирать загруженное
	if !j.active(o) {
		return errJInactive
	}
	// начало загруженного у старых счетов считается от глубины — запоминаем его до того, как она изменится
	if a.St.PulledAt > 0 && a.St.From == 0 {
		a.St.From = loadedFrom(a)
	}
	a.DepthDays = days
	j.dirty[chat] = true
	have := loadedFrom(a)
	if a.St.PulledAt == 0 {
		have = 0
		if a.busy || len(a.St.Cursor) > 0 {
			have = a.St.Since // первая загрузка идёт со старой глубиной
		}
	}
	if have == 0 || wantFrom(a, j.ms()) >= have-dayMs {
		return nil
	}
	if a.busy {
		a.restart = true
	} else {
		j.restartHistory(chat, o, a)
	}
	return nil
}

// restartHistory стирает историю счёта и начинает её загрузку заново. Вызывается под j.mu, когда
// загрузка счёта не идёт.
func (j *Journal) restartHistory(chat int64, o *Owner, a *JAccount) {
	j.store.DeleteRows(chat, a.ID)
	old := a.St
	// версию не сбрасываем: журнал заберёт историю, когда она загрузится вся, а до тех пор покажет прежнюю
	a.St = JState{Rev: old.Rev, Reload: true, Snapshot: old.Snapshot, AuthWarned: old.AuthWarned, ExpWarned: old.ExpWarned}
	a.Gen = max(j.ms(), a.Gen+1)
	a.restart = false
	j.saveNow(o)
	j.kick()
}

// RemoveAccount удаляет счёт: ключ и вся его история стираются.
func (j *Journal) RemoveAccount(chat int64, id string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	o, a := j.find(chat, id)
	if a == nil {
		return errJNotFound
	}
	list := o.Accounts[:0]
	for _, x := range o.Accounts {
		if x.ID != id {
			list = append(list, x)
		}
	}
	o.Accounts = list
	j.saveNow(o)
	// идущая загрузка сама увидит, что счёта нет, и уберёт за собой
	j.store.DeleteRows(chat, id)
	return nil
}

// Wipe удаляет все счета владельца с ключами и историей. Оплаченный срок остаётся.
func (j *Journal) Wipe(chat int64) {
	j.mu.Lock()
	defer j.mu.Unlock()
	o := j.owners[chat]
	if o == nil {
		return
	}
	for _, a := range o.Accounts {
		j.store.DeleteRows(chat, a.ID)
	}
	o.Accounts = nil
	j.saveNow(o)
}

// Refresh просит догрузить счёт сейчас, не дожидаясь расписания.
func (j *Journal) Refresh(chat int64, id string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	o, a := j.find(chat, id)
	if a == nil {
		return errJNotFound
	}
	if !j.active(o) {
		return errJInactive
	}
	if !a.busy {
		a.St.NextAt = 0
		j.kick()
	}
	return nil
}

// JData — порция истории счёта для журнала.
type JData struct {
	Gen        int64           `json:"gen"`
	Rev        int64           `json:"rev"`
	PulledAt   int64           `json:"pulledAt"`
	Fills      json.RawMessage `json:"fills"`
	FillsPos   int64           `json:"fillsPos"`
	Funding    json.RawMessage `json:"funding"`
	FundingPos int64           `json:"fundingPos"`
	// More — за один ответ всё не поместилось, нужно спросить ещё
	More     bool       `json:"more"`
	Snapshot *JSnapshot `json:"snapshot,omitempty"`
}

// Data отдаёт историю счёта с позиций, до которых журнал её уже забрал. gen не совпал — с начала.
func (j *Journal) Data(chat int64, id string, gen, fillsFrom, fundingFrom int64) (*JData, error) {
	j.mu.Lock()
	_, a := j.find(chat, id)
	if a == nil {
		j.mu.Unlock()
		return nil, errJNotFound
	}
	d := &JData{Gen: a.Gen, Rev: a.St.Rev, PulledAt: a.St.PulledAt, Snapshot: a.St.Snapshot}
	fillsEnd, fundEnd := a.St.FillsPos, a.St.FundingPos
	j.mu.Unlock()
	if gen != d.Gen {
		fillsFrom, fundingFrom = 0, 0
	}
	var err error
	if d.Fills, d.FillsPos, err = j.store.Read(chat, id, "fills", fillsFrom, fillsEnd); err != nil {
		return nil, err
	}
	if d.Funding, d.FundingPos, err = j.store.Read(chat, id, "funding", fundingFrom, fundEnd); err != nil {
		return nil, err
	}
	d.More = d.FillsPos < fillsEnd || d.FundingPos < fundEnd
	return d, nil
}

// ---------- бот ----------

// periodText — срок словами: «30 дней», «6 месяцев».
func periodText(l string, days int) string {
	n, forms := days, [3]string{"день", "дня", "дней"}
	en := [2]string{"day", "days"}
	if days >= 60 && days%30 == 0 {
		n, forms, en = days/30, [3]string{"месяц", "месяца", "месяцев"}, [2]string{"month", "months"}
	}
	if lang(l) == "en" {
		if n == 1 {
			return strconv.Itoa(n) + " " + en[0]
		}
		return strconv.Itoa(n) + " " + en[1]
	}
	form := forms[2]
	if a, b := n%100, n%10; a < 10 || a > 20 {
		if b == 1 {
			form = forms[0]
		} else if b >= 2 && b <= 4 {
			form = forms[1]
		}
	}
	return strconv.Itoa(n) + " " + form
}

// payRows — кнопки оплаты: по одной на срок.
func (j *Journal) payRows(l string, renew bool) [][]Button {
	key := "b_pay"
	if renew {
		key = "b_renew"
	}
	var rows [][]Button
	for _, p := range j.cfg.Plans() {
		rows = append(rows, []Button{{Text: tr(l, key, periodText(l, p.Days), p.Price), Data: "/pay " + strconv.Itoa(p.Days)}})
	}
	return rows
}

// plansText — «5 $ за 30 дней или 20 $ за 6 месяцев».
func (j *Journal) plansText(l string) string {
	var parts []string
	for _, p := range j.cfg.Plans() {
		parts = append(parts, tr(l, "j_plan", p.Price, periodText(l, p.Days)))
	}
	return strings.Join(parts, tr(l, "j_or"))
}

// msg — сообщение бота о подписке или ключах с кнопками: «оплатить» и «открыть журнал».
func (j *Journal) msg(l, text string, pay bool) Msg {
	m := Msg{Text: text}
	if pay && j.pay != nil {
		m.Rows = append(m.Rows, j.payRows(l, true)...)
	}
	if j.cfg.JournalURL != "" {
		m.Rows = append(m.Rows, []Button{{Text: tr(l, "b_open_journal"), URL: j.cfg.JournalURL}})
	}
	return m
}

// Lang — язык сообщений владельца; пусто — чат журналом не пользовался.
func (j *Journal) Lang(chat int64) string {
	j.mu.Lock()
	defer j.mu.Unlock()
	if o := j.owners[chat]; o != nil {
		return o.Lang
	}
	return ""
}

// SetLang меняет язык сообщений владельца (выбран в боте). false — такого владельца нет.
func (j *Journal) SetLang(chat int64, l string) bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	o := j.owners[chat]
	if o == nil {
		return false
	}
	o.Lang = lang(l)
	j.dirty[chat] = true
	return true
}

// Paying — чат платит за подписку (не бесплатный доступ и не пробный срок без оплаты).
func (j *Journal) Paying(chat int64) bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	o := j.owners[chat]
	return o != nil && len(o.PaidIDs) > 0 && o.PaidUntil > j.ms()
}

// BotStatus — ответ на /journal.
func (j *Journal) BotStatus(chat int64, l string) Msg {
	s := j.Status(chat)
	var lines []string
	switch {
	case s.Free:
		lines = append(lines, tr(l, "j_st_free"))
	case s.Active:
		lines = append(lines, tr(l, "j_st_active", fmtDay(s.PaidUntil)))
	case s.PaidUntil > 0:
		lines = append(lines, tr(l, "j_st_expired", fmtDay(s.PaidUntil)))
	default:
		lines = append(lines, tr(l, "j_st_none", j.plansText(l), j.cfg.Slots))
	}
	lines = append(lines, tr(l, "j_st_accounts", len(s.Accounts), s.Slots))
	m := Msg{Text: strings.Join(lines, "\n")}
	if !s.Free {
		if s.Trial > 0 {
			m.Rows = append(m.Rows, []Button{{Text: tr(l, "b_trial", periodText(l, s.Trial)), Data: "/trial"}})
		}
		m.Rows = append(m.Rows, j.payRows(l, s.Active)...)
	}
	if j.cfg.JournalURL != "" {
		m.Rows = append(m.Rows, []Button{{Text: tr(l, "b_open_journal"), URL: j.cfg.JournalURL}})
	}
	m.Rows = append(m.Rows, []Button{{Text: tr(l, "b_menu"), Data: "/menu"}})
	return m
}

// BotPay — ответ на /pay: счёт с кнопкой оплаты. days == 0 при нескольких сроках — сначала выбор срока.
func (j *Journal) BotPay(ctx context.Context, chat int64, l string, days int) Msg {
	back := []Button{{Text: tr(l, "b_menu"), Data: "/menu"}}
	if days == 0 && len(j.cfg.Plans()) > 1 && j.pay != nil && !j.cfg.Free[chat] {
		return Msg{Text: tr(l, "j_pick", j.plansText(l), j.cfg.Slots), Rows: append(j.payRows(l, false), back)}
	}
	plan, _ := j.cfg.plan(days)
	url, err := j.Pay(ctx, chat, l, days)
	switch {
	case errors.Is(err, errJNoPay):
		return Msg{Text: tr(l, "j_st_free"), Rows: [][]Button{back}}
	case errors.Is(err, errJNotFound):
		return Msg{Text: tr(l, "j_pick", j.plansText(l), j.cfg.Slots), Rows: append(j.payRows(l, false), back)}
	case err != nil:
		return Msg{Text: tr(l, "j_pay_fail"), Rows: [][]Button{{{Text: tr(l, "b_retry"), Data: "/pay " + strconv.Itoa(days)}}, back}}
	}
	return Msg{Text: tr(l, "j_pay", plan.Price, periodText(l, plan.Days), j.cfg.Slots),
		Rows: [][]Button{{{Text: tr(l, "b_pay_open", plan.Price), URL: url}}, back}}
}

func (j *Journal) Stats() map[string]int {
	j.mu.Lock()
	defer j.mu.Unlock()
	accounts, busy := 0, 0
	for _, o := range j.owners {
		accounts += len(o.Accounts)
		for _, a := range o.Accounts {
			if a.busy {
				busy++
			}
		}
	}
	return map[string]int{"journal_owners": len(j.owners), "journal_accounts": accounts, "journal_busy": busy}
}
