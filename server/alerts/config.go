package main

import (
	"errors"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config — все настройки берутся из переменных окружения (см. README).
type Config struct {
	TelegramToken string
	TelegramAPI   string
	Listen        string
	DataDir       string
	Origins       []string
	MaxAlerts     int
	MaxUsers      int
	// IPHeader — заголовок с настоящим адресом клиента, если сервер стоит за прокси
	// (например, CF-Connecting-IP или X-Real-IP). Пусто — берётся адрес соединения.
	IPHeader string
	// Пуш-уведомления браузера: ключ VAPID (пусто — создаётся в папке данных) и контакт для пуш-служб
	Push         bool
	VapidKey     string
	VapidSubject string
	// SiteURL — адрес терминала: бот даёт на него кнопки (журнал — рядом, в подпапке journal)
	SiteURL string
	// Donate — бот предлагает поддержать проект (/donate и ежемесячное «спасибо» бесплатным пользователям)
	Donate bool
	// Journal — сборщик сделок для журнала (journal.go); выключен, пока не задан JOURNAL=on
	Journal JConfig
}

func env(name, def string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return def
}

// secret — значение из NAME или из файла NAME_FILE (docker secrets: так секрет не виден в docker inspect).
func secret(name string) (string, error) {
	if path := env(name+"_FILE", ""); path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(string(b)), nil
	}
	return env(name, ""), nil
}

func envInt(name string, def int) int {
	if v, err := strconv.Atoi(env(name, "")); err == nil && v > 0 {
		return v
	}
	return def
}

func loadConfig() (Config, error) {
	tgToken, err := secret("TELEGRAM_TOKEN")
	if err != nil {
		return Config{}, err
	}
	vapidKey, err := secret("VAPID_PRIVATE_KEY")
	if err != nil {
		return Config{}, err
	}
	c := Config{
		TelegramToken: tgToken,
		Push:          env("PUSH", "on") != "off",
		VapidKey:      vapidKey,
		VapidSubject:  env("VAPID_SUBJECT", ""),
		TelegramAPI:   strings.TrimRight(env("TELEGRAM_API", "https://api.telegram.org"), "/"),
		Listen:        env("LISTEN", ":8080"),
		DataDir:       env("DATA_DIR", "./data"),
		MaxAlerts:     envInt("MAX_ALERTS", 300),
		MaxUsers:      envInt("MAX_USERS", 20000),
		IPHeader:      env("IP_HEADER", ""),
		SiteURL:       env("SITE_URL", ""),
		Donate:        env("DONATE", "on") != "off",
	}
	for _, o := range strings.Split(env("ALLOWED_ORIGINS", ""), ",") {
		if o = strings.TrimRight(strings.TrimSpace(o), "/"); o != "" {
			c.Origins = append(c.Origins, o)
		}
	}
	if c.TelegramToken == "" {
		return c, errors.New("не задан TELEGRAM_TOKEN")
	}
	if len(c.Origins) == 0 {
		return c, errors.New("не задан ALLOWED_ORIGINS: адрес(а) терминала, с которых можно обращаться к серверу")
	}
	if c.VapidSubject == "" {
		// пуш-службы просят контакт владельца (mailto: или https:); по умолчанию — адрес терминала
		c.VapidSubject = "https://localhost"
		for _, o := range c.Origins {
			if strings.HasPrefix(o, "https://") {
				c.VapidSubject = o
				break
			}
		}
	}
	if !strings.HasPrefix(c.VapidSubject, "https://") && !strings.HasPrefix(c.VapidSubject, "mailto:") {
		return c, errors.New("VAPID_SUBJECT должен начинаться с https:// или mailto:")
	}
	if c.SiteURL != "" && !strings.HasPrefix(c.SiteURL, "https://") {
		return c, errors.New("SITE_URL должен начинаться с https://")
	}
	if env("JOURNAL", "off") == "on" {
		if c.Journal, err = loadJournalConfig(); err != nil {
			return c, err
		}
	}
	return c, nil
}

func loadJournalConfig() (JConfig, error) {
	day := 24 * time.Hour
	j := JConfig{
		On:        true,
		Price:     env("JOURNAL_PRICE", "5"),
		Slots:     envInt("JOURNAL_ACCOUNTS", 5),
		Period:    time.Duration(envInt("JOURNAL_DAYS", 30)) * day,
		Interval:  time.Duration(envInt("JOURNAL_INTERVAL_MIN", 15)) * time.Minute,
		Workers:   envInt("JOURNAL_WORKERS", 3),
		Keep:      time.Duration(envInt("JOURNAL_KEEP_DAYS", 30)) * day,
		MaxOwners: envInt("JOURNAL_MAX_OWNERS", 2000),
		PayAPI:    strings.TrimRight(env("CRYPTOPAY_API", "https://pay.crypt.bot"), "/"),
		Free:      map[int64]bool{},
		Hosts:     defaultHosts(),
	}
	// пробный срок: JOURNAL_TRIAL_DAYS=0 выключает
	if v, err := strconv.Atoi(env("JOURNAL_TRIAL_DAYS", "15")); err == nil && v > 0 {
		j.Trial = time.Duration(v) * day
	}
	j.TrialEvery = time.Duration(envInt("JOURNAL_TRIAL_EVERY_DAYS", 180)) * day
	// второй срок — полгода дешевле; JOURNAL_PRICE_6M=off убирает его
	if p := env("JOURNAL_PRICE_6M", "20"); p != "off" {
		if v, err := strconv.ParseFloat(p, 64); err != nil || v <= 0 {
			return j, errors.New("JOURNAL_PRICE_6M: нужна цена в долларах, например 20, или off")
		}
		if j.Period != 180*day {
			j.More = append(j.More, Plan{Days: 180, Price: p})
		}
	}
	if v, err := strconv.ParseFloat(j.Price, 64); err != nil || v <= 0 {
		return j, errors.New("JOURNAL_PRICE: нужна цена в долларах, например 5")
	}
	key, err := secret("JOURNAL_KEY")
	if err != nil {
		return j, err
	}
	if key == "" {
		return j, errors.New("JOURNAL=on, но не задан JOURNAL_KEY — главный ключ шифрования ключей бирж (создать: alerts genkey)")
	}
	if j.Vault, err = NewVault(key); err != nil {
		return j, err
	}
	if j.PayToken, err = secret("CRYPTOPAY_TOKEN"); err != nil {
		return j, err
	}
	for _, s := range strings.Split(env("JOURNAL_FREE", ""), ",") {
		if s = strings.TrimSpace(s); s == "" {
			continue
		}
		chat, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return j, errors.New("JOURNAL_FREE: нужны номера чатов Telegram через запятую")
		}
		j.Free[chat] = true
	}
	for _, s := range strings.Split(env("JOURNAL_IPS", ""), ",") {
		if s = strings.TrimSpace(s); s == "" {
			continue
		}
		ip, err := netip.ParseAddr(s)
		if err != nil {
			return j, errors.New("JOURNAL_IPS: нужны IP-адреса через запятую")
		}
		j.IPs = append(j.IPs, ip.String())
	}
	// учебная биржа вместо настоящих — только для проверки (scripts/mock-exchange.mjs)
	if mock := strings.TrimRight(env("JOURNAL_MOCK", ""), "/"); mock != "" {
		j.Hosts = mockHosts(mock)
	}
	return j, nil
}
