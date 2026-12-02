package main

import (
	"strings"
	"testing"
)

func TestBinanceParse(t *testing.T) {
	b := newBinance("futures")
	msg := `{"stream":"btcusdt@kline_1m","data":{"e":"kline","E":1800000001000,"s":"BTCUSDT","k":{"t":1800000000000,"T":1800000059999,"s":"BTCUSDT","i":"1m","f":1,"L":2,"o":"100","c":"101.5","h":"102","l":"99","v":"1","n":2,"x":false,"q":"1","V":"1","Q":"1","B":"0"}}}`
	ticks, err := b.Parse([]byte(msg))
	if err != nil || len(ticks) != 1 {
		t.Fatalf("%v %+v", err, ticks)
	}
	tk := ticks[0]
	if tk.Key != (SymKey{Venue{"binance", "futures"}, "BTCUSDT"}) || tk.Start != 1800000000000 || tk.High != 102 || tk.Low != 99 || tk.Close != 101.5 {
		t.Fatalf("свеча разобрана неверно: %+v", tk)
	}
	if ticks, err := b.Parse([]byte(`{"result":null,"id":1}`)); err != nil || ticks != nil {
		t.Fatalf("ответ на подписку — не свеча: %v %+v", err, ticks)
	}
	if _, err := b.Parse([]byte(`{"error":{"code":2,"msg":"Invalid request"},"id":3}`)); err == nil {
		t.Fatal("ошибка биржи должна вернуться")
	}
	msgs := b.SubMsgs(make([]string, 150), true)
	if len(msgs) != 2 || !strings.Contains(string(msgs[0]), `"SUBSCRIBE"`) {
		t.Fatalf("подписка пачками по 100: %d", len(msgs))
	}
	if got := string(newBinance("spot").SubMsgs([]string{"ETHUSDT"}, false)[0]); !strings.Contains(got, `"UNSUBSCRIBE"`) || !strings.Contains(got, `"ethusdt@kline_1m"`) {
		t.Fatalf("отписка: %s", got)
	}
	if !strings.Contains(b.WSURL(), "/market/") {
		t.Fatal("фьючерсы Binance — только через пути /market/")
	}
}

func TestBybitParse(t *testing.T) {
	b := newBybit("futures")
	msg := `{"topic":"kline.1.BTCUSDT","data":[{"start":1800000000000,"end":1800000059999,"interval":"1","open":"100","close":"101","high":"103","low":"98","volume":"1","turnover":"1","confirm":false,"timestamp":1800000001000}],"ts":1800000001000,"type":"snapshot"}`
	ticks, err := b.Parse([]byte(msg))
	if err != nil || len(ticks) != 1 || ticks[0].Key.Symbol != "BTCUSDT" || ticks[0].Key.Market != "futures" || ticks[0].High != 103 || ticks[0].Low != 98 || ticks[0].Close != 101 {
		t.Fatalf("%v %+v", err, ticks)
	}
	if ticks, err := b.Parse([]byte(`{"success":true,"ret_msg":"pong","conn_id":"x","op":"ping"}`)); err != nil || len(ticks) != 0 {
		t.Fatalf("pong — не свеча: %v %+v", err, ticks)
	}
	if _, err := b.Parse([]byte(`{"success":false,"ret_msg":"error:handler not found","op":"subscribe"}`)); err == nil {
		t.Fatal("неудачная подписка — ошибка")
	}
	msgs := newBybit("spot").SubMsgs(make([]string, 25), true)
	if len(msgs) != 3 || !strings.Contains(string(msgs[0]), `"subscribe"`) {
		t.Fatalf("спот: не больше 10 тем в запросе: %d", len(msgs))
	}
	if b.WSURL() != "wss://stream.bybit.com/v5/public/linear" {
		t.Fatal(b.WSURL())
	}
}

func TestCommand(t *testing.T) {
	for in, want := range map[string][2]string{
		"/start abc":        {"/start", "abc"},
		"/START@MyBot abc ": {"/start", "abc"},
		"/list":             {"/list", ""},
		"привет":            {"", ""},
	} {
		cmd, arg := Command(in)
		if cmd != want[0] || arg != want[1] {
			t.Errorf("%q → %q %q", in, cmd, arg)
		}
	}
	if got := joinMsgs([]Msg{{Text: "a"}, {Text: "b"}}); len(got) != 1 || got[0].Text != "a\n\nb" {
		t.Errorf("склейка: %+v", got)
	}
	long := strings.Repeat("x", 3000)
	if got := joinMsgs([]Msg{{Text: long}, {Text: long}}); len(got) != 2 {
		t.Errorf("длинные — отдельными сообщениями: %d", len(got))
	}
	// сообщение с кнопками не склеивается с соседями и не теряет кнопки
	rich := Msg{Text: "b", Rows: [][]Button{{{Text: "ok", Data: "/menu"}}}}
	if got := joinMsgs([]Msg{{Text: "a"}, rich, {Text: "c"}, {Text: "d"}}); len(got) != 3 || len(got[1].Rows) != 1 || got[2].Text != "c\n\nd" {
		t.Errorf("сообщение с кнопками: %+v", got)
	}
}
