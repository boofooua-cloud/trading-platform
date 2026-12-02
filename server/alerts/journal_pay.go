package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// CryptoPay — приём оплаты криптовалютой в Telegram через Crypto Pay API (@CryptoBot).
// Счёт выставляется в долларах, чем платить — пользователь выбирает в боте. Вебхук не нужен:
// сервер сам спрашивает состояние выставленных счетов.
type CryptoPay struct {
	api, token string
	http       *http.Client
}

func NewCryptoPay(api, token string) *CryptoPay {
	return &CryptoPay{api: strings.TrimRight(api, "/"), token: token, http: &http.Client{Timeout: 20 * time.Second}}
}

type cpInvoice struct {
	ID      int64  `json:"invoice_id"`
	Status  string `json:"status"`
	Payload string `json:"payload"`
	URL     string `json:"bot_invoice_url"`
	// старое название поля со ссылкой
	PayURL string `json:"pay_url"`
}

func (c *CryptoPay) call(ctx context.Context, method string, params map[string]any, out any) error {
	body, _ := json.Marshal(params)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.api+"/api/"+method, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Crypto-Pay-API-Token", c.token)
	res, err := c.http.Do(req)
	if err != nil {
		return errors.New("crypto pay: нет связи")
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		return err
	}
	var r struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result"`
		Error  struct {
			Code int    `json:"code"`
			Name string `json:"name"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return fmt.Errorf("crypto pay: HTTP %d", res.StatusCode)
	}
	if !r.OK {
		return fmt.Errorf("crypto pay: %d %s", r.Error.Code, r.Error.Name)
	}
	return json.Unmarshal(r.Result, out)
}

// Check — токен рабочий?
func (c *CryptoPay) Check(ctx context.Context) error {
	var me struct {
		Name string `json:"name"`
	}
	return c.call(ctx, "getMe", map[string]any{}, &me)
}

// CreateInvoice выставляет счёт в долларах. payload возвращается вместе со счётом — по нему видно, чей он.
func (c *CryptoPay) CreateInvoice(ctx context.Context, usd, payload, description string, expiresIn int) (*cpInvoice, error) {
	var inv cpInvoice
	err := c.call(ctx, "createInvoice", map[string]any{
		"currency_type": "fiat", "fiat": "USD", "amount": usd, "payload": payload, "description": description,
		"expires_in": expiresIn, "allow_comments": false,
	}, &inv)
	if err != nil {
		return nil, err
	}
	if inv.URL == "" {
		inv.URL = inv.PayURL
	}
	if inv.ID == 0 || !strings.HasPrefix(inv.URL, "https://") {
		return nil, errors.New("crypto pay: счёт без ссылки")
	}
	return &inv, nil
}

func (c *CryptoPay) Invoices(ctx context.Context, ids []int64) ([]cpInvoice, error) {
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = strconv.FormatInt(id, 10)
	}
	var out struct {
		Items []cpInvoice `json:"items"`
	}
	err := c.call(ctx, "getInvoices", map[string]any{"invoice_ids": strings.Join(parts, ","), "count": len(ids)}, &out)
	return out.Items, err
}
