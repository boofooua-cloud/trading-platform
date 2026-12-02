package main

import (
	"context"
	"strconv"
	"sync"
)

// BotUI — разговор с пользователем в боте: меню с кнопками, команды, язык. Каждую команду можно
// и набрать, и нажать кнопкой; у кнопки команда лежит в callback_data.
//
// Язык сообщений: выбранный в боте (/lang) → язык терминала или журнала, откуда подключали бота →
// язык Telegram у пользователя.
type BotUI struct {
	cfg     Config
	engine  *Engine
	journal *Journal // nil — сбор сделок выключен
	bot     interface {
		Notifier
	}
	ctx context.Context

	mu    sync.Mutex
	langs map[int64]string // выбор языка чатов, которые ещё ничего не подключили
}

func NewBotUI(ctx context.Context, cfg Config, e *Engine, j *Journal, bot Notifier) *BotUI {
	return &BotUI{cfg: cfg, engine: e, journal: j, bot: bot, ctx: ctx, langs: map[int64]string{}}
}

// Кошельки для поддержки проекта — те же, что в окне «Поддержать проект» терминала (src/lib/donate.ts);
// тест следит, чтобы они совпадали.
const (
	donatePayURL = "https://app.binance.com/uni-qr/LxreT8Gt"
	donateTRC20  = "TDiQ3qYR3nKasjs7v2Yvf4F9gtKCaApWMb"
	donateEVM    = "0xdb91a73ce273e760cfed4b7ae39d73d7502419b6"
	repoURL      = "https://github.com/gurmanalexander/trading-platform"
)

func (ui *BotUI) lang(u Update) string {
	ui.mu.Lock()
	chosen := ui.langs[u.Chat]
	ui.mu.Unlock()
	if chosen != "" {
		return chosen
	}
	l := ""
	ui.engine.Do(func() {
		if len(ui.engine.byChat[u.Chat]) > 0 {
			l = ui.engine.chatLang(u.Chat, u.Lang)
		}
	})
	if l == "" && ui.journal != nil {
		l = ui.journal.Lang(u.Chat)
	}
	if l == "" {
		l = lang(u.Lang)
	}
	return l
}

func (ui *BotUI) menuRows(l string) [][]Button {
	rows := [][]Button{{{Text: tr(l, "b_list"), Data: "/list"}}}
	if ui.journal != nil {
		rows = append(rows, []Button{{Text: tr(l, "b_journal"), Data: "/journal"}})
	}
	other := "en"
	if l == "en" {
		other = "ru"
	}
	last := []Button{{Text: tr(l, "b_lang"), Data: "/lang " + other}}
	if ui.cfg.Donate {
		last = append([]Button{{Text: tr(l, "b_donate"), Data: "/donate"}}, last...)
	}
	rows = append(rows, last)
	if ui.cfg.SiteURL != "" {
		rows = append(rows, []Button{{Text: tr(l, "b_open"), URL: ui.cfg.SiteURL}})
	}
	return rows
}

func (ui *BotUI) back(l string) []Button { return []Button{{Text: tr(l, "b_menu"), Data: "/menu"}} }

// DonateMsg — как поддержать проект. thanks — ежемесячное «спасибо».
func (ui *BotUI) DonateMsg(l string, thanks bool) Msg {
	head := tr(l, "donate_head")
	if thanks {
		head = tr(l, "thanks_head")
	}
	m := Msg{HTML: true, Text: head + "\n\n" + tr(l, "donate_body", donateTRC20, donateEVM), Rows: [][]Button{
		{{Text: tr(l, "b_binance_pay"), URL: donatePayURL}},
		{{Text: tr(l, "b_star"), URL: repoURL}},
	}}
	if !thanks {
		m.Rows = append(m.Rows, ui.back(l))
	}
	return m
}

// Handle отвечает на сообщение или нажатие кнопки. Ответы с кнопками отправляет сам.
func (ui *BotUI) Handle(u Update) string {
	cmd, arg := Command(u.Text)
	l := ui.lang(u)
	e := ui.engine
	send := func(text string, rows ...[]Button) { ui.bot.SendRich(u.Chat, Msg{Text: text, Rows: rows}) }

	switch cmd {
	case "/start":
		if arg == "" {
			break
		}
		// код из ссылки подключения: отвечаем на языке терминала или журнала, откуда пришли
		var reply string
		e.Do(func() {
			reply = e.Start(u.Chat, arg, l)
			if len(e.byChat[u.Chat]) > 0 {
				l = e.chatLang(u.Chat, l)
			}
		})
		ui.mu.Lock()
		if chosen := ui.langs[u.Chat]; chosen != "" {
			// язык выбрали в боте ещё до подключения — он главнее
			delete(ui.langs, u.Chat)
			ui.mu.Unlock()
			ui.setLang(u.Chat, chosen)
		} else {
			ui.mu.Unlock()
		}
		send(reply, ui.menuRows(l)...)
		return ""

	case "/list":
		var text string
		linked := false
		e.Do(func() {
			text = e.List(u.Chat, l)
			linked = len(e.byChat[u.Chat]) > 0
		})
		if linked {
			send(text, []Button{{Text: tr(l, "b_stop"), Data: "/stopask"}}, ui.back(l))
		} else {
			send(text, ui.back(l))
		}
		return ""

	case "/stopask":
		send(tr(l, "stop_ask"), []Button{{Text: tr(l, "b_stop_yes"), Data: "/stop"}, {Text: tr(l, "b_cancel"), Data: "/menu"}})
		return ""

	case "/stop":
		var text string
		e.Do(func() { text = e.Stop(u.Chat, l) })
		send(text, ui.back(l))
		return ""

	case "/journal":
		if ui.journal == nil {
			send(tr(l, "j_off"), ui.back(l))
			return ""
		}
		ui.bot.SendRich(u.Chat, ui.journal.BotStatus(u.Chat, l))
		return ""

	case "/pay":
		if ui.journal == nil {
			send(tr(l, "j_off"), ui.back(l))
			return ""
		}
		// счёт выставляется запросом к Crypto Pay — не задерживаем из-за него остальные сообщения
		days, _ := strconv.Atoi(arg)
		go func() { ui.bot.SendRich(u.Chat, ui.journal.BotPay(ui.ctx, u.Chat, l, days)) }()
		return ""

	case "/trial":
		if ui.journal == nil {
			send(tr(l, "j_off"), ui.back(l))
			return ""
		}
		ui.bot.SendRich(u.Chat, ui.journal.BotTrial(u.Chat, l))
		return ""

	case "/donate":
		if ui.cfg.Donate {
			ui.bot.SendRich(u.Chat, ui.DonateMsg(l, false))
			return ""
		}

	case "/lang":
		switch {
		case arg == "ru" || arg == "en":
			l = arg
		case l == "ru": // без уточнения — переключаем на другой
			l = "en"
		default:
			l = "ru"
		}
		ui.setLang(u.Chat, l)
		send(tr(l, "lang_set"), ui.menuRows(l)...)
		return ""
	}

	// /start без кода, /menu, /help и любой другой текст — главное меню
	linked := false
	e.Do(func() { linked = len(e.byChat[u.Chat]) > 0 })
	text := tr(l, "menu")
	if !linked && (ui.journal == nil || ui.journal.Lang(u.Chat) == "") {
		text = tr(l, "hello")
	}
	if ui.journal != nil {
		text += "\n" + tr(l, "menu_journal")
	}
	send(text+"\n\n"+tr(l, "menu_pick"), ui.menuRows(l)...)
	return ""
}

// setLang запоминает язык чата: в подключённых устройствах и у подписки журнала (переживает перезапуск);
// чату, который ещё ничего не подключил, — до перезапуска сервера.
func (ui *BotUI) setLang(chat int64, l string) {
	kept := false
	ui.engine.Do(func() { kept = ui.engine.SetLang(chat, l) })
	if ui.journal != nil && ui.journal.SetLang(chat, l) {
		kept = true
	}
	ui.mu.Lock()
	defer ui.mu.Unlock()
	if kept {
		delete(ui.langs, chat)
	} else if len(ui.langs) < 50_000 {
		ui.langs[chat] = l
	}
}
