# Notification server: Telegram and push

**English** · [Русский](README.ru.md)

An optional part of the terminal. Without it, price alerts only work while the terminal is open.
With it, alerts are sent to the server, which watches prices around the clock and delivers triggers
to Telegram and/or as browser push notifications.

- One small Go process, no database: one JSON file per connected device.
- Prices come from Binance and Bybit 1-minute candle websockets (spot and futures), only for symbols that have alerts.
  Candles carry high and low, so a quick wick through the level is not missed.
- After a dropped connection or a restart, the server catches up on missed minutes from candle history (up to 12 hours).
- Telegram works without a webhook (the server polls for bot messages), so the only public endpoint is the API for the terminal.
- Push (Web Push) messages are encrypted with the browser's key (RFC 8291) and signed with the server key
  (VAPID, RFC 8292); the browser's push service cannot read them. No third-party libraries.
- No sign-up. In the terminal: Connect Telegram (the bot opens, press Start) or Turn on push notifications.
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

Push adds almost nothing: one trigger is one HTTPS request of about a kilobyte, and encryption takes a fraction of a
millisecond. With many users the bottleneck is Telegram: about 30 messages per second per bot. The server sends
through a queue and merges alerts for one chat into one message.

## Running

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Copy `.env.example` to `.env` and fill in `TELEGRAM_TOKEN` and `ALLOWED_ORIGINS`, the address the terminal
   is opened from (for example `https://you.github.io`).
3. Copy `compose.example.yml` to `compose.yml` and start it:
   ```sh
   docker compose up -d --build
   docker compose exec alerts /alerts healthcheck   # {"ok":true,"stats":{…}}
   ```
   Without Docker: `go build -o alerts . && TELEGRAM_TOKEN=… ALLOWED_ORIGINS=… DATA_DIR=./data ./alerts`.
4. Expose the server over HTTPS: the terminal is served over HTTPS and browsers block requests to plain HTTP.
   Options below.
5. Point the terminal at it: Alerts tab → menu → Notifications when the terminal is closed → Your own server.
   Or at build time with the `VITE_ALERTS_URL` variable, so every user gets it. For GitHub Pages, set the
   repository variable `ALERTS_URL` (Settings → Secrets and variables → Actions → Variables).

The push key (`vapid.key` in the data folder) is created on first start. Keep the data folder when moving the
server: with a new key, browser subscriptions stop working and users have to turn push on again.

### HTTPS: tunnel or proxy

**A tunnel (Cloudflare Tunnel or similar)** opens no ports and keeps the machine's address hidden: the tunnel
connects out to Cloudflare by itself. The best choice if something important runs on the same machine.
It needs a domain on Cloudflare; in the tunnel settings the service is `http://alerts:8080` (tunnel in the same
docker network, so no port needs publishing). Set `IP_HEADER=CF-Connecting-IP` in `.env`.

**A proxy with automatic certificates (Caddy)** opens ports 80 and 443:
```
alerts.example.com {
    reverse_proxy 127.0.0.1:8080
}
```
Set `IP_HEADER=X-Forwarded-For` in `.env` (the server takes the last address in the header, the one the proxy added).

Only set `IP_HEADER` if the server is reachable exclusively through the proxy or tunnel; otherwise the client
address can be spoofed with that header to get around the limits.

## Security

- **Isolation.** The image holds only the server binary: no shell, no packages, runs as non-root.
  `compose.example.yml` adds a read-only filesystem, no privileges, and memory (128 MB), CPU and process limits.
  Secrets can be passed as files (`TELEGRAM_TOKEN_FILE`, `VAPID_PRIVATE_KEY_FILE`) to keep them out of the environment.
- **Exchanges.** Public market data only, no keys. There are few REST requests: the symbol list every 6 hours
  and candle history after a dropped connection, at no more than ~3 requests per second.
- **Device keys** (256-bit) are stored on the server only as hashes. The code in the bot link is single-use
  and lives 30 minutes.
- **Requests.** Browser requests only from `ALLOWED_ORIGINS`. Limits: 600 requests a minute per address;
  10 new devices and links an hour per address; after 20 wrong keys an address is locked out for 10 minutes;
  120 syncs a minute and 300 active alerts per device; request bodies up to 256 KB. Counter memory is bounded.
  Responses carry `nosniff`, `CSP default-src 'none'` and no caching. `/healthz` counters are visible only from
  inside the container.
- **Push.** A subscription is accepted only if its address points to a browser push service (Google, Mozilla,
  Microsoft, Apple) over HTTPS. Connections to internal and local addresses are refused and redirects are not
  followed, so a subscription cannot make the server reach anything inside the network. Revoked subscriptions are
  removed automatically.
- **Telegram.** Private chats only. `/stop` disconnects Telegram from every device of the chat; if the bot is
  blocked, the server does it itself. A device with no channels is removed; an unconfirmed one after a day.

## Settings

| Variable | Default | |
|---|---|---|
| `TELEGRAM_TOKEN` (`_FILE`) | — | bot token, required |
| `ALLOWED_ORIGINS` | — | terminal addresses, comma-separated, required |
| `LISTEN` | `:8080` | HTTP listen address |
| `DATA_DIR` | `./data` (`/data` in the image) | data folder |
| `IP_HEADER` | — | header with the client address behind a proxy or tunnel |
| `MAX_ALERTS` | `300` | active alerts per device |
| `MAX_USERS` | `20000` | devices in total |
| `PUSH` | `on` | `off` turns push notifications off |
| `VAPID_PRIVATE_KEY` (`_FILE`) | created in `DATA_DIR/vapid.key` | push key (base64url) |
| `VAPID_SUBJECT` | first https address in `ALLOWED_ORIGINS` | contact for push services: `https://…` or `mailto:…` |

## API

The device key goes in `Authorization: Bearer <key>`.

| | |
|---|---|
| `POST /v1/link` `{lang}` | a bot link `{url}`; without a key also a new key `{token}`, which works after Start in the bot |
| `POST /v1/device` `{lang}` | a new device without Telegram (for push) `{token}` |
| `GET /v1/me` | `{device, telegram, push, alerts, max}`; 401 means the key does not work |
| `GET /v1/push/key` | the VAPID public key `{key}` for `pushManager.subscribe` |
| `PUT /v1/push` | `PushSubscription.toJSON()`: turn push on for the device |
| `DELETE /v1/push`, `DELETE /v1/telegram` | turn a channel off → `{device}`: whether the device remains |
| `PUT /v1/alerts` `{alerts: [...]}` | the device's full set of alerts → `{fired, rejected, watching}`; 409 means no channels |
| `POST /v1/test` | a test notification to every channel |
| `DELETE /v1/me` | remove the device |
| `GET /healthz` | liveness |

An alert: `{id, exchange: binance|bybit, market: spot|futures, symbol, price, dir: up|down, armed}`.
`armed` is when the alert was turned on (re-armed or moved means a new alert).
If the terminal noticed the trigger itself, it sends `triggered` (ms) and `last` (price), and the server sends the
notification unless it already has. `fired` in the response lists alerts that triggered on the server; the terminal marks them.

A push reaches the terminal's service worker as JSON `{title, body, tag}`; `tag` is the alert id.

Tests: `go test -race ./...` (including encryption against the RFC 8291 test vector).
