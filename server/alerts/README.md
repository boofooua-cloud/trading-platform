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

## The bot

- **Buttons.** Everything is done with buttons under the messages: my alerts, the trade journal, paying and
  renewing, supporting the project, switching the language, turning notifications off (with a confirmation). The
  same actions exist as commands, listed with hints in the Telegram menu: `/menu`, `/list`, `/journal`, `/pay`,
  `/donate`, `/lang`, `/stop`.
- **Two languages.** The bot answers in the language of the terminal or journal it was connected from; before
  anything is connected, in the user's Telegram language (Russian, otherwise English). The language can be switched
  with a button and the choice is remembered. The command menu is set in both languages.
- **A monthly thank-you.** People who use notifications for free get a thank-you once a month with a way to
  support the project, the same ways as the terminal's Support the project window. It goes out on a day picked at
  random for each chat between the 10th and the 15th, during the day (UTC). It goes only to chats whose terminal
  was active in the last month, not sooner than a month after connecting, and never to paying subscribers.
  `DONATE=off` turns this and `/donate` off.
- `SITE_URL` is the terminal's address: with it messages get "Open the terminal" and "Open the journal" buttons.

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

## Trade collection for the journal

An optional paid part of the same server (`JOURNAL=on`). Instead of the bridge extension, the server collects account
history: around the clock, with no browser open. The user connects the journal to the bot, pays for a subscription
and adds read-only keys on the journal's Accounts tab.

- **Exchanges and accounts.** Binance USDⓈ-M Futures and Bybit (USDT/USDC perpetuals): main account, demo trading,
  and a lead trader's copy trading account. The exchanges do not expose copier/follower accounts over the API.
- **What the server stores.** Fills and funding, in append-only files (about 120 bytes per fill). The server does not
  build trades or statistics: the journal does that itself, with the same code it uses with the extension.
- **Subscription.** Bound to a Telegram chat: $5 for 30 days or $20 for 6 months by default, up to 5 accounts.
  The period is picked with a button in the journal or in the bot; paid time is added to what is left.
- **Trial.** 15 days free, once every six months, while there is no subscription. It is turned on with a button
  in the journal or in the bot (never by itself). People connected to the bot who are not subscribed get an
  offer message from the bot: at most once every six months, not sooner than a day after connecting, during the
  day (UTC). Nothing is charged: without payment collection stops, as it does when a subscription ends.
- **Payment.** A Crypto Pay
  invoice (@CryptoBot); the user picks the asset in the bot. No webhook is needed: the server polls the invoice.
  There is no auto-renewal: the bot reminds three days before the end and offers a renew button (or `/pay`). When the
  subscription ends, collection stops; keys and history are kept for `JOURNAL_KEEP_DAYS` more days and then deleted.
- **Without payment.** If `CRYPTOPAY_TOKEN` is not set, collection is open to everyone who connected to the bot
  (your own server for yourself). Chats in `JOURNAL_FREE` never pay, even with payment on.

Turning it on:

1. Create the master key: `docker compose run --rm alerts genkey` (or `./alerts genkey`) and put it in `JOURNAL_KEY`
   (preferably as a file, `JOURNAL_KEY_FILE`). It encrypts exchange keys; **if you lose it, users' keys cannot be
   decrypted** and they have to add their accounts again. Keep it apart from the data folder and its backups.
2. For payment: in @CryptoBot → Crypto Pay → Create App, and put the token in `CRYPTOPAY_TOKEN`. There is a testnet
   for trying it out: @CryptoTestnetBot and `CRYPTOPAY_API=https://testnet-pay.crypt.bot`.
3. Set `JOURNAL_IPS` to the public address the server reaches exchanges from: the journal shows it to the user so
   they can bind their key to it.
4. `JOURNAL=on` and restart. The server must run somewhere the exchanges are reachable from.

### How many accounts one server can handle

All accounts reach the exchange from one address and exchange limits are per address, so that is the ceiling, not
memory or disk. The server uses half of the limit: 1200 weight units a minute on Binance, 10 requests a second on Bybit.

| | Binance | Bybit |
|---|---|---|
| One account update | ~40–60 weight units | 4–5 requests |
| Accounts at one update per 15 minutes | ~360 | ~1800 |

An account with no trades for a week and no open positions is updated four times less often. If you hit the ceiling,
raise `JOURNAL_INTERVAL_MIN`. Memory: account state, 3–5 KB per account; history lives on disk. These are estimates
from the code, not load measurements.

### Key security

- The server accepts only keys that cannot trade or withdraw: permissions are checked with the exchange when a key is
  added. Demo account keys are not checked (the money is not real); if the exchange does not let a lead trading
  portfolio key be checked, the journal says so plainly.
- The code has no exchange requests that change anything, only reads of history and account state.
- The key is encrypted in the browser with the server's public key (ECDH P-256 + HKDF + AES-GCM): a proxy or tunnel
  that terminates HTTPS does not see the secret, and it never lands in request logs.
- On disk keys are encrypted (AES-256-GCM) with a master key that is not in the data folder, bound to the owner and
  the account. They are decrypted in memory for the duration of an exchange request. No API request returns a key.
- The main protection is binding the key to the server's IP address on the exchange: such a key is useless from any
  other address even if it leaks. On Bybit a bound key also does not expire.
- Encryption at rest protects against a leak of the data folder and its backups, not against a compromise of the
  machine itself: whoever controls the running server also has the master key. So use a dedicated machine or a
  minimal container, key-based access, and keep it updated.
- Removing an account in the journal erases both the key and the collected history on the server.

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
| `SITE_URL` | — | the terminal's address (https://…) for bot buttons; the journal is next to it, in `journal` |
| `DONATE` | `on` | `off`: the bot does not offer to support the project |
| `JOURNAL` | `off` | `on` turns trade collection for the journal on |
| `JOURNAL_KEY` (`_FILE`) | — | master key that encrypts exchange keys, required with `JOURNAL=on` (`alerts genkey`) |
| `CRYPTOPAY_TOKEN` (`_FILE`) | — | Crypto Pay app token; without it collection is free |
| `CRYPTOPAY_API` | `https://pay.crypt.bot` | Crypto Pay address (testnet: `https://testnet-pay.crypt.bot`) |
| `JOURNAL_PRICE` / `JOURNAL_DAYS` / `JOURNAL_ACCOUNTS` | `5` / `30` / `5` | price in dollars, subscription length, number of accounts |
| `JOURNAL_PRICE_6M` | `20` | price of six months; `off` removes this period |
| `JOURNAL_TRIAL_DAYS` | `15` | free trial; `0` turns it off |
| `JOURNAL_TRIAL_EVERY_DAYS` | `180` | how often one chat can take the trial |
| `JOURNAL_FREE` | — | Telegram chat ids with free access, comma-separated |
| `JOURNAL_IPS` | — | the server's public IP addresses: the journal shows them for key binding |
| `JOURNAL_INTERVAL_MIN` | `15` | how often an account is updated |
| `JOURNAL_WORKERS` | `3` | accounts updated at the same time |
| `JOURNAL_KEEP_DAYS` | `30` | how long keys and history are kept after the subscription ends |
| `JOURNAL_MAX_OWNERS` | `2000` | subscribers in total |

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

Trade collection for the journal (the same device key; the device must be linked to Telegram):

| | |
|---|---|
| `GET /v1/journal/info` | no key: `{on, pay, price, days, slots, trial, key, ips}`; `key` is the public key for encrypting an exchange key |
| `GET /v1/journal` | `{telegram, active, free, paidUntil, slots, invoice, accounts}` |
| `POST /v1/journal/trial` | turn the trial on `{paidUntil}`; 409 means it is not available now |
| `POST /v1/journal/pay` `{days}` | an invoice for a period `{url}`; periods are in `plans` from `info` |
| `POST /v1/journal/accounts` `{exchange, kind, label, box, depthDays}` | add an account; `kind`: `live`, `demo`, `copy`; `box` is the encrypted key and secret; 422 means the exchange rejected the key |
| `PATCH /v1/journal/accounts/{id}` `{label?, depthDays?}` | rename; change the history depth (deeper than loaded — the history is reloaded from the new date, the journal replaces trades when it is done) |
| `DELETE /v1/journal/accounts/{id}` | remove the account with its key and history |
| `POST /v1/journal/accounts/{id}/refresh` | update now |
| `GET /v1/journal/accounts/{id}/data?gen=&f=&u=` | fills and funding from the positions the journal has already fetched up to |
| `DELETE /v1/journal` | remove all accounts with keys and history |

In `POST /v1/link` the field `for: "journal"` switches the bot's reply to the journal one. Bot commands: `/journal`, `/pay`, `/trial`.

An alert: `{id, exchange: binance|bybit, market: spot|futures, symbol, price, dir: up|down, armed}`.
`armed` is when the alert was turned on (re-armed or moved means a new alert).
If the terminal noticed the trigger itself, it sends `triggered` (ms) and `last` (price), and the server sends the
notification unless it already has. `fired` in the response lists alerts that triggered on the server; the terminal marks them.

A push reaches the terminal's service worker as JSON `{title, body, tag}`; `tag` is the alert id.

Tests: `go test -race ./...` (including encryption against the RFC 8291 test vector).
