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
}

func env(name, def string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return def
}

func envInt(name string, def int) int {
	if v, err := strconv.Atoi(env(name, "")); err == nil && v > 0 {
		return v
	}
	return def
}

func loadConfig() (Config, error) {
	c := Config{
		TelegramToken: env("TELEGRAM_TOKEN", ""),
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
	return c, nil
}
