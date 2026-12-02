// Сервер уведомлений о цене для терминала tvx: следит за оповещениями пользователей по ценам
// Binance и Bybit (websocket, минутные свечи) и присылает срабатывания в Telegram.
// Настройка — переменными окружения, см. README.md.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func logf(format string, args ...any) { log.Printf(format, args...) }

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		// для HEALTHCHECK в Docker (в образе нет curl); печатает счётчики:
		//   docker compose exec alerts /alerts healthcheck
		addr := env("LISTEN", ":8080")
		if strings.HasPrefix(addr, ":") {
			addr = "127.0.0.1" + addr
		}
		res, err := http.Get("http://" + addr + "/healthz")
		if err != nil || res.StatusCode != 200 {
			os.Exit(1)
		}
		_, _ = io.Copy(os.Stdout, res.Body)
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "genkey" {
		// главный ключ для JOURNAL_KEY: docker compose run --rm alerts genkey
		fmt.Println(GenMasterKey())
		return
	}
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	store, err := NewStore(cfg.DataDir)
	if err != nil {
		return fmt.Errorf("папка данных: %w", err)
	}
	users, err := store.LoadAll()
	if err != nil {
		return fmt.Errorf("чтение данных: %w", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	bot := NewBot(cfg.TelegramToken, cfg.TelegramAPI)
	ictx, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = bot.Init(ictx)
	cancel()
	if err != nil {
		return fmt.Errorf("telegram: %w", err)
	}

	resume := store.Alive()
	feeds := Feeds{}
	engine := NewEngine(cfg, store, users, bot, feeds, feeds)
	for _, ex := range []Exchange{newBinance("spot"), newBinance("futures"), newBybit("spot"), newBybit("futures")} {
		feeds[ex.Venue()] = NewFeed(ex, engine.Ticks, resume)
	}
	bot.blocked = func(chat int64) { go engine.Do(func() { engine.Stop(chat, "") }) }

	var v *vapid
	if cfg.Push {
		if v, err = loadVAPID(cfg.DataDir, cfg.VapidKey, cfg.VapidSubject); err != nil {
			return fmt.Errorf("ключ VAPID: %w", err)
		}
		pusher := NewPusher(v)
		pusher.gone = func(key, endpoint string) { engine.Do(func() { engine.PushGone(key, endpoint) }) }
		engine.Pusher = pusher
		go pusher.Run(ctx, 4)
	}

	var journal *Journal
	if cfg.Journal.On {
		jstore, err := NewJStore(cfg.DataDir)
		if err != nil {
			return fmt.Errorf("папка данных журнала: %w", err)
		}
		owners, err := jstore.LoadAll()
		if err != nil {
			return fmt.Errorf("чтение данных журнала: %w", err)
		}
		hc := &http.Client{Timeout: 15 * time.Second}
		if cfg.SiteURL != "" {
			cfg.Journal.JournalURL = strings.TrimRight(cfg.SiteURL, "/") + "/journal/#accounts"
		}
		journal = NewJournal(cfg.Journal, jstore, owners, bot, newClients(cfg.Journal.Hosts, hc, time.Now, true))
		if journal.pay != nil {
			pctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := journal.pay.Check(pctx)
			cancel()
			if err != nil {
				return fmt.Errorf("CRYPTOPAY_TOKEN: %w", err)
			}
		}
		go journal.Run(ctx)
	}

	go engine.Run(ctx)
	for _, f := range feeds {
		go f.Run(ctx)
	}
	go bot.SendLoop(ctx)
	ui := NewBotUI(ctx, cfg, engine, journal, bot)
	if cfg.Donate {
		engine.Thanks = func(l string) Msg { return ui.DonateMsg(l, true) }
		if journal != nil {
			engine.Paying = journal.Paying
		}
	}
	if journal != nil {
		engine.Offer = journal.TrialOffer
	}
	go bot.SetCommands(ctx, journal != nil)
	go bot.Poll(ctx, ui.Handle)

	api := NewAPI(cfg, engine, bot.Username, v)
	api.Journal = journal
	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       20 * time.Second,
		WriteTimeout:      20 * time.Second,
		IdleTimeout:       90 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	var n int
	engine.Do(func() { n = len(engine.users) })
	logf("запущен: @%s, %s, устройств %d, пуши: %v, сбор сделок для журнала: %v", bot.Username, cfg.Listen, n, v != nil, journal != nil)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	// дождаться записи данных движком
	time.Sleep(1500 * time.Millisecond)
	_ = store.SetAlive(time.Now().UnixMilli())
	return nil
}
