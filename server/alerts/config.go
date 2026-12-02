package main

import (
	"errors"
	"os"
	"strconv"
	"strings"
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
	return c, nil
}
