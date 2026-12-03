package main

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

// Тексты бота на двух языках, как в терминале.
var texts = map[string]map[string]string{
	"ru": {
		"up":             "🔔 %s: цена поднялась до %s (сейчас %s)",
		"down":           "🔔 %s: цена опустилась до %s (сейчас %s)",
		"above":          "🔔 %s: цена выше %s (сейчас %s)",
		"below":          "🔔 %s: цена ниже %s (сейчас %s)",
		"hist":           "⏱ Пересечение было в %s UTC — сервер или связь с биржей были недоступны.",
		"linked":         "✅ Готово: оповещения из терминала будут приходить сюда, даже когда терминал закрыт.",
		"link_bad":       "Ссылка устарела. Откройте в терминале вкладку «Оповещения» → Telegram и нажмите «Подключить» ещё раз.",
		"full":           "Сервер уведомлений сейчас переполнен, подключить не получилось. Попробуйте позже.",
		"hello":          "Это бот tvx. Он подключается из терминала: вкладка «Оповещения» → Telegram → «Подключить».",
		"none":           "Активных оповещений нет.",
		"list":           "Активные оповещения (%d):",
		"stopped":        "Уведомления отключены. Подключить снова можно в терминале.",
		"not_linked":     "Уведомления не подключены.",
		"unlinked":       "Устройство отключено от уведомлений.",
		"test":           "✅ Проверка: уведомления работают.",
		"more":           "…и ещё %d",
		"push_title":     "Оповещение о цене",
		"linked_journal": "✅ Готово: журнал сделок подключён к этому чату. Сюда придут сообщения об оплате и о проблемах с ключами.",
		"j_off":          "Сбор сделок для журнала на этом сервере не включён.",
		"j_invoice":      "Журнал сделок tvx: сбор сделок на сервере, %s, до %d счетов",
		"j_pay":          "Сбор сделок для журнала: %s $ за %s, до %d счетов.\n\nОплата криптовалютой в Crypto Bot — нажмите кнопку ниже. Счёт действует час; подписка включится сама через несколько секунд после оплаты.",
		"j_pay_fail":     "Не получилось выставить счёт. Попробуйте чуть позже.",
		"j_paid":         "✅ Оплата получена. Сбор сделок для журнала оплачен до %s.",
		"j_soon":         "⏳ Подписка на сбор сделок для журнала заканчивается %s. Продлите её — срок прибавится к оставшемуся.",
		"j_expired":      "Подписка на сбор сделок закончилась — новые сделки больше не загружаются. Уже собранное хранится ещё %d дней.",
		"j_wipe_soon":    "Через три дня ключи и собранная история сделок будут удалены с сервера: подписка давно закончилась.",
		"j_wiped":        "Ключи и собранная история сделок удалены с сервера: подписка давно закончилась. Сделки, которые журнал уже забрал, остались на ваших устройствах.",
		"j_key_bad":      "⚠️ Биржа больше не принимает ключ счёта %s: он удалён, истёк или привязан к другому IP-адресу. Сделки этого счёта не обновляются — добавьте новый ключ в журнале.",
		"j_key_exp":      "⏳ Ключ счёта %s перестанет действовать %s. Создайте новый ключ и добавьте его в журнале (ключи с привязкой к IP-адресу бессрочные).",
		"j_st_free":      "Сбор сделок для журнала: доступ открыт, платить не нужно.",
		"j_st_active":    "Сбор сделок для журнала оплачен до %s.",
		"j_st_expired":   "Подписка на сбор сделок закончилась %s.",
		"j_st_none":      "Сбор сделок для журнала: %s, до %d счетов.",
		"j_st_accounts":  "Счетов подключено: %d из %d. Счета добавляются в журнале, на вкладке «Счета».",
		"menu":           "Это бот tvx.\n🔔 Присылает оповещения о цене, когда терминал закрыт.",
		"menu_journal":   "📒 Собирает сделки для журнала — круглосуточно, по подписке.",
		"menu_pick":      "Выберите действие:",
		"b_list":         "🔔 Мои оповещения",
		"b_journal":      "📒 Журнал сделок",
		"b_donate":       "❤️ Поддержать проект",
		"b_lang":         "🌐 English",
		"b_open":         "Открыть терминал",
		"b_open_journal": "Открыть журнал",
		"b_menu":         "⬅️ Меню",
		"b_stop":         "🔕 Отключить уведомления",
		"b_stop_yes":     "Да, отключить",
		"b_cancel":       "Отмена",
		"b_pay":          "💳 %s — %s $",
		"b_renew":        "💳 Продлить на %s — %s $",
		"b_pay_open":     "💳 Оплатить %s $ в Crypto Bot",
		"b_retry":        "Попробовать ещё раз",
		"b_binance_pay":  "Binance Pay — без комиссии",
		"b_star":         "⭐ Звёздочка на GitHub",
		"stop_ask":       "Отключить уведомления на всех устройствах? Оповещения останутся в терминале, но сюда приходить перестанут.",
		"lang_set":       "Язык сообщений: русский.",
		"donate_head":    "❤️ <b>Поддержать проект</b>\n\ntvx бесплатный и без рекламы. Если он помогает вам в торговле — поддержите его развитие: любая сумма — это новые функции и исправления.",
		"thanks_head":    "🙏 <b>Спасибо, что пользуетесь tvx!</b>\n\nОповещения работают для вас бесплатно и без рекламы. Если терминал помогает в торговле — поддержите его развитие: любая сумма — это новые функции и исправления.",
		"donate_body":    "USDT · TRC20 (Tron):\n<code>%s</code>\n\nUSDT · BEP20 (BNB Smart Chain) или ERC20 (Ethereum):\n<code>%s</code>\n\nНажмите на адрес, чтобы скопировать. Отправляйте только USDT и только в указанной сети — иначе перевод потеряется.",
		"cmd_menu":       "Меню",
		"cmd_list":       "Активные оповещения",
		"cmd_journal":    "Журнал сделок: подписка и счета",
		"cmd_pay":        "Оплатить или продлить подписку",
		"cmd_donate":     "Поддержать проект",
		"cmd_lang":       "Язык: русский / English",
		"cmd_stop":       "Отключить уведомления",
		"j_pick":         "Сбор сделок для журнала: %s, до %d счетов. Выберите срок:",
		"j_plan":         "%s $ за %s",
		"j_or":           " или ",
		"j_trial_offer":  "🎁 Попробуйте сбор сделок для журнала — %s бесплатно.\n\nСервер сам, круглосуточно, собирает ваши сделки с Binance и Bybit по ключу только для чтения: браузер держать открытым не нужно, а журнал с результатом, просадкой и комиссиями доступен с любого устройства. До %d счетов.\n\nПосле пробного срока — %s. Ничего не спишется само: не оплатите — сбор просто остановится.",
		"j_trial_on":     "🎁 Пробный срок включён до %s. Осталось добавить счёт: в журнале, на вкладке «Счета», — ключ только для чтения.",
		"j_trial_no":     "Пробный срок сейчас недоступен: он уже использован в последние полгода или подписка ещё действует.",
		"b_trial":        "🎁 Попробовать %s бесплатно",
	},
	"en": {
		"up":             "🔔 %s: price rose to %s (now %s)",
		"down":           "🔔 %s: price fell to %s (now %s)",
		"above":          "🔔 %s: price is above %s (now %s)",
		"below":          "🔔 %s: price is below %s (now %s)",
		"hist":           "⏱ The cross happened at %s UTC while the server or the exchange connection was down.",
		"linked":         "✅ Done: alerts from the terminal will arrive here even when the terminal is closed.",
		"link_bad":       "This link has expired. In the terminal open Alerts → Telegram and press Connect again.",
		"full":           "The notification server is full right now. Please try again later.",
		"hello":          "This is the tvx bot. Connect it from the terminal: Alerts tab → Telegram → Connect.",
		"none":           "No active alerts.",
		"list":           "Active alerts (%d):",
		"stopped":        "Notifications are off. You can connect again from the terminal.",
		"not_linked":     "Notifications are not connected.",
		"unlinked":       "This device is disconnected from notifications.",
		"test":           "✅ Test: notifications work.",
		"more":           "…and %d more",
		"push_title":     "Price alert",
		"linked_journal": "✅ Done: the trade journal is connected to this chat. Payment confirmations and key problems will be reported here.",
		"j_off":          "Trade collection for the journal is not enabled on this server.",
		"j_invoice":      "tvx trade journal: server-side trade collection, %s, up to %d accounts",
		"j_pay":          "Trade collection for the journal: $%s for %s, up to %d accounts.\n\nPay with crypto in Crypto Bot using the button below. The invoice is valid for an hour; the subscription turns on by itself a few seconds after payment.",
		"j_pay_fail":     "Could not create an invoice. Please try again a little later.",
		"j_paid":         "✅ Payment received. Trade collection for the journal is paid until %s.",
		"j_soon":         "⏳ Your trade collection subscription ends on %s. Renew it and the time is added to what is left.",
		"j_expired":      "Your trade collection subscription has ended, so new trades are no longer loaded. What is already collected is kept for %d more days.",
		"j_wipe_soon":    "In three days the keys and the collected trade history will be deleted from the server: the subscription ended long ago.",
		"j_wiped":        "The keys and the collected trade history were deleted from the server: the subscription ended long ago. Trades the journal already fetched stay on your devices.",
		"j_key_bad":      "⚠️ The exchange no longer accepts the key of account %s: it was deleted, expired, or is bound to another IP address. This account is not updating. Add a new key in the journal.",
		"j_key_exp":      "⏳ The key of account %s stops working on %s. Create a new key and add it in the journal (keys bound to an IP address do not expire).",
		"j_st_free":      "Trade collection for the journal: access is open, no payment needed.",
		"j_st_active":    "Trade collection for the journal is paid until %s.",
		"j_st_expired":   "Your trade collection subscription ended on %s.",
		"j_st_none":      "Trade collection for the journal: %s, up to %d accounts.",
		"j_st_accounts":  "Accounts connected: %d of %d. Accounts are added in the journal, on the Accounts tab.",
		"menu":           "This is the tvx bot.\n🔔 It sends price alerts while the terminal is closed.",
		"menu_journal":   "📒 It collects trades for the journal around the clock, by subscription.",
		"menu_pick":      "Choose an action:",
		"b_list":         "🔔 My alerts",
		"b_journal":      "📒 Trade journal",
		"b_donate":       "❤️ Support the project",
		"b_lang":         "🌐 Русский",
		"b_open":         "Open the terminal",
		"b_open_journal": "Open the journal",
		"b_menu":         "⬅️ Menu",
		"b_stop":         "🔕 Turn notifications off",
		"b_stop_yes":     "Yes, turn off",
		"b_cancel":       "Cancel",
		"b_pay":          "💳 %s — $%s",
		"b_renew":        "💳 Renew for %s — $%s",
		"b_pay_open":     "💳 Pay $%s in Crypto Bot",
		"b_retry":        "Try again",
		"b_binance_pay":  "Binance Pay, no fee",
		"b_star":         "⭐ Star on GitHub",
		"stop_ask":       "Turn notifications off on all devices? Your alerts stay in the terminal but will no longer arrive here.",
		"lang_set":       "Message language: English.",
		"donate_head":    "❤️ <b>Support the project</b>\n\ntvx is free and has no ads. If it helps your trading, support its development: any amount means new features and fixes.",
		"thanks_head":    "🙏 <b>Thank you for using tvx!</b>\n\nAlerts work for you free of charge and without ads. If the terminal helps your trading, support its development: any amount means new features and fixes.",
		"donate_body":    "USDT · TRC20 (Tron):\n<code>%s</code>\n\nUSDT · BEP20 (BNB Smart Chain) or ERC20 (Ethereum):\n<code>%s</code>\n\nTap an address to copy it. Send only USDT and only on the network shown, otherwise the transfer is lost.",
		"cmd_menu":       "Menu",
		"cmd_list":       "Active alerts",
		"cmd_journal":    "Trade journal: subscription and accounts",
		"cmd_pay":        "Pay for or renew the subscription",
		"cmd_donate":     "Support the project",
		"cmd_lang":       "Language: English / русский",
		"cmd_stop":       "Turn notifications off",
		"j_pick":         "Trade collection for the journal: %s, up to %d accounts. Choose a period:",
		"j_plan":         "$%s for %s",
		"j_or":           " or ",
		"j_trial_offer":  "🎁 Try trade collection for the journal: %s free.\n\nThe server collects your Binance and Bybit trades around the clock with a read-only key: no browser has to stay open, and the journal with your PnL, drawdown and fees works from any device. Up to %d accounts.\n\nAfter the trial: %s. Nothing is charged automatically: if you don't pay, collection simply stops.",
		"j_trial_on":     "🎁 The trial is on until %s. What is left is to add an account: in the journal, on the Accounts tab, with a read-only key.",
		"j_trial_no":     "The trial is not available right now: it was already used in the last six months or the subscription is still active.",
		"b_trial":        "🎁 Try %s free",
	},
}

func lang(l string) string {
	if strings.HasPrefix(strings.ToLower(l), "ru") {
		return "ru"
	}
	return "en"
}

func tr(l, key string, args ...any) string {
	s := texts[lang(l)][key]
	if len(args) == 0 {
		return s
	}
	return fmt.Sprintf(s, args...)
}

var venueNames = map[string]map[string]string{
	"ru": {"binance:spot": "Binance Спот", "binance:futures": "Binance Фьючерсы", "bybit:spot": "Bybit Спот", "bybit:futures": "Bybit Фьючерсы"},
	"en": {"binance:spot": "Binance Spot", "binance:futures": "Binance Futures", "bybit:spot": "Bybit Spot", "bybit:futures": "Bybit Futures"},
}

func title(l string, k SymKey) string {
	return k.Symbol + " · " + venueNames[lang(l)][k.Venue.String()]
}

// fmtNum — цена с разбивкой на разряды: 100 012.5, 0.00001234.
func fmtNum(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return "—"
	}
	var s string
	switch a := math.Abs(v); {
	case a >= 1000:
		s = strconv.FormatFloat(v, 'f', 2, 64)
	case a >= 1:
		s = strconv.FormatFloat(v, 'f', 4, 64)
	case a == 0:
		return "0"
	default:
		// 6 значащих цифр
		d := 5 - int(math.Floor(math.Log10(a)))
		s = strconv.FormatFloat(v, 'f', d, 64)
	}
	if strings.Contains(s, ".") {
		s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	}
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	intPart, frac, _ := strings.Cut(s, ".")
	var b strings.Builder
	for i, r := range intPart {
		if i > 0 && (len(intPart)-i)%3 == 0 {
			b.WriteRune(' ')
		}
		b.WriteRune(r)
	}
	out := b.String()
	if frac != "" {
		out += "." + frac
	}
	if neg {
		out = "-" + out
	}
	return out
}

// fmtPrice — уровень оповещения: как его задал пользователь, без округления.
func fmtPrice(v float64) string {
	s := strconv.FormatFloat(v, 'f', -1, 64)
	intPart, frac, _ := strings.Cut(s, ".")
	if len(intPart) > 3 {
		var b strings.Builder
		for i, r := range intPart {
			if i > 0 && (len(intPart)-i)%3 == 0 {
				b.WriteRune(' ')
			}
			b.WriteRune(r)
		}
		intPart = b.String()
	}
	if frac != "" {
		return intPart + "." + frac
	}
	return intPart
}

// condSign — знак условия в списке оповещений.
func condSign(a *Alert) string {
	switch a.Cond {
	case "up":
		return "↗"
	case "down":
		return "↘"
	case "above":
		return ">"
	case "below":
		return "<"
	}
	if a.Repeat {
		return "⇅"
	}
	if a.Dir == "down" {
		return "≤"
	}
	return "≥"
}

// alertText — сообщение о срабатывании (обычный текст, без разметки). dir — в какую сторону цена прошла уровень.
func alertText(l string, a *Alert, dir string, last float64, histAt int64) string {
	key := dir
	if a.Cond == "above" || a.Cond == "below" {
		key = a.Cond
	}
	s := tr(l, key, title(l, a.SymKey), fmtPrice(a.Price), fmtNum(last))
	if a.Name != "" {
		s += "\n" + a.Name
	}
	if a.Msg != "" {
		s += "\n" + a.Msg
	}
	if histAt > 0 {
		s += "\n" + tr(l, "hist", time.UnixMilli(histAt).UTC().Format("02.01 15:04"))
	}
	return s
}
