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
		"up":         "🔔 %s: цена поднялась до %s (сейчас %s)",
		"down":       "🔔 %s: цена опустилась до %s (сейчас %s)",
		"hist":       "⏱ Пересечение было в %s UTC — сервер или связь с биржей были недоступны.",
		"linked":     "✅ Готово: оповещения из терминала будут приходить сюда, даже когда терминал закрыт.\n\nКоманды: /list — активные оповещения, /stop — отключить.",
		"link_bad":   "Ссылка устарела. Откройте в терминале вкладку «Оповещения» → Telegram и нажмите «Подключить» ещё раз.",
		"full":       "Сервер уведомлений сейчас переполнен, подключить не получилось. Попробуйте позже.",
		"hello":      "Это бот уведомлений о цене. Подключается из терминала: вкладка «Оповещения» → Telegram → «Подключить».",
		"help":       "/list — активные оповещения\n/stop — отключить уведомления на всех устройствах",
		"none":       "Активных оповещений нет.",
		"list":       "Активные оповещения (%d):",
		"stopped":    "Уведомления отключены. Подключить снова можно в терминале.",
		"not_linked": "Уведомления не подключены.",
		"unlinked":   "Устройство отключено от уведомлений.",
		"test":       "✅ Проверка: уведомления работают.",
		"more":       "…и ещё %d",
		"push_title": "Оповещение о цене",
	},
	"en": {
		"up":         "🔔 %s: price rose to %s (now %s)",
		"down":       "🔔 %s: price fell to %s (now %s)",
		"hist":       "⏱ The cross happened at %s UTC while the server or the exchange connection was down.",
		"linked":     "✅ Done: alerts from the terminal will arrive here even when the terminal is closed.\n\nCommands: /list shows active alerts, /stop turns notifications off.",
		"link_bad":   "This link has expired. In the terminal open Alerts → Telegram and press Connect again.",
		"full":       "The notification server is full right now. Please try again later.",
		"hello":      "This is a price alert bot. Connect it from the terminal: Alerts tab → Telegram → Connect.",
		"help":       "/list shows active alerts\n/stop turns notifications off on all devices",
		"none":       "No active alerts.",
		"list":       "Active alerts (%d):",
		"stopped":    "Notifications are off. You can connect again from the terminal.",
		"not_linked": "Notifications are not connected.",
		"unlinked":   "This device is disconnected from notifications.",
		"test":       "✅ Test: notifications work.",
		"more":       "…and %d more",
		"push_title": "Price alert",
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

func alertText(l string, a *Alert, last float64, histAt int64) string {
	s := tr(l, a.Dir, title(l, a.SymKey), fmtPrice(a.Price), fmtNum(last))
	if histAt > 0 {
		s += "\n" + tr(l, "hist", time.UnixMilli(histAt).UTC().Format("02.01 15:04"))
	}
	return s
}
