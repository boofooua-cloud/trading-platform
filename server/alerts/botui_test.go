package main

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

type uiRig struct {
	*rig
	ui  *BotUI
	bot *jBot
}

func newUIRig(t *testing.T, j *Journal) *uiRig {
	r := newRig(t)
	bot := &jBot{}
	r.e.notify = bot
	r.e.cfg.Donate, r.e.cfg.SiteURL = true, "https://app.example/tvx/"
	ui := NewBotUI(context.Background(), r.e.cfg, r.e, j, bot)
	r.e.Thanks = func(l string) Msg { return ui.DonateMsg(l, true) }
	runEngine(t, r.e)
	return &uiRig{rig: r, ui: ui, bot: bot}
}

func (r *uiRig) say(chat int64, text, tgLang string) Msg {
	r.t().Helper()
	before := len(r.bot.all())
	if reply := r.ui.Handle(Update{Chat: chat, Text: text, Lang: tgLang}); reply != "" {
		r.bot.Send(chat, reply)
	}
	for i := 0; i < 400; i++ { // /pay отвечает из своей горутины
		r.bot.mu.Lock()
		n, rich := len(r.bot.out), append([]Msg{}, r.bot.rich...)
		r.bot.mu.Unlock()
		if n > before && len(rich) > 0 {
			return rich[len(rich)-1]
		}
		time.Sleep(5 * time.Millisecond)
	}
	r.t().Fatalf("бот не ответил на %q", text)
	return Msg{}
}

// runEngine запускает движок и останавливает его до удаления временной папки теста: иначе последняя
// запись движка на диск гонится с её удалением.
func runEngine(t *testing.T, e *Engine) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { e.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
}

var uiT *testing.T

func (r *uiRig) t() *testing.T { return uiT }

func buttons(m Msg) string {
	var out []string
	for _, row := range m.Rows {
		for _, b := range row {
			out = append(out, b.Text+"→"+b.Data+b.URL)
		}
	}
	return strings.Join(out, " | ")
}

func (r *uiRig) link(chat int64, l string, journal bool) {
	var code string
	r.e.Do(func() { _, code, _ = r.e.NewLink(l, "", journal) })
	r.say(chat, "/start "+code, "en")
}

func TestBotMenuAndLanguage(t *testing.T) {
	uiT = t
	jr := newJRig(t, true)
	r := newUIRig(t, jr.j)

	// незнакомый чат: язык — как в Telegram
	m := r.say(1, "привет", "ru")
	if !strings.Contains(m.Text, "подключается из терминала") || !strings.Contains(buttons(m), "🔔 Мои оповещения→/list") {
		t.Fatalf("меню: %s | %s", m.Text, buttons(m))
	}
	if m = r.say(2, "/start", "de"); !strings.Contains(m.Text, "Connect it from the terminal") || !strings.Contains(buttons(m), "🌐 Русский→/lang ru") {
		t.Fatalf("меню по-английски: %s | %s", m.Text, buttons(m))
	}
	// кнопки: журнал, поддержка, язык, адрес терминала
	for _, want := range []string{"📒 Trade journal→/journal", "❤️ Support the project→/donate", "Open the terminal→https://app.example/tvx/"} {
		if !strings.Contains(buttons(m), want) {
			t.Fatalf("нет кнопки %q: %s", want, buttons(m))
		}
	}
	// язык выбран в боте до подключения — он главнее языка Telegram
	if m = r.say(2, "/lang ru", "de"); !strings.Contains(m.Text, "русский") || !strings.Contains(buttons(m), "🌐 English→/lang en") {
		t.Fatalf("смена языка: %s | %s", m.Text, buttons(m))
	}
	if m = r.say(2, "/menu", "de"); !strings.Contains(m.Text, "Это бот tvx") {
		t.Fatalf("после смены языка: %s", m.Text)
	}

	// подключение из терминала на английском: бот отвечает на языке терминала, а не Telegram
	r.link(3, "en", false)
	if m = r.bot.rich[len(r.bot.rich)-1]; !strings.Contains(m.Text, "Done: alerts") || len(m.Rows) == 0 {
		t.Fatalf("ответ на подключение: %s", m.Text)
	}
	if m = r.say(3, "/list", "ru"); !strings.Contains(m.Text, "No active alerts") || !strings.Contains(buttons(m), "🔕 Turn notifications off→/stopask") {
		t.Fatalf("/list: %s | %s", m.Text, buttons(m))
	}
	// выбор языка в боте сохраняется в устройстве — переживает перезапуск
	r.say(3, "/lang", "ru")
	var l string
	r.e.Do(func() { l = r.e.chatLang(3, "en") })
	if l != "ru" {
		t.Fatalf("язык устройства: %s", l)
	}
	// отключение — только после подтверждения
	if m = r.say(3, "/stopask", ""); !strings.Contains(buttons(m), "Да, отключить→/stop") || !strings.Contains(buttons(m), "Отмена→/menu") {
		t.Fatalf("подтверждение: %s", buttons(m))
	}
	var linked bool
	r.e.Do(func() { linked = len(r.e.byChat[3]) > 0 })
	if !linked {
		t.Fatal("отключилось без подтверждения")
	}
	if m = r.say(3, "/stop", ""); !strings.Contains(m.Text, "отключены") {
		t.Fatalf("/stop: %s", m.Text)
	}
}

func TestBotJournalButtons(t *testing.T) {
	uiT = t
	jr := newJRig(t, true)
	jr.cfg.JournalURL = "https://app.example/tvx/journal/#accounts"
	jr.cfg.More = []Plan{{Days: 180, Price: "20"}}
	jr.start(map[int64]*Owner{})
	r := newUIRig(t, jr.j)
	jr.j.notify = r.bot
	r.link(7, "ru", true)

	m := r.say(7, "/journal", "")
	if !strings.Contains(m.Text, "5 $ за 30 дней") || !strings.Contains(m.Text, "или 20 $ за 6 месяцев") || !strings.Contains(buttons(m), "💳 30 дней — 5 $→/pay 30") || !strings.Contains(buttons(m), "💳 6 месяцев — 20 $→/pay 180") || !strings.Contains(buttons(m), "Открыть журнал→https://app.example/tvx/journal/#accounts") {
		t.Fatalf("/journal: %s | %s", m.Text, buttons(m))
	}
	// /pay без срока — сначала выбор
	if m = r.say(7, "/pay", ""); !strings.Contains(m.Text, "Выберите срок") || !strings.Contains(buttons(m), "→/pay 180") || len(jr.pay.created) != 0 {
		t.Fatalf("выбор срока: %s | %s", m.Text, buttons(m))
	}
	// счёт — кнопкой со ссылкой, а не текстом
	m = r.say(7, "/pay 30", "")
	if !strings.Contains(buttons(m), "💳 Оплатить 5 $ в Crypto Bot→https://t.me/CryptoBot?start=IV1") || strings.Contains(m.Text, "https://") {
		t.Fatalf("/pay: %s | %s", m.Text, buttons(m))
	}
	jr.pay.set(1, "paid")
	jr.j.checkInvoices(t.Context())
	if m = r.say(7, "/journal", ""); !strings.Contains(m.Text, "оплачен до") || !strings.Contains(buttons(m), "💳 Продлить на 6 месяцев — 20 $→/pay 180") {
		t.Fatalf("после оплаты: %s | %s", m.Text, buttons(m))
	}
	// полгода: отдельный счёт на 20 долларов, срок прибавляется к оставшемуся
	if m = r.say(7, "/pay 180", ""); !strings.Contains(m.Text, "20 $ за 6 месяцев") || !strings.Contains(buttons(m), "💳 Оплатить 20 $ в Crypto Bot→https://t.me/CryptoBot?start=IV2") {
		t.Fatalf("/pay 180: %s | %s", m.Text, buttons(m))
	}
	if req := jr.pay.created[1]; req["amount"] != "20" || !strings.Contains(req["description"].(string), "6 месяцев") {
		t.Fatalf("счёт на полгода: %v", req)
	}
	jr.pay.set(2, "paid")
	jr.j.checkInvoices(t.Context())
	if got, want := jr.j.Status(7).PaidUntil, jr.now.Add(210*24*time.Hour).UnixMilli(); got != want {
		t.Fatalf("после оплаты полугода: %d, ждали %d", got, want)
	}
	if m = r.say(7, "/pay 77", ""); !strings.Contains(m.Text, "Выберите срок") {
		t.Fatalf("неизвестный срок: %s", m.Text)
	}
	// напоминание за три дня до конца — с кнопками продления
	if _, err := jr.j.AddAccount(t.Context(), 7, "ru", "bybit", kindLive, "", bbCreds, 30); err != nil {
		t.Fatal(err)
	}
	jr.now = jr.now.Add(208 * 24 * time.Hour)
	jr.j.housekeeping()
	// (в тот же обход приходит и предупреждение об истекающем ключе — ищем именно напоминание о подписке)
	r.bot.mu.Lock()
	for _, x := range r.bot.rich {
		if strings.Contains(x.Text, "заканчивается") {
			m = x
		}
	}
	r.bot.mu.Unlock()
	if !strings.Contains(m.Text, "заканчивается") || !strings.Contains(buttons(m), "→/pay 30") || !strings.Contains(buttons(m), "→/pay 180") {
		t.Fatalf("напоминание: %s | %s", m.Text, buttons(m))
	}
	// язык, выбранный в боте, меняет и сообщения о подписке
	r.say(7, "/lang en", "")
	if got := jr.j.Lang(7); got != "en" {
		t.Fatalf("язык подписки: %s", got)
	}
	if m = r.say(7, "/journal", ""); !strings.Contains(m.Text, "paid until") {
		t.Fatalf("/journal по-английски: %s", m.Text)
	}
}

func TestBotThanks(t *testing.T) {
	uiT = t
	jr := newJRig(t, true)
	r := newUIRig(t, jr.j)
	r.e.Paying = jr.j.Paying
	at := func(y int, m time.Month, d, h int) {
		r.e.Do(func() { r.now = time.Date(y, m, d, h, 0, 0, 0, time.UTC) })
	}
	at(2027, 1, 20, 12)
	for chat := int64(100); chat < 140; chat++ {
		r.link(chat, "ru", false) // бесплатные пользователи уведомлений
	}
	r.link(11, "en", false) // платит за журнал
	r.link(12, "ru", false) // давно не заходил
	jr.now = time.Date(2027, 1, 20, 12, 0, 0, 0, time.UTC)
	jr.j.mu.Lock()
	jr.j.owners[11] = &Owner{Chat: 11, PaidUntil: time.Date(2029, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli(), PaidIDs: []int64{1}}
	jr.j.mu.Unlock()

	// сколько «спасибо» ушло
	count := func() int {
		n := 0
		r.bot.mu.Lock()
		defer r.bot.mu.Unlock()
		for _, m := range r.bot.rich {
			if strings.Contains(m.Text, "Спасибо, что пользуетесь") || strings.Contains(m.Text, "Thank you for using") {
				n++
			}
		}
		return n
	}
	// час за часом: все, кроме чата 12, «заходят»
	run := func(y int, m time.Month, from, to int) {
		for d := from; d <= to; d++ {
			for h := 0; h < 24; h++ {
				at(y, m, d, h)
				r.e.Do(func() {
					for chat, devices := range r.e.byChat {
						for _, u := range devices {
							if chat != 12 {
								u.Seen = r.e.ms()
							}
						}
					}
					r.e.cleanup()
				})
			}
		}
	}
	// подключились 20 января: в феврале месяца ещё не прошло
	run(2027, 2, 9, 16)
	if count() != 0 {
		t.Fatalf("спасибо раньше чем через месяц после подключения: %d", count())
	}
	// март: до 10-го — никому
	run(2027, 3, 1, 9)
	if count() != 0 {
		t.Fatal("спасибо до 10-го числа")
	}
	// с 10-го по 15-е — каждому по одному разу, в разные дни
	perDay := map[int]int{}
	for d := 10; d <= 15; d++ {
		before := count()
		run(2027, 3, d, d)
		perDay[d] = count() - before
	}
	if count() != 40 {
		t.Fatalf("за март: %d (платящему и пропавшему не пишем)", count())
	}
	days := 0
	for _, n := range perDay {
		if n > 0 {
			days++
		}
		if n > 20 {
			t.Fatalf("почти все в один день: %v", perDay)
		}
	}
	if days < 4 {
		t.Fatalf("дни не разбросаны: %v", perDay)
	}
	r.bot.mu.Lock()
	m := r.bot.rich[len(r.bot.rich)-1]
	r.bot.mu.Unlock()
	for _, want := range []string{donateTRC20, donateEVM, "<code>"} {
		if !strings.Contains(m.Text, want) {
			t.Fatalf("в сообщении нет %q", want)
		}
	}
	if !m.HTML || !strings.Contains(buttons(m), donatePayURL) || strings.Contains(buttons(m), "/menu") {
		t.Fatalf("кнопки: %s", buttons(m))
	}
	// до конца месяца — больше ни одного
	run(2027, 3, 16, 31)
	if count() != 40 {
		t.Fatal("второе спасибо в том же месяце")
	}
	// в апреле — снова по одному
	run(2027, 4, 1, 30)
	if count() != 80 {
		t.Fatalf("за апрель: %d", count()-40)
	}
	// момент для чата и месяца постоянен и лежит в окне 10–15 числа, днём
	for chat := int64(1); chat < 500; chat++ {
		a := thankAt(chat, time.Date(2027, 5, 1, 0, 0, 0, 0, time.UTC))
		if a.Day() < 10 || a.Day() > 15 || a.Hour() < 8 || a.Hour() > 17 || !a.Equal(thankAt(chat, time.Date(2027, 5, 28, 0, 0, 0, 0, time.UTC))) {
			t.Fatalf("момент для чата %d: %v", chat, a)
		}
	}
	// поддержать можно и самому, из меню
	if m = r.say(100, "/donate", ""); !strings.Contains(m.Text, "Поддержать проект") || !strings.Contains(buttons(m), "/menu") {
		t.Fatalf("/donate: %s", buttons(m))
	}
}

// Кошельки в боте — те же, что в окне «Поддержать проект» терминала.
func TestDonateAddressesMatchTerminal(t *testing.T) {
	src, err := os.ReadFile("../../src/lib/donate.ts")
	if err != nil {
		t.Skip("исходников терминала рядом нет")
	}
	for _, addr := range []string{donatePayURL, donateTRC20, donateEVM} {
		if !strings.Contains(string(src), addr) {
			t.Errorf("адреса %s нет в src/lib/donate.ts", addr)
		}
	}
}

// У каждого текста бота есть оба языка и одинаковые подстановки.
func TestTextsBilingual(t *testing.T) {
	verbs := func(s string) string {
		var out []string
		for i := 0; i+1 < len(s); i++ {
			if s[i] == '%' {
				out = append(out, s[i:i+2])
			}
		}
		return strings.Join(out, "")
	}
	for k, ru := range texts["ru"] {
		en, ok := texts["en"][k]
		if !ok || en == "" {
			t.Errorf("нет английского текста %q", k)
		} else if verbs(ru) != verbs(en) {
			t.Errorf("%q: подстановки расходятся", k)
		}
		if strings.ContainsAny(en, "абвгдежзиклмнопстуфхцчшщыэюя") && k != "b_lang" && k != "cmd_lang" {
			t.Errorf("%q: кириллица в английском тексте", k)
		}
	}
	for k := range texts["en"] {
		if _, ok := texts["ru"][k]; !ok {
			t.Errorf("нет русского текста %q", k)
		}
	}
	// кнопки укладываются в ограничение Telegram на callback_data
	m := (&BotUI{cfg: Config{Donate: true}}).DonateMsg("ru", true)
	raw, _ := json.Marshal(m.params(1))
	if !strings.Contains(string(raw), `"parse_mode":"HTML"`) || !strings.Contains(string(raw), `"url":"`+donatePayURL+`"`) {
		t.Fatalf("параметры сообщения: %s", raw)
	}
}

// Пробный срок предлагается в Telegram тем, кто не подписан: раз в полгода, днём, и включается кнопкой.
func TestBotTrialOffer(t *testing.T) {
	uiT = t
	jr := newJRig(t, true)
	jr.cfg.Trial, jr.cfg.TrialEvery = 15*24*time.Hour, 180*24*time.Hour
	jr.cfg.More = []Plan{{Days: 180, Price: "20"}}
	jr.start(map[int64]*Owner{})
	r := newUIRig(t, jr.j)
	jr.j.notify = r.bot
	r.e.Thanks = nil
	r.e.Offer = jr.j.TrialOffer
	at := func(tm time.Time) {
		r.e.Do(func() { r.now = tm })
		jr.now = tm
	}
	start := time.Date(2027, 3, 1, 12, 0, 0, 0, time.UTC)
	at(start)
	r.link(20, "ru", false) // не подписан
	r.link(21, "en", false) // подписка оплачена
	jr.j.mu.Lock()
	jr.j.owners[21] = &Owner{Chat: 21, Lang: "en", PaidUntil: start.Add(400 * 24 * time.Hour).UnixMilli(), PaidIDs: []int64{1}}
	jr.j.mu.Unlock()

	offers := func() (n int, last Msg) {
		r.bot.mu.Lock()
		defer r.bot.mu.Unlock()
		for _, m := range r.bot.rich {
			if strings.Contains(m.Text, "15 дней бесплатно") || strings.Contains(m.Text, "15 days free") {
				n++
				last = m
			}
		}
		return
	}
	tick := func(tm time.Time) {
		at(tm)
		r.e.Do(func() {
			// терминал у всех «заходит»: устройство, не заходившее полгода, сервер забывает
			for _, u := range r.e.users {
				u.Seen = r.e.ms()
			}
			r.e.cleanup()
		})
	}
	tick(start.Add(2 * time.Hour))
	if n, _ := offers(); n != 0 {
		t.Fatal("предложение в первые сутки после подключения")
	}
	tick(start.Add(36 * time.Hour)) // полночь UTC
	if n, _ := offers(); n != 0 {
		t.Fatal("предложение ночью")
	}
	tick(start.Add(46 * time.Hour))
	n, m := offers()
	if n != 1 || !strings.Contains(m.Text, "20 $ за 6 месяцев") || !strings.Contains(buttons(m), "🎁 Попробовать 15 дней бесплатно→/trial") {
		t.Fatalf("предложение: %d %s | %s", n, m.Text, buttons(m))
	}
	tick(start.Add(70 * time.Hour))
	if n, _ := offers(); n != 1 {
		t.Fatal("предложение повторилось")
	}
	// кнопка включает пробный срок
	m = r.say(20, "/trial", "")
	if !strings.Contains(m.Text, "Пробный срок включён до") || !jr.j.Status(20).Active {
		t.Fatalf("/trial: %s", m.Text)
	}
	if m = r.say(20, "/trial", ""); !strings.Contains(m.Text, "сейчас недоступен") || !strings.Contains(buttons(m), "→/pay 30") {
		t.Fatalf("повторный /trial: %s | %s", m.Text, buttons(m))
	}
	// в /journal кнопка пробного срока есть только у тех, кому он доступен
	r.link(22, "ru", false)
	if m = r.say(22, "/journal", ""); !strings.Contains(buttons(m), "→/trial") {
		t.Fatalf("/journal без кнопки пробного срока: %s", buttons(m))
	}
	if m = r.say(20, "/journal", ""); strings.Contains(buttons(m), "→/trial") {
		t.Fatalf("/journal с кнопкой пробного срока на пробном сроке: %s", buttons(m))
	}
	// через полгода, когда подписки нет, — предлагаем снова; подписанному не предлагаем никогда
	for d := 3; d <= 200; d += 3 {
		tick(start.Add(time.Duration(d)*24*time.Hour + 2*time.Hour))
	}
	r.bot.mu.Lock()
	perChat := 0
	for _, x := range r.bot.rich {
		if strings.Contains(x.Text, "15 days free") {
			perChat++
		}
	}
	r.bot.mu.Unlock()
	if perChat != 0 {
		t.Fatal("пробный срок предложен подписанному")
	}
	if n, _ := offers(); n != 4 { // чат 20: два раза (сразу и через полгода), чат 22: два раза
		t.Fatalf("предложений за 200 дней: %d", n)
	}
}
