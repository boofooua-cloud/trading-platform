package main

import (
	"strings"
	"testing"
	"time"
)

type sent struct {
	chat int64
	text string
}

type fakeBot struct{ out []sent }

func (b *fakeBot) Send(chat int64, text string) { b.out = append(b.out, sent{chat, text}) }
func (b *fakeBot) SendRich(chat int64, m Msg)   { b.Send(chat, m.Text) }

type fakeSubs struct{ want map[Venue]map[string]bool }

func (s *fakeSubs) Want(v Venue, syms map[string]bool) { s.want[v] = syms }

type fakeValid struct{ unknown map[string]bool }

func (v fakeValid) Known(k SymKey) bool { return !v.unknown[k.Symbol] }

type rig struct {
	e    *Engine
	bot  *fakeBot
	subs *fakeSubs
	now  time.Time
}

func newRig(t *testing.T) *rig {
	t.Helper()
	store, err := NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{bot: &fakeBot{}, subs: &fakeSubs{want: map[Venue]map[string]bool{}}, now: time.UnixMilli(1_800_000_000_000)}
	cfg := Config{MaxAlerts: 3, MaxUsers: 100}
	r.e = NewEngine(cfg, store, nil, r.bot, r.subs, fakeValid{map[string]bool{"NOPEUSDT": true}})
	r.e.now = func() time.Time { return r.now }
	return r
}

// link подключает устройство к чату и возвращает ключ (хеш).
func (r *rig) link(t *testing.T, chat int64) string {
	t.Helper()
	token, code, err := r.e.NewLink("ru", "", false)
	if err != nil {
		t.Fatal(err)
	}
	key := HashToken(token)
	if s := r.e.Me(key); s == nil || s.Device || s.Telegram {
		t.Fatalf("до Start ключ должен ждать подключения: %+v", s)
	}
	if reply := r.e.Start(chat, code, "ru"); !strings.Contains(reply, "Готово") {
		t.Fatalf("ответ на Start: %q", reply)
	}
	if s := r.e.Me(key); s == nil || !s.Device || !s.Telegram {
		t.Fatalf("после Start устройство подключено: %+v", s)
	}
	return key
}

var btc = InAlert{ID: "a1", Exchange: "binance", Market: "futures", Symbol: "BTCUSDT", Price: 100000, Dir: "up", Armed: 1}
var btcKey = SymKey{Venue{"binance", "futures"}, "BTCUSDT"}

func TestHits(t *testing.T) {
	a := &Alert{Price: 100, Dir: "up", Since: 10*minute + 30_000}
	cases := []struct {
		name string
		t    Tick
		want bool
	}{
		{"свеча закончилась до начала слежения", Tick{Start: 9 * minute, High: 200, Low: 50, Close: 60}, false},
		{"свеча начала слежения: high не в счёт", Tick{Start: 10 * minute, High: 200, Low: 50, Close: 99}, false},
		{"свеча начала слежения: последняя цена дошла", Tick{Start: 10 * minute, High: 200, Low: 50, Close: 100}, true},
		{"следующая свеча: прокол по high", Tick{Start: 11 * minute, High: 100.5, Low: 90, Close: 95}, true},
		{"следующая свеча: не дошла", Tick{Start: 11 * minute, High: 99.9, Low: 90, Close: 95}, false},
	}
	for _, c := range cases {
		if got := hits(a, c.t); got != c.want {
			t.Errorf("%s: %v, ожидалось %v", c.name, got, c.want)
		}
	}
	down := &Alert{Price: 100, Dir: "down", Since: 0}
	if !hits(down, Tick{Start: minute, High: 120, Low: 99, Close: 110}) {
		t.Error("вниз: прокол по low")
	}
}

func TestLinkErrors(t *testing.T) {
	r := newRig(t)
	if reply := r.e.Start(5, "чужой-код", "en"); !strings.Contains(reply, "expired") {
		t.Errorf("неизвестный код: %q", reply)
	}
	if reply := r.e.Start(5, "", "en"); !strings.Contains(reply, "Connect it from the terminal") {
		t.Errorf("Start без кода: %q", reply)
	}
	_, code, _ := r.e.NewLink("en", "", false)
	r.now = r.now.Add(31 * time.Minute)
	if reply := r.e.Start(5, code, "en"); !strings.Contains(reply, "expired") {
		t.Errorf("устаревший код: %q", reply)
	}
	if r.e.Me(HashToken("неизвестный ключ")) != nil {
		t.Error("неизвестный ключ не должен проходить")
	}
}

func TestSyncFireAndReport(t *testing.T) {
	r := newRig(t)
	key := r.link(t, 7)
	res, code := r.e.Sync(key, []InAlert{btc})
	if code != "" || res.Watching != 1 || len(res.Rejected) != 0 {
		t.Fatalf("синхронизация: %+v", res)
	}
	r.e.flush()
	if !r.subs.want[btcKey.Venue]["BTCUSDT"] {
		t.Fatal("нужна подписка на BTCUSDT")
	}

	start := r.now.UnixMilli() / minute * minute
	r.e.OnTick(Tick{Key: btcKey, Start: start, High: 120000, Low: 90000, Close: 99000})
	if len(r.bot.out) != 0 {
		t.Fatalf("в свече создания high не учитывается: %+v", r.bot.out)
	}
	r.now = r.now.Add(time.Minute)
	r.e.OnTick(Tick{Key: btcKey, Start: start + minute, High: 100001, Low: 99000, Close: 100000.5})
	if len(r.bot.out) != 1 || r.bot.out[0].chat != 7 || !strings.Contains(r.bot.out[0].text, "BTCUSDT · Binance Фьючерсы: цена поднялась до 100 000 (сейчас 100 000.5)") {
		t.Fatalf("сообщение о срабатывании: %+v", r.bot.out)
	}
	// повторный тик — уже не следим
	r.e.OnTick(Tick{Key: btcKey, Start: start + minute, High: 100002, Low: 99000, Close: 100001})
	if len(r.bot.out) != 1 {
		t.Fatal("сработавшее не должно приходить второй раз")
	}
	r.e.flush()
	if len(r.subs.want[btcKey.Venue]) != 0 {
		t.Fatal("подписка больше не нужна")
	}

	// терминал присылает тот же набор: узнаёт о срабатывании
	res, _ = r.e.Sync(key, []InAlert{btc})
	if len(res.Fired) != 1 || res.Fired[0].ID != "a1" || res.Fired[0].Last != 100000.5 || res.Watching != 0 {
		t.Fatalf("сработавшее должно вернуться терминалу: %+v", res)
	}
	// включили снова в терминале (новое Armed) — снова следим
	again := btc
	again.Armed = 2
	res, _ = r.e.Sync(key, []InAlert{again})
	if res.Watching != 1 || len(res.Fired) != 0 {
		t.Fatalf("включённое снова: %+v", res)
	}
}

func TestClientTriggered(t *testing.T) {
	r := newRig(t)
	key := r.link(t, 7)
	r.e.Sync(key, []InAlert{btc})
	done := btc
	done.Triggered = r.now.UnixMilli() - 1000
	done.Last = 100003
	res, _ := r.e.Sync(key, []InAlert{done})
	if res.Watching != 0 || len(r.bot.out) != 1 || !strings.Contains(r.bot.out[0].text, "сейчас 100 003") {
		t.Fatalf("сработавшее в терминале уходит в Telegram: %+v %+v", res, r.bot.out)
	}
	r.e.Sync(key, []InAlert{done})
	if len(r.bot.out) != 1 {
		t.Fatal("повторно не отправляется")
	}
	old := btc
	old.ID = "a2"
	old.Triggered = r.now.Add(-time.Hour).UnixMilli()
	r.e.Sync(key, []InAlert{done, old})
	if len(r.bot.out) != 1 {
		t.Fatal("давно сработавшее не отправляется")
	}
}

func TestDevicesOfOneChat(t *testing.T) {
	r := newRig(t)
	pc := r.link(t, 7)
	phone := r.link(t, 7)
	r.e.Sync(pc, []InAlert{btc})
	r.e.Sync(phone, []InAlert{btc})
	if n := len(r.e.index[btcKey]); n != 2 {
		t.Fatalf("у каждого устройства своя копия: %d", n)
	}
	// срабатывает один раз на чат
	r.now = r.now.Add(time.Minute)
	r.e.OnTick(Tick{Key: btcKey, Start: r.now.UnixMilli(), High: 100100, Low: 99000, Close: 100050})
	if len(r.bot.out) != 1 {
		t.Fatalf("одинаковое оповещение с двух устройств — одно сообщение: %+v", r.bot.out)
	}

	// удалили на компьютере — копия телефона тоже убирается и не возвращается устаревшей синхронизацией
	other := btc
	other.ID = "b1"
	r.e.Sync(pc, []InAlert{other})
	r.e.Sync(phone, []InAlert{other})
	r.e.Sync(pc, []InAlert{})
	if len(r.e.users[phone].Alerts) != 0 {
		t.Fatal("копия на другом устройстве должна удалиться")
	}
	res, _ := r.e.Sync(phone, []InAlert{other})
	if res.Watching != 0 {
		t.Fatal("устаревшая копия не должна вернуться")
	}

	// передвинули на компьютере — старая цена с телефона не сработает
	third := btc
	third.ID = "c1"
	r.e.Sync(pc, []InAlert{third})
	r.e.Sync(phone, []InAlert{third})
	moved := third
	moved.Price = 200000
	r.e.Sync(pc, []InAlert{moved})
	if len(r.e.users[phone].Alerts) != 0 || len(r.e.users[pc].Alerts) != 1 {
		t.Fatal("старая версия на другом устройстве должна удалиться")
	}
	if res, _ := r.e.Sync(phone, []InAlert{third}); res.Watching != 0 {
		t.Fatal("старая версия не возвращается устаревшей синхронизацией")
	}

	if reply := r.e.Stop(7, "ru"); !strings.Contains(reply, "отключены") || len(r.e.users) != 0 {
		t.Fatalf("/stop отключает все устройства чата: %q", reply)
	}
	if r.e.Me(pc) != nil {
		t.Fatal("после /stop ключ не работает")
	}
}

func TestRejects(t *testing.T) {
	r := newRig(t)
	key := r.link(t, 7)
	bad := btc
	bad.ID = "x"
	bad.Dir = "sideways"
	nope := btc
	nope.ID = "n"
	nope.Symbol = "NOPEUSDT"
	list := []InAlert{bad, nope}
	for i := 0; i < 4; i++ {
		a := btc
		a.ID = string(rune('a' + i))
		a.Price = float64(1000 + i)
		list = append(list, a)
	}
	res, _ := r.e.Sync(key, list)
	errs := map[string]string{}
	for _, x := range res.Rejected {
		errs[x.ID] = x.Error
	}
	if errs["x"] != "bad_alert" || errs["n"] != "unknown_symbol" || errs["d"] != "limit" || res.Watching != 3 {
		t.Fatalf("отказы: %+v, следим %d", errs, res.Watching)
	}
}

func TestPersistence(t *testing.T) {
	r := newRig(t)
	key := r.link(t, 7)
	r.e.Sync(key, []InAlert{btc})
	r.e.flush()
	users, err := r.e.store.LoadAll()
	if err != nil {
		t.Fatal(err)
	}
	u := users[key]
	if u == nil || u.Chat != 7 || u.Alerts["a1"] == nil || u.Alerts["a1"].Symbol != "BTCUSDT" {
		t.Fatalf("после перезапуска данные на месте: %+v", u)
	}
	e2 := NewEngine(r.e.cfg, r.e.store, users, r.bot, r.subs, fakeValid{})
	if len(e2.index[btcKey]) != 1 {
		t.Fatal("после перезапуска оповещение снова отслеживается")
	}
	r.e.Unlink(key)
	r.e.flush()
	users, _ = r.e.store.LoadAll()
	if len(users) != 0 {
		t.Fatal("отключённое устройство стирается с диска")
	}
}

func TestList(t *testing.T) {
	r := newRig(t)
	key := r.link(t, 7)
	eth := btc
	eth.ID, eth.Symbol, eth.Exchange, eth.Market, eth.Price, eth.Dir = "e", "ETHUSDT", "bybit", "spot", 2500.5, "down"
	r.e.Sync(key, []InAlert{btc, eth})
	got := r.e.List(7, "ru")
	want := "Активные оповещения (2):\nBTCUSDT · Binance Фьючерсы ≥ 100 000\nETHUSDT · Bybit Спот ≤ 2 500.5"
	if got != want {
		t.Fatalf("/list:\n%s\nожидалось:\n%s", got, want)
	}
}

func TestFmt(t *testing.T) {
	cases := map[float64]string{100012.5: "100 012.5", 2500: "2 500", 1.23456: "1.2346", 0.0000123456: "0.0000123456", 0.5: "0.5", -1234: "-1 234"}
	for v, want := range cases {
		if got := fmtNum(v); got != want {
			t.Errorf("fmtNum(%v) = %q, ожидалось %q", v, got, want)
		}
	}
	if got := fmtPrice(0.00001234); got != "0.00001234" {
		t.Errorf("fmtPrice: %q", got)
	}
}

// Повторяющееся оповещение («каждый раз»): остаётся после срабатывания и срабатывает при каждом
// пересечении, но не чаще раза в минуту.
func TestRepeatCross(t *testing.T) {
	r := newRig(t)
	key := r.link(t, 7)
	in := btc
	in.Repeat = true
	if res, _ := r.e.Sync(key, []InAlert{in}); res.Watching != 1 {
		t.Fatalf("синхронизация: %+v", res)
	}
	start := r.now.UnixMilli() / minute * minute
	tick := func(n int64, hi, lo, cl float64) {
		r.now = time.UnixMilli(start + n*minute + 30_000)
		r.e.OnTick(Tick{Key: btcKey, Start: start + n*minute, High: hi, Low: lo, Close: cl})
	}
	tick(1, 100500, 99000, 100400)
	if len(r.bot.out) != 1 || !strings.Contains(r.bot.out[0].text, "поднялась до 100 000") {
		t.Fatalf("первое пересечение: %+v", r.bot.out)
	}
	// та же свеча: её low уже «потрачен» — вниз не срабатывает, пока цена выше уровня
	tick(1, 100500, 99000, 100300)
	if len(r.bot.out) != 1 {
		t.Fatalf("та же свеча не срабатывает второй раз: %+v", r.bot.out)
	}
	// обратное пересечение через две минуты
	tick(3, 100300, 99800, 99900)
	if len(r.bot.out) != 2 || !strings.Contains(r.bot.out[1].text, "опустилась до 100 000") {
		t.Fatalf("обратное пересечение: %+v", r.bot.out)
	}
	// и снова вверх, но в ту же минуту — молча
	r.e.OnTick(Tick{Key: btcKey, Start: start + 3*minute, High: 100300, Low: 99800, Close: 100100})
	if len(r.bot.out) != 2 {
		t.Fatalf("чаще раза в минуту не сообщает: %+v", r.bot.out)
	}
	// оповещение живо, терминал узнаёт о срабатывании и состоянии
	res, _ := r.e.Sync(key, []InAlert{in})
	if res.Watching != 1 || len(res.Fired) != 1 || !res.Fired[0].Repeat || res.Fired[0].Dir != "down" {
		t.Fatalf("повторяющееся остаётся и возвращает состояние: %+v", res)
	}
	// терминал сработал сам на пересечении, которого сервер ещё не видел: состояния расходятся
	r.now = r.now.Add(5 * time.Minute)
	in.Dir, in.Triggered, in.Last = "up", r.now.UnixMilli()-500, 99990
	r.e.Sync(key, []InAlert{in})
	if len(r.bot.out) != 3 || !strings.Contains(r.bot.out[2].text, "опустилась до 100 000 (сейчас 99 990)") {
		t.Fatalf("срабатывание из терминала: %+v", r.bot.out)
	}
	// тот же набор ещё раз — без повтора
	r.e.Sync(key, []InAlert{in})
	if len(r.bot.out) != 3 {
		t.Fatalf("одно срабатывание — одно сообщение: %+v", r.bot.out)
	}
}

func TestConditions(t *testing.T) {
	r := newRig(t)
	key := r.link(t, 7)
	start := r.now.UnixMilli() / minute * minute
	tick := func(n int64, hi, lo, cl float64) {
		r.now = time.UnixMilli(start + n*minute + 30_000)
		r.e.OnTick(Tick{Key: btcKey, Start: start + n*minute, High: hi, Low: lo, Close: cl})
	}
	// «пересечение вверх», когда цена уже выше уровня: сначала она должна вернуться под него
	up := btc
	up.Cond, up.Wait, up.Name, up.Msg = "up", true, "пробой", "смотреть объём"
	above := btc
	above.ID, above.Cond, above.Price = "a2", "above", 101000
	gone := btc
	gone.ID, gone.Expires = "a3", r.now.UnixMilli()+90_000
	bad := btc
	bad.ID, bad.Cond = "a4", "sideways"
	res, _ := r.e.Sync(key, []InAlert{up, above, gone, bad})
	if res.Watching != 3 || len(res.Rejected) != 1 || res.Rejected[0].ID != "a4" {
		t.Fatalf("синхронизация: %+v", res)
	}
	tick(1, 100800, 100200, 100500)
	if len(r.bot.out) != 0 {
		t.Fatalf("цена выше уровня с самого начала — не пересечение: %+v", r.bot.out)
	}
	tick(2, 100500, 99500, 99800) // вернулась под уровень; срок третьего вышел
	tick(3, 101500, 99800, 101200)
	if len(r.bot.out) != 2 {
		t.Fatalf("после возврата — пересечение вверх и «больше»: %+v", r.bot.out)
	}
	all := r.bot.out[0].text + "\n" + r.bot.out[1].text
	for _, want := range []string{"поднялась до 100 000", "пробой\nсмотреть объём", "цена выше 101 000"} {
		if !strings.Contains(all, want) {
			t.Fatalf("нет «%s» в %q", want, all)
		}
	}
	if s := r.e.Me(key); s.Alerts != 0 {
		t.Fatalf("одноразовые сработали, срок третьего вышел: %+v", s)
	}
}
