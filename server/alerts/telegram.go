package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Bot — Telegram без вебхука: сервер сам забирает сообщения (long polling), поэтому снаружи
// к нему не нужен отдельный адрес для Telegram. Отправка — через очередь: Telegram разрешает
// около 30 сообщений в секунду всем и 1 в секунду одному чату. Несколько оповещений одному чату
// подряд склеиваются в одно сообщение.
type Bot struct {
	token, api string
	http       *http.Client
	Username   string

	mu      sync.Mutex
	queue   map[int64][]Msg
	order   []int64
	lastTo  map[int64]time.Time
	wake    chan struct{}
	blocked func(chat int64)
}

type tgRes struct {
	OK          bool            `json:"ok"`
	Result      json.RawMessage `json:"result"`
	Description string          `json:"description"`
	ErrorCode   int             `json:"error_code"`
	Parameters  struct {
		RetryAfter int `json:"retry_after"`
	} `json:"parameters"`
}

type tgError struct {
	code       int
	desc       string
	retryAfter int
}

func (e *tgError) Error() string { return fmt.Sprintf("telegram %d: %s", e.code, e.desc) }

func NewBot(token, api string) *Bot {
	return &Bot{token: token, api: api, http: &http.Client{Timeout: 70 * time.Second},
		queue: map[int64][]Msg{}, lastTo: map[int64]time.Time{}, wake: make(chan struct{}, 1)}
}

func (b *Bot) call(ctx context.Context, method string, params any, out any) error {
	body, _ := json.Marshal(params)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.api+"/bot"+b.token+"/"+method, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := b.http.Do(req)
	if err != nil {
		// в тексте ошибки net/http есть адрес с токеном — убираем его
		return errors.New(strings.ReplaceAll(err.Error(), b.token, "***"))
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		return err
	}
	var r tgRes
	if err := json.Unmarshal(raw, &r); err != nil {
		return fmt.Errorf("telegram: HTTP %d", res.StatusCode)
	}
	if !r.OK {
		return &tgError{r.ErrorCode, r.Description, r.Parameters.RetryAfter}
	}
	if out != nil {
		return json.Unmarshal(r.Result, out)
	}
	return nil
}

func (b *Bot) Init(ctx context.Context) error {
	var me struct {
		Username string `json:"username"`
	}
	if err := b.call(ctx, "getMe", map[string]any{}, &me); err != nil {
		return err
	}
	b.Username = me.Username
	return nil
}

// Button — кнопка под сообщением: либо открывает ссылку, либо присылает боту команду (Data).
type Button struct {
	Text string
	Data string
	URL  string
}

// Msg — сообщение бота. Rows — ряды кнопок под ним; HTML — в тексте разметка HTML (адрес в <code>
// копируется нажатием).
type Msg struct {
	Text string
	Rows [][]Button
	HTML bool
}

func (m Msg) plain() bool { return len(m.Rows) == 0 && !m.HTML }

// Send ставит сообщение в очередь и сразу возвращается.
func (b *Bot) Send(chat int64, text string) { b.SendRich(chat, Msg{Text: text}) }

// SendRich — сообщение с кнопками или разметкой.
func (b *Bot) SendRich(chat int64, m Msg) {
	if m.Text == "" {
		return
	}
	b.mu.Lock()
	if _, ok := b.queue[chat]; !ok {
		b.order = append(b.order, chat)
	}
	b.queue[chat] = append(b.queue[chat], m)
	b.mu.Unlock()
	select {
	case b.wake <- struct{}{}:
	default:
	}
}

// next — первый в очереди чат, которому уже можно писать; иначе — сколько подождать.
func (b *Bot) next() (int64, []Msg, time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	wait := time.Duration(-1)
	for i, chat := range b.order {
		d := time.Second - time.Since(b.lastTo[chat])
		if d <= 0 {
			msgs := b.queue[chat]
			delete(b.queue, chat)
			b.order = append(b.order[:i:i], b.order[i+1:]...)
			b.lastTo[chat] = time.Now()
			return chat, msgs, 0
		}
		if wait < 0 || d < wait {
			wait = d
		}
	}
	return 0, nil, wait
}

// joinMsgs склеивает идущие подряд простые сообщения (оповещения) в сообщения не длиннее лимита
// Telegram. Сообщение с кнопками или разметкой уходит отдельно.
func joinMsgs(msgs []Msg) []Msg {
	var out []Msg
	cur := ""
	flush := func() {
		if cur != "" {
			out = append(out, Msg{Text: cur})
			cur = ""
		}
	}
	for _, m := range msgs {
		if !m.plain() {
			flush()
			out = append(out, m)
			continue
		}
		if cur != "" && len(cur)+2+len(m.Text) > 4000 {
			flush()
		}
		if cur != "" {
			cur += "\n\n"
		}
		cur += m.Text
	}
	flush()
	return out
}

func (m Msg) params(chat int64) map[string]any {
	p := map[string]any{"chat_id": chat, "text": m.Text, "disable_web_page_preview": true}
	if m.HTML {
		p["parse_mode"] = "HTML"
	}
	if len(m.Rows) > 0 {
		rows := make([][]map[string]string, 0, len(m.Rows))
		for _, r := range m.Rows {
			row := make([]map[string]string, 0, len(r))
			for _, btn := range r {
				if btn.URL != "" {
					row = append(row, map[string]string{"text": btn.Text, "url": btn.URL})
				} else {
					row = append(row, map[string]string{"text": btn.Text, "callback_data": btn.Data})
				}
			}
			rows = append(rows, row)
		}
		p["reply_markup"] = map[string]any{"inline_keyboard": rows}
	}
	return p
}

// SetCommands — меню команд бота (кнопка «Меню» в Telegram) с подсказками на двух языках:
// русское — тем, у кого Telegram на русском, английское — всем остальным.
func (b *Bot) SetCommands(ctx context.Context, journal bool) {
	for _, l := range []string{"en", "ru"} {
		cmd := func(name string) map[string]string {
			return map[string]string{"command": name, "description": tr(l, "cmd_"+name)}
		}
		list := []map[string]string{cmd("menu"), cmd("list")}
		if journal {
			list = append(list, cmd("journal"), cmd("pay"))
		}
		list = append(list, cmd("donate"), cmd("lang"), cmd("stop"))
		p := map[string]any{"commands": list}
		if l != "en" {
			p["language_code"] = l
		}
		if err := b.call(ctx, "setMyCommands", p, nil); err != nil {
			logf("telegram: меню команд: %v", err)
			return
		}
	}
}

func (b *Bot) SendLoop(ctx context.Context) {
	tick := time.NewTicker(40 * time.Millisecond) // не больше 25 сообщений в секунду
	defer tick.Stop()
	for {
		chat, msgs, wait := b.next()
		if msgs == nil {
			var timer <-chan time.Time
			if wait > 0 {
				timer = time.After(wait)
			}
			select {
			case <-ctx.Done():
				return
			case <-b.wake:
			case <-timer:
			}
			continue
		}
		for _, m := range joinMsgs(msgs) {
			for try := 0; try < 4; try++ {
				select {
				case <-ctx.Done():
					return
				case <-tick.C:
				}
				err := b.call(ctx, "sendMessage", m.params(chat), nil)
				var te *tgError
				if err == nil {
					break
				} else if errors.As(err, &te) && te.code == 429 {
					logf("telegram: слишком часто, пауза %d с", te.retryAfter)
					time.Sleep(time.Duration(max(te.retryAfter, 1)) * time.Second)
					continue
				} else if errors.As(err, &te) && te.code == 403 {
					// бота заблокировали или удалили чат — отключаем устройства этого чата
					if b.blocked != nil {
						b.blocked(chat)
					}
					break
				}
				logf("telegram: %v", err)
				time.Sleep(time.Duration(try+1) * time.Second)
			}
		}
	}
}

// Update — входящее сообщение боту или нажатие кнопки под его сообщением (тогда Text — команда кнопки).
type Update struct {
	Chat int64
	Text string
	Lang string
}

type tgChat struct {
	ID   int64  `json:"id"`
	Type string `json:"type"`
}

// Poll забирает входящие сообщения и передаёт их handle; ответ handle отправляется в тот же чат.
func (b *Bot) Poll(ctx context.Context, handle func(Update) string) {
	offset := 0
	for ctx.Err() == nil {
		var ups []struct {
			UpdateID int `json:"update_id"`
			Callback *struct {
				ID   string `json:"id"`
				Data string `json:"data"`
				From struct {
					Lang string `json:"language_code"`
				} `json:"from"`
				Message *struct {
					Chat tgChat `json:"chat"`
				} `json:"message"`
			} `json:"callback_query"`
			Message *struct {
				Text string `json:"text"`
				Chat tgChat `json:"chat"`
				From struct {
					Lang string `json:"language_code"`
				} `json:"from"`
			} `json:"message"`
		}
		err := b.call(ctx, "getUpdates", map[string]any{"offset": offset, "timeout": 50, "allowed_updates": []string{"message", "callback_query"}}, &ups)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			logf("telegram getUpdates: %v", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Second):
			}
			continue
		}
		for _, u := range ups {
			offset = u.UpdateID + 1
			if c := u.Callback; c != nil {
				// нажатие кнопки: подтверждаем (иначе на кнопке крутится ожидание) и выполняем её команду
				go func(id string) { _ = b.call(ctx, "answerCallbackQuery", map[string]any{"callback_query_id": id}, nil) }(c.ID)
				if c.Message != nil && c.Message.Chat.Type == "private" && strings.HasPrefix(c.Data, "/") && len(c.Data) <= 64 {
					if reply := handle(Update{Chat: c.Message.Chat.ID, Text: c.Data, Lang: c.From.Lang}); reply != "" {
						b.Send(c.Message.Chat.ID, reply)
					}
				}
				continue
			}
			m := u.Message
			// только личные чаты: подключить группу по ссылке нельзя
			if m == nil || m.Chat.Type != "private" || m.Text == "" {
				continue
			}
			if reply := handle(Update{Chat: m.Chat.ID, Text: m.Text, Lang: m.From.Lang}); reply != "" {
				b.Send(m.Chat.ID, reply)
			}
		}
	}
}

// Command разбирает «/start abc» и «/start@bot abc».
func Command(text string) (cmd, arg string) {
	text = strings.TrimSpace(text)
	if !strings.HasPrefix(text, "/") {
		return "", ""
	}
	cmd, arg, _ = strings.Cut(text, " ")
	cmd, _, _ = strings.Cut(cmd, "@")
	return strings.ToLower(cmd), strings.TrimSpace(arg)
}
