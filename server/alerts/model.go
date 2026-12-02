package main

import (
	"regexp"
	"strconv"
)

// Venue — биржа и рынок: binance/bybit и spot/futures, как в терминале.
type Venue struct {
	Exchange string `json:"exchange"`
	Market   string `json:"market"`
}

func (v Venue) String() string { return v.Exchange + ":" + v.Market }

// Venues — все поддерживаемые рынки.
var Venues = []Venue{
	{"binance", "spot"},
	{"binance", "futures"},
	{"bybit", "spot"},
	{"bybit", "futures"},
}

func validVenue(v Venue) bool {
	for _, x := range Venues {
		if x == v {
			return true
		}
	}
	return false
}

// SymKey — инструмент на конкретном рынке.
type SymKey struct {
	Venue
	Symbol string
}

func (k SymKey) String() string { return k.Venue.String() + ":" + k.Symbol }

var symbolRe = regexp.MustCompile(`^[A-Z0-9][A-Z0-9_.-]{1,39}$`)

// Alert — оповещение, за которым следит сервер. Поля совпадают с оповещением терминала.
type Alert struct {
	ID string `json:"id"`
	SymKey
	Price float64 `json:"price"`
	// up — сработает, когда цена поднимется до уровня; down — когда опустится
	Dir string `json:"dir"`
	// Armed — когда оповещение (снова) включено в терминале, мс. Вместе с ценой и направлением
	// это «версия»: включили снова или передвинули — это уже новое оповещение.
	Armed int64 `json:"armed"`
	// Since — с какого момента сервер следит за ним, мс
	Since int64 `json:"since"`
}

func (a *Alert) sameVersion(price float64, dir string, armed int64) bool {
	return a.Price == price && a.Dir == dir && a.Armed == armed
}

// Fired — сработавшее оповещение. Хранится несколько дней, чтобы терминал узнал о срабатывании,
// даже если был закрыт, и чтобы одно и то же оповещение не прислать дважды.
type Fired struct {
	ID    string  `json:"id"`
	Price float64 `json:"price"`
	Dir   string  `json:"dir"`
	Armed int64   `json:"armed"`
	At    int64   `json:"at"`
	Last  float64 `json:"last"`
	// server — сработало здесь; client — терминал сработал сам и прислал об этом
	By string `json:"by"`
}

func (f Fired) sameVersion(price float64, dir string, armed int64) bool {
	return f.Price == price && f.Dir == dir && f.Armed == armed
}

// User — одно подключённое устройство (у каждого свой ключ). Устройств у одного чата может быть несколько.
type User struct {
	Key  string `json:"key"`  // sha256 ключа доступа, сам ключ не хранится
	Chat int64  `json:"chat"` // 0 — Telegram не подключён
	// Push — пуш-подписка браузера этого устройства
	Push    *PushSub `json:"push,omitempty"`
	Lang    string   `json:"lang"`
	Created int64    `json:"created"`
	Seen    int64    `json:"seen"`
	// Thanked — когда чату последний раз писали «спасибо» с предложением поддержать проект
	Thanked int64 `json:"thanked,omitempty"`
	// Offered — когда чату последний раз предлагали пробный срок сбора сделок
	Offered int64             `json:"offered,omitempty"`
	Alerts  map[string]*Alert `json:"alerts"`
	Fired   map[string]Fired  `json:"fired"`
}

// Tick — состояние минутной свечи: из websocket (текущая) или из REST (догоняем пропущенное).
type Tick struct {
	Key   SymKey
	Start int64 // начало свечи, мс
	High  float64
	Low   float64
	Close float64
	// Hist — свеча из истории: сервер или связь были недоступны, и пересечение было в прошлом
	Hist bool
}

const minute = int64(60_000)

func parseF(s string) float64 {
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0
	}
	return v
}
