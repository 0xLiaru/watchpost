# Nöbetçi

Real-time security monitoring and alerting for Soroban smart contracts on Stellar.

[Türkçe özet aşağıda](#türkçe)

Nöbetçi continuously reads the events of the contracts you watch through Stellar RPC. When it sees a large withdrawal, an admin or upgrade change, or unusual activity, it notifies you within seconds on Telegram, Discord, Slack or your own webhook. If Nöbetçi itself loses contact with the network, it tells you that too.

Nöbetçi only **reads** from Stellar. It holds no keys, signs no transactions and moves no funds.

> An audit reviews a contract before it goes live. Nöbetçi watches it around the clock after it goes live. One does not replace the other; Nöbetçi is the second line of defence after the audit.

## Features

- **Accounts.** Anyone can sign up, add their own contracts and choose where alerts go. Each account only sees its own data.
- **Rules.** Large transfer, admin change, event watch and volume spike, with per-rule severity and cooldown. Starter templates for token contracts.
- **Billing.** A 3-day free trial, then prepaid Monthly (19 USDC) or Yearly (190 USDC) plans paid on Stellar. Payments are detected automatically.
- **Notifications.** Telegram (connect with one click through the platform bot), Discord, Slack, email and signed webhooks. Each channel has its own minimum severity.
- **Reliable delivery.** Alerts are stored first and delivered from a persistent queue, with retries, rate-limit handling and digest messages during bursts.
- **Dashboard.** Overview, searchable alert history with CSV export, contract and rule management, channel status with test and retry.
- **Two languages.** English and Turkish. Each user's alerts are written in their chosen language.
- **Public site.** A landing page with features and pricing, a contact form, and terms of service, privacy policy (KVKK/GDPR) and refund policy pages filled in with the operator's details.
- **Sign-up checks.** Accepting the terms is required; the email address is verified with a link before monitoring and payments start.
- **Operations.** Admins get an email when monitoring stops and when it recovers; the database is backed up automatically.

## Measured results (testnet, 4 December 2026)

| Measurement | Result |
| --- | --- |
| Time from on-chain event to alert | 6–11 seconds (ledger close ~5 s + 5 s poll interval) |
| Lag behind RPC during live monitoring | 0 ledgers |
| Back-fill speed | ~500 events/s (limited by RPC response time) |
| Outage alert | On all channels within the threshold + at most 15 s |
| Delivery (live trial) | 3 channels × 405 alerts, 0 lost; digests during bursts |

## Quick start

Requirements: Node.js 22.18 or newer. There is no build step; Node runs the TypeScript sources directly.

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

Open <http://localhost:8787>, create an account and add a contract. On testnet, the XLM contract `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` sees frequent 10,000 XLM friendbot transfers, so the first alerts arrive within minutes.

### Docker

```powershell
docker build -t nobetci .
docker run -d --name nobetci -p 8787:8787 -v nobetci-data:/data --env-file .env nobetci
```

The container listens on `0.0.0.0:8787`, keeps its database in the `/data` volume and reports its health through `GET /health`.

### Production deployment (HTTPS)

[deploy/](deploy) runs Nöbetçi behind [Caddy](https://caddyserver.com), which gets and renews a Let's Encrypt certificate by itself. On a server with Docker (any small VPS with 1 GB of memory is enough):

1. Point your domain's DNS record (A/AAAA) at the server.
2. Copy the example settings and fill them in — at least `DOMAIN`, `PUBLIC_URL`, `RPC_URL` for mainnet, `ADMIN_EMAILS`, the `OPERATOR_*` details and SMTP:

   ```sh
   cp deploy/.env.production.example deploy/.env.production
   ```
3. Start it:

   ```sh
   docker compose -f deploy/docker-compose.yml up -d --build
   ```
4. Open `https://your-domain`, register with an address in `ADMIN_EMAILS` and check the Admin tab.

To update, pull the new code and run the same `up -d --build` command; the database migrates itself on start. Logs: `docker compose -f deploy/docker-compose.yml logs -f nobetci`.

### Backups

The database is copied with SQLite's `VACUUM INTO` (a consistent snapshot, without stopping the service) every `BACKUP_INTERVAL_HOURS` hours (default 24) into `BACKUP_DIR` (default `backups/` next to the database; `/data/backups` in Docker), keeping the newest `BACKUP_KEEP` files (default 7). If a backup fails, admins get an email (at most once a day).

Backups sit on the same disk as the database. Copy them off the server regularly, for example:

```sh
docker compose -f deploy/docker-compose.yml cp nobetci:/data/backups ./nobetci-backups
```

To restore, stop the service, replace `nobetci.db` in the data volume with a backup file (and delete any `nobetci.db-wal` / `nobetci.db-shm` next to it), then start it again.

### Legal pages

`/terms`, `/privacy` and `/refunds` are written for a service run from Türkiye (KVKK, with GDPR notes for EEA users) and filled in from `OPERATOR_NAME`, `OPERATOR_EMAIL`, `OPERATOR_ADDRESS` and `OPERATOR_COUNTRY`. The texts live in [src/web/legal.js](src/web/legal.js). **They are a careful starting point, not legal advice: have a lawyer review them for your situation before you take payments.** Sign-up requires accepting the terms and privacy policy, and the time of acceptance is stored with the account.

### Contact form

`/contact` lets anyone write to you without an account. Messages are stored, emailed to every address in `ADMIN_EMAILS` (with Reply-To set to the sender) and listed in the Admin tab, where you can reply by email and mark them as handled. A hidden field and a limit of 5 messages per hour per IP keep bots out.

### Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Put the token in `.env` as `TELEGRAM_BOT_TOKEN` and restart.
3. Users click **Connect Telegram** on the Notifications page and press Start in the chat that opens (or add the bot to a group). The channel appears automatically.

Without a token, Telegram is hidden and Discord, Slack and webhooks remain available.

### Billing (USDC on Stellar)

New accounts get a 3-day trial with every feature. After that, monitoring of the account's contracts pauses until a plan is paid; contracts, rules and alert history are kept.

| Plan | Price | Period |
| --- | --- | --- |
| Monthly Pro | 19 USDC | 30 days |
| Yearly Pro | 190 USDC | 365 days |

How a payment works:

1. The user picks a plan on the **Billing** page and gets your payment address, the amount and a unique memo (for example `NB-92DNAZQX`), plus a QR code and an "Open in wallet" link (SEP-7).
2. They pay from any Stellar wallet or an exchange that supports memos.
3. Nöbetçi reads incoming payments to your address from Horizon every 10 seconds, matches the memo, and extends the account. Partial payments add up; paying early adds the new days on top of the time left.
4. A receipt email is sent. Reminders go out one day before a trial ends, three days before a subscription ends, and when access ends.

Nöbetçi never holds keys: it only reads payments to your address. To enable billing:

```
PAYMENT_ADDRESS=G...your Stellar account...
```

The account must exist on the network and have a trustline to USDC (Circle's issuer is used by default: `GA5Z…KZVN` on mainnet, `GBBD…LFLA5` on testnet). Without `PAYMENT_ADDRESS`, billing is off and every account is unlimited, which suits self-hosting.

Payments are prepaid and do not renew automatically. Payments with no or an unknown memo, and extra payments on an already paid invoice, are not applied; they are logged as warnings for you to handle by hand.

### Admin

Accounts whose email is listed in `ADMIN_EMAILS` (comma-separated) sign in on the normal login page and get an extra **Admin** tab:

- totals: accounts, paying, on trial, expired, suspended, contracts monitored, revenue over 30 days, unmatched payments;
- accounts: search and filter, extend access by any number of days (added on top of the remaining time), suspend or reinstate;
- incoming payments: payments with a missing or wrong memo can be applied to an account by hand;
- activity log: every admin action is recorded with who did it and when.

A suspended account is signed out everywhere, cannot sign in or reset its password, and its contracts stop being monitored; its data is kept. Admins cannot suspend themselves or other admins. Admin rights come only from `ADMIN_EMAILS`, so changing the list needs a restart.

### Support

Every account has a **Support** page for tickets (topics: billing, account, contracts and alerts, other). Admins answer them in the Admin tab; the customer gets team replies by email.

By default, a free built-in assistant replies right away: it matches the question against a Turkish/English FAQ (adding contracts, rules, Telegram/Discord/Slack/webhooks, missed alerts, prices, paying with a memo, payments not applied, expiry, password, account deletion, export, limits) and fills in the customer's own details, such as the memo of their open payment request or the last error of a failing channel. Nothing leaves the server and it costs nothing. If nothing matches, the same answer would be repeated, or the topic needs a person (refunds, "I paid but it's not active" with no payment found, a pasted secret key, asking for a person), the ticket goes to the team. The same FAQ is shown on the Support page.

Optionally, with `ANTHROPIC_API_KEY` set, an AI assistant (Claude, `claude-opus-5-5` by default) writes the first reply within seconds. It knows the product, the plans and prices from your settings, and a summary of that customer's account (plan, contracts, channels and their last errors, payment requests and memos). It has no tools and cannot change anything: it never applies payments, extends access or refunds. When a person is needed (a payment without a memo, a bug, a refund, an upset customer, or when it is not sure), or when the customer presses "Ask for a person", the ticket is handed to the team and every address in `ADMIN_EMAILS` gets an email with the reason. After a team reply, the AI stays out of that ticket.

The page tells customers that replies are AI-written and that their messages and account summary are sent to Anthropic. Costs are capped with `SUPPORT_AI_DAILY_LIMIT` (AI replies per account per 24 hours; after that, tickets go to the team). If the API fails, the ticket is handed to the team.

### Email

Email verification, password reset, "your password was changed" notices, payment receipts, support replies, email alerts and admin notices are sent over SMTP. Any provider works (Amazon SES, Postmark, Mailgun, Brevo, your own mail server):

```
SMTP_HOST=smtp.example.com
SMTP_PORT=587            # 465 = TLS from the start, 587 = STARTTLS
SMTP_USER=...
SMTP_PASS=...
MAIL_FROM="Nöbetçi <no-reply@your-domain.com>"
```

`PUBLIC_URL` must be the address users open, because reset links are built from it. Without SMTP, the "Forgot your password?" link is hidden. For local development, `MAIL_TRANSPORT=log` writes the emails to the server log instead of sending them.

With SMTP set, new accounts must open a verification link (valid for 48 hours) before they can add contracts, channels or pay; their free trial starts when they verify. Without SMTP, or with `REQUIRE_EMAIL_VERIFICATION=false`, accounts are usable right away.

The **email alert channel** sends alerts to the account's own verified address only, so it cannot be used to send mail to other people. It appears on the Notifications page when SMTP is set.

Reset links are valid for 60 minutes and work once. Requesting a new link cancels the previous one. Using a link signs out every other session. The response is the same whether or not the address has an account.

## Configuration

All settings are environment variables. See [.env.example](.env.example) for the full list.

| Variable | Default | Description |
| --- | --- | --- |
| `NOBETCI_NETWORK` | `testnet` | `testnet` or `mainnet` |
| `RPC_URL` | public testnet RPC | Required for mainnet |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | Listen address |
| `PUBLIC_URL` | `http://localhost:PORT` | Address users open; `https` makes the session cookie Secure |
| `TRUST_PROXY` | `false` | Use `X-Forwarded-For` for rate limiting (only behind a proxy) |
| `DB_PATH` | `data/nobetci.db` | SQLite database |
| `POLL_INTERVAL_SECONDS` | `5` | How often RPC is read |
| `START_FROM_LEDGERS_AGO` | `0` | Ledgers to back-fill on the very first start |
| `HEALTH_ALERT_AFTER_SECONDS` | `120` | Outage alert threshold |
| `ALLOW_SIGNUP` | `true` | Allow new accounts |
| `MAX_CONTRACTS_PER_USER` / `MAX_RULES_PER_CONTRACT` / `MAX_CHANNELS_PER_USER` | `25` / `20` / `10` | Per-account limits |
| `TELEGRAM_BOT_TOKEN` | empty | Platform Telegram bot |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | empty / `587` | SMTP server for account emails |
| `SMTP_SECURE` | `true` on port 465 | TLS from the start instead of STARTTLS |
| `MAIL_FROM` | — | Sender address; required with SMTP |
| `ADMIN_EMAILS` | empty | Comma-separated emails of admin accounts (Admin tab) |
| `ANTHROPIC_API_KEY` | empty | Turns on AI replies to support tickets |
| `SUPPORT_AI_MODEL` / `SUPPORT_AI_EFFORT` | `claude-opus-5-5` / `medium` | Model and effort (`low`, `medium`, `high`) for AI replies |
| `SUPPORT_AI_DAILY_LIMIT` | `30` | AI replies per account per 24 hours |
| `SUPPORT_ASSISTANT` | `auto` | `faq` (free FAQ assistant), `claude` (needs an API key), `off`, or `auto`: Claude if a key is set, otherwise FAQ |
| `PAYMENT_ADDRESS` | empty | Stellar account that receives payments; enables billing |
| `PAYMENT_ASSET_CODE` / `PAYMENT_ASSET_ISSUER` | `USDC` / Circle's issuer | Asset accepted for payment |
| `PRICE_MONTHLY` / `PRICE_YEARLY` | `19` / `190` | Plan prices in that asset |
| `TRIAL_DAYS` | `3` | Free trial for new accounts (0–90) |
| `HORIZON_URL` | SDF Horizon for the network | Where incoming payments are read |
| `MAIL_TRANSPORT` | `smtp` if `SMTP_HOST` is set, else `none` | `smtp`, `log` (development: print to the log) or `none` |
| `ALLOW_PRIVATE_WEBHOOKS` | `false` | Development only: allow `http://` and private network webhooks |
| `REQUIRE_EMAIL_VERIFICATION` | `true` | New accounts verify their email before monitoring (only when SMTP is set) |
| `OPERATOR_NAME` / `OPERATOR_EMAIL` / `OPERATOR_ADDRESS` / `OPERATOR_COUNTRY` | `Nöbetçi` / empty / empty / `Türkiye` | Who runs the service; shown on the legal pages and in the footer |
| `BACKUP_DIR` | `backups/` next to the database | Where automatic backups are written |
| `BACKUP_INTERVAL_HOURS` / `BACKUP_KEEP` | `24` / `7` | Backup interval (`0` turns backups off) and how many to keep |

## Rules

| Type | Fires when | Settings |
| --- | --- | --- |
| Large transfer | A `transfer`, `burn` or `clawback` amount reaches the threshold | Minimum amount, decimals, symbol, optional sender / recipient lists |
| Admin change | Events such as `set_admin`, `upgrade` or `transfer_ownership` are emitted | Event names |
| Event watch | Any of the listed events is emitted | Event names |
| Volume spike | More than N events occur within a time window | Maximum events, window, optional event names |

Every rule has a severity (critical, warning, info) and an optional cooldown.

**Watching funds leaving a vault.** When USDC leaves a vault contract, the transfer event is emitted by the **USDC contract**, not the vault. To watch withdrawals, add the USDC contract and put the vault's address in the rule's "only from these addresses" list.

## Webhook format

```json
{
  "version": 1,
  "type": "alert",
  "id": "<event-id>:<rule-id>",
  "network": "testnet",
  "alert": { "severity": "critical", "title": "...", "detail": "...", "fields": [{ "label": "Amount", "value": "10,000 XLM" }], "contractId": "C...", "txHash": "...", "ledger": 123, "at": "2026-12-04T07:38:17.886Z" },
  "links": { "tx": "https://stellar.expert/...", "contract": "https://stellar.expert/..." }
}
```

`id` is stable for each alert. Delivery is at-least-once, so use it to drop duplicates. Every request carries `x-nobetci-event: alert`. With a signing secret, requests also carry `x-nobetci-timestamp` (Unix seconds) and `x-nobetci-signature: sha256=hex(HMAC_SHA256(secret, timestamp + "." + body))`.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, timestamp, body, signature) {
  const expected = "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
  return fresh && expected.length === signature.length && timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}
```

Webhook URLs must use HTTPS and must not point to localhost or private networks.

## Security

- Passwords are hashed with scrypt. Sessions use random tokens; only their hash is stored. Cookies are `HttpOnly` and `SameSite=Lax`, and `Secure` when `PUBLIC_URL` is HTTPS.
- State-changing requests require a custom header and a same-origin check (CSRF protection).
- Sign-in, sign-up, password reset requests (3 emails per address per hour), channel tests and Telegram links are rate limited.
- Password reset and email verification tokens are random, stored only as a hash, expire, and can be used once.
- The contact form has a hidden bot field and a per-IP limit; email alert channels can only send to the account's own verified address.
- Billing holds no keys and signs nothing. A payment is credited only once per operation, only for the configured asset and issuer, and only when its memo matches an invoice of that account.
- Pages are served with a strict Content Security Policy and no inline scripts or styles.
- Webhook secrets and channel URLs are never returned in full to the browser.

Run Nöbetçi behind a TLS-terminating reverse proxy in production and set `PUBLIC_URL` to the `https://` address.

## How it works

```
Stellar RPC ──getEvents──▶ Watcher ──▶ RuleEngine ──▶ Outbox (SQLite: alerts + deliveries) ──▶ Telegram / Discord / Slack / Webhook
                              │                                    ▲      (retries, digests)
                              └─ cursors ─▶ Store   HealthMonitor ─┘      (outage / recovery alerts)
```

- **Resumes where it stopped.** Read positions are stored in SQLite per group of 25 contracts (the RPC limit per request).
- **No duplicate alerts, no lost notifications.** An event processed twice does not create a second alert. Each alert is delivered per channel from a persistent queue until it succeeds or the retry limit is reached.
- **Catches up quickly.** After an interruption it keeps reading without waiting until it is current.
- **Rule changes apply immediately.** Adding a contract or editing a rule takes effect on the next poll.

## Known limitations

- Nöbetçi sees the **events** contracts emit. An upgrade or admin change that emits no event is not detected yet.
- Failed transactions emit no events, so there is no failure-rate rule yet.
- Testnet RPC keeps events for about 7 days; a longer outage loses the events in between.
- Billing accepts Stellar payments only; there is no card payment yet, and subscriptions do not renew automatically.

## Development

```powershell
npm run check
```

Runs the type checker and the test suite.

## Roadmap

| Stage | Scope |
| --- | --- |
| v0.1 | Event monitoring, 4 rule types, Telegram/Discord/webhook, dashboard |
| v0.2 | Persistent delivery queue, retries, Slack, digests, outage alerts |
| v0.3 | New dashboard: filters, search, alert details, CSV export |
| v1.0 | Multi-user service: accounts, per-user contracts, rules and channels, one-click Telegram, English and Turkish |
| **Now (v1.1)** | Launch: USDC billing, admin panel, support with FAQ/AI assistant, email verification, email alerts, landing page, contact form, legal pages, admin outage emails, automatic backups, HTTPS deployment |
| Next | Failure-rate rule from transaction results, upgrade detection without events, card payments, team accounts |

## License

MIT

---

## Türkçe

Nöbetçi, Stellar üzerindeki Soroban contract'ları için canlı güvenlik izleme ve uyarı servisidir. İzlediğiniz contract'ların olaylarını Stellar RPC üzerinden sürekli okur; büyük bir çekim, yetki ya da kod değişikliği veya olağan dışı bir hareket gördüğünde Telegram, Discord, Slack veya webhook ile saniyeler içinde haber verir. Yalnızca okur; anahtar tutmaz, işlem imzalamaz.

**Kullanım:** Hesap açın, contract adresini ekleyin (token contract'ları için hazır kurallar var), Bildirimler sayfasından bir kanal bağlayıp deneme bildirimi gönderin. Arayüz ve uyarı metinleri Türkçe ya da İngilizce olabilir; dil Ayarlar'dan değiştirilir.

**Kurulum:** Node.js 22.18+ gerekir.

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

Ardından <http://localhost:8787> adresini açın. Docker ile çalıştırmak ve Telegram botunu bağlamak için yukarıdaki "Docker" ve "Telegram" bölümlerine bakın. Telegram için @BotFather ile bir bot oluşturup token'ı `.env` dosyasındaki `TELEGRAM_BOT_TOKEN` satırına yazmanız yeterlidir; kullanıcılar Telegram'ı tek tıkla bağlar.

**Parola sıfırlama:** `.env` dosyasına SMTP bilgilerinizi (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`) yazın. SMTP yoksa giriş sayfasındaki "Parolanızı mı unuttunuz?" bağlantısı gizlenir. Geliştirirken `MAIL_TRANSPORT=log` ile e-postalar gönderilmeden sunucu günlüğüne yazılır.

**Yönetim:** `.env` dosyasındaki `ADMIN_EMAILS` satırına kendi e-postanızı yazın (birden fazlaysa virgülle ayırın) ve sunucuyu yeniden başlatın. Bu adresle kayıt olup normal giriş sayfasından girdiğinizde "Yönetim" sekmesi görünür: hesap listesi, süre uzatma, askıya alma, eşleşmeyen ödemeleri hesaba işleme ve işlem kaydı.

**Destek:** Her hesabın bir "Destek" sayfası vardır; talepleri Yönetim sekmesinden yanıtlarsınız. İlk yanıtı varsayılan olarak ücretsiz SSS asistanı verir: soruyu sık sorulan sorularla eşleştirir, kullanıcının memo'su ya da hata veren kanalı gibi bilgileri ekler; hiçbir veri dışarı çıkmaz. Eşleşme yoksa talep ekibe düşer. İsterseniz `.env` dosyasına `ANTHROPIC_API_KEY` yazarak ilk yanıtı yapay zekâya (Claude, ücretli) verdirebilirsiniz; ödeme işleme, iade ya da emin olmadığı durumlarda talebi ekibe devreder ve yöneticilere e-posta gider. Yapay zekâ hiçbir işlem yapamaz, yalnızca yanıt yazar.

**Abonelik:** Yeni hesaplara 3 günlük deneme verilir; ardından Aylık Pro (19 USDC) ya da Yıllık Pro (190 USDC) Stellar üzerinden peşin ödenir. Ödemeyi açmak için `.env` dosyasına `PAYMENT_ADDRESS=G...` yazın: USDC güven hattı (trustline) olan bir Stellar hesabı olmalı. Nöbetçi anahtar tutmaz; bu hesaba gelen ödemeleri Horizon'dan okur ve memo ile eşleştirir. `PAYMENT_ADDRESS` yoksa ödeme sistemi kapalıdır ve herkes süresiz kullanır.

**E-posta doğrulama ve e-posta uyarıları:** SMTP ayarlıysa yeni hesaplar, contract eklemeden ve ödeme yapmadan önce e-postalarına gelen bağlantıyı açar; deneme süresi doğrulamayla başlar. Bildirimler sayfasında "E-posta" kanalı da çıkar; uyarılar yalnızca hesabın kendi doğrulanmış adresine gider.

**Site, iletişim ve yasal sayfalar:** Giriş yapmamış ziyaretçiler ana sayfada özellikleri ve fiyatları görür. `/contact` iletişim formu mesajları yöneticilere e-postayla gider ve Yönetim sekmesinde listelenir. `/terms`, `/privacy` (KVKK aydınlatma metni) ve `/refunds` sayfaları `.env` dosyasındaki `OPERATOR_NAME`, `OPERATOR_EMAIL`, `OPERATOR_ADDRESS`, `OPERATOR_COUNTRY` bilgileriyle doldurulur. **Bu metinler iyi bir başlangıçtır ama hukuki danışmanlık değildir; ödeme almaya başlamadan önce bir avukata kontrol ettirin.**

**Yayına alma (HTTPS):** `deploy/` klasörü Nöbetçi'yi Caddy arkasında çalıştırır; sertifikayı Caddy kendisi alır ve yeniler. Alan adınızı sunucuya yönlendirin, `deploy/.env.production.example` dosyasını `deploy/.env.production` olarak kopyalayıp doldurun ve `docker compose -f deploy/docker-compose.yml up -d --build` komutunu çalıştırın. Ayrıntılar yukarıdaki "Production deployment" bölümünde.

**Yedekleme ve kesinti e-postaları:** Veritabanı varsayılan olarak günde bir kez yedeklenir, son 7 yedek saklanır (`BACKUP_INTERVAL_HOURS`, `BACKUP_KEEP`). İzleme durursa ve yeniden başlarsa ya da yedek alınamazsa `ADMIN_EMAILS` adreslerine e-posta gider. Yedekleri düzenli olarak sunucu dışına kopyalayın.

**Henüz olmayanlar:** kartla ödeme, otomatik yenileme, ekip hesapları, olay yayınlamayan güncellemeleri yakalama.
