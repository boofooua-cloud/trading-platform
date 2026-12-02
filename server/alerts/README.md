# Telegram notification server

**English** · [Русский](README.ru.md)

An optional part of the terminal. Without it, price alerts only work while the terminal is open.
With it, the terminal sends its alerts to the server, which watches prices around the clock and sends triggers to Telegram.

- One small Go process, no database: one JSON file per connected device.
- Prices come from Binance and Bybit 1-minute candle websockets (spot and futures), only for symbols that have alerts.
  Candles carry high and low, so a quick wick through the level is not missed.
- After a dropped connection or a restart, the server catches up on missed minutes from candle history (up to 12 hours).
- Telegram works without a webhook (the server polls for bot messages), so the only public endpoint is the API for the terminal.
- No sign-up. The user presses Connect in the terminal, the bot opens, they press Start, done.
  The server only receives what an alert needs: exchange, symbol, price, direction.

## Load

Nearly all load is inbound exchange traffic, and it depends on the number of symbols, not users.
Measured on 1-minute candles for the 50 most liquid symbols: ~150 bytes per second per symbol on average across
the four markets (Binance futures is the heaviest at ~370 B/s).

| Users | Symbols | Traffic | Memory | CPU |
|---|---|---|---|---|
| 100 | ~150 | ≤ 25 KB/s (≤ 65 GB a month) | ~25 MB | ~0 |
| 1,000 | ~400 | ≤ 60 KB/s (≤ 155 GB a month) | ~35 MB | < 1% of a core |
| 10,000 | ~2,000 | ≤ 300 KB/s (≤ 0.8 TB a month) | ~100 MB | 1–2% of a core |

With many users the bottleneck is Telegram: about 30 messages per second per bot.
The server sends through a queue and merges alerts for one chat into one message.

## Running

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Copy `.env.example` to `.env` and fill in `TELEGRAM_TOKEN` and `ALLOWED_ORIGINS`, the address the terminal
   is opened from (for example `https://you.github.io`).
3. Copy `compose.example.yml` to `compose.yml` and start it:
   ```sh
   docker compose up -d --build
   curl http://127.0.0.1:8080/healthz
   ```
   Without Docker: `go build -o alerts . && TELEGRAM_TOKEN=… ALLOWED_ORIGINS=… DATA_DIR=./data ./alerts`.
4. Expose the server over HTTPS: the terminal is served over HTTPS and browsers block requests to plain HTTP.
   Options below.
5. Point the terminal at it: Alerts tab → menu → Telegram notifications → Your own server.
   Or at build time with the `VITE_ALERTS_URL` variable, so every user gets it. For GitHub Pages, set the
   repository variable `ALERTS_URL` (Settings → Secrets and variables → Actions → Variables).

### HTTPS: tunnel or proxy

**A tunnel (Cloudflare Tunnel or similar)** opens no ports and keeps the machine's address hidden: the tunnel
connects out to Cloudflare by itself. The best choice if something important runs on the same machine.
It needs a domain on Cloudflare; in the tunnel settings the service is `http://alerts:8080` (tunnel in the same
docker network) or `http://127.0.0.1:8080`. Set `IP_HEADER=CF-Connecting-IP` in `.env`.

**A proxy with automatic certificates (Caddy)** opens ports 80 and 443:
```
alerts.example.com {
    reverse_proxy 127.0.0.1:8080
}
```
Set `IP_HEADER=X-Forwarded-For` in `.env`.

## Security

- The image holds only the server binary: no shell, no packages, runs as non-root. `compose.example.yml` adds
  a read-only filesystem, no privileges, and memory (128 MB), CPU and process limits.
- Only public market data is read from exchanges, no keys. There are few REST requests: the symbol list every
  6 hours and candle history after a dropped connection, at no more than ~3 requests per second.
- Device keys are stored on the server only as hashes. Browser requests are accepted only from `ALLOWED_ORIGINS`.
  Request rate, body size and alerts per device are limited.
- `/stop` in the bot disconnects every device of that chat; if the bot is blocked, the server does it itself.

## Settings

| Variable | Default | |
|---|---|---|
| `TELEGRAM_TOKEN` | — | bot token, required |
| `ALLOWED_ORIGINS` | — | terminal addresses, comma-separated, required |
| `LISTEN` | `:8080` | HTTP listen address |
| `DATA_DIR` | `./data` (`/data` in the image) | data folder |
| `IP_HEADER` | — | header with the client address behind a proxy |
| `MAX_ALERTS` | `300` | active alerts per device |
| `MAX_USERS` | `20000` | connected devices in total |

## API

The device key goes in `Authorization: Bearer <key>`.

| | |
|---|---|
| `POST /v1/link` `{lang}` | a new key and a bot link `{token, url}`; the key works after Start in the bot |
| `GET /v1/me` | `{linked, alerts, max}`; 401 means the key does not work |
| `PUT /v1/alerts` `{alerts: [...]}` | the device's full set of alerts → `{fired, rejected, watching}` |
| `POST /v1/test` | a test message in Telegram |
| `DELETE /v1/me` | disconnect the device |
| `GET /healthz` | liveness and counters |

An alert: `{id, exchange: binance|bybit, market: spot|futures, symbol, price, dir: up|down, armed}`.
`armed` is when the alert was turned on (re-armed or moved means a new alert).
If the terminal noticed the trigger itself, it sends `triggered` (ms) and `last` (price), and the server sends the
message unless it already has. `fired` in the response lists alerts that triggered on the server; the terminal marks them.

Tests: `go test -race ./...`
