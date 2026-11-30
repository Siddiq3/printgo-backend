# printgo-backend

Backend for **PrintGo**, a QR upload-and-print SaaS for Xerox / print shops.
A customer scans the shop's QR code, uploads a PDF or photo, picks options, pays by UPI or at the counter, and the file prints automatically on the shop's PC through the Windows agent.

Built on AWS serverless (SAM): **Lambda (Node 20) + API Gateway HTTP API + WebSocket API + DynamoDB + S3**.

| Repo | What it is |
|---|---|
| `printgo-backend` | this repo: REST API, WebSocket, jobs, plans, billing |
| `printgo-web` | landing + pricing, customer upload page `/s/<slug>`, shop admin panel |
| `printgo-agent` | Windows tray app that pairs with a 6-digit shop key and prints jobs |

## Payments

- **Shops pay PrintGo** for plans through **Cashfree** (checkout + webhook).
- **Customers pay the shop directly**: UPI to the shop's own UPI ID (a `upi://pay` link with amount and order code filled in) or cash/UPI at the counter. No gateway, no fees.
  Because direct UPI can't be verified automatically, the customer taps **"I've paid"** (optionally entering the last 4 digits of the UTR) and the owner taps **Approve** after seeing the money arrive. Shops that prefer speed can turn on `settings.autoPrint`, which prints as soon as the customer taps "I've paid".

## Plans

| Plan | Price | Validity | Pages/day | Printers | Paper |
|---|---|---|---|---|---|
| Free trial (on signup) | ₹0 | 14 days | 100 | 1 | A4 |
| Basic | ₹149 | 30 days | 100 | 1 | A4 |
| Pro | ₹299 | 30 days | 500 | 3 | A4, A3 |
| Unlimited | ₹399 | 30 days | unlimited | 5 | all |
| Unlimited Yearly | ₹1,999 | 365 days | unlimited | 5 | all |

Edit them in `src/lib/plans.mjs`. "Pages" means printed sides including copies, counted per IST day. Renewing the same plan extends it from the current expiry date. Switching plans carries over the value of the unused days.

## Order (job) lifecycle

```
uploading ──submit(upi)────▶ awaiting_payment ──"I've paid"──▶ awaiting_approval ──owner approves──▶ queued
          └─submit(counter)─────────────────────────────────▶ awaiting_approval        (or autoPrint)
queued ──agent claims──▶ printing ──▶ done            (files deleted from S3 immediately)
                                  └─▶ failed ──owner retry──▶ queued   (pages not counted twice)
owner can reject any open order; the customer can cancel before paying.
```

The daily page limit is checked atomically when a job is queued. Customer files are also deleted by an S3 lifecycle rule after `UploadRetentionDays` (default 1). Job history is kept for 90 days for the dashboard.

## API

Base URL is the `ApiUrl` stack output. JSON in and out. Errors look like `{ "error": "code", "message": "..." }`. Money is always in **paise**.

### Public / customer (no auth)
| Method | Path | Notes |
|---|---|---|
| GET | `/plans` | plans for the pricing page |
| GET | `/public/shops/:slug` | shop name, open/closed, paper sizes, pricing, payment methods |
| POST | `/public/shops/:slug/quote` | `{ files: [FileOptions] }` → price preview |
| POST | `/public/shops/:slug/jobs` | `{ customerName, customerPhone?, files: [FileOptions + name, size] }` → `{ job, uploads: [{ url, method: "PUT", headers }] }` |
| POST | `/public/jobs/:id/submit` | after uploading to S3: `{ paymentMethod: "upi" \| "counter" }` → `{ job, upi: { link, upiId, amountPaise } }` |
| POST | `/public/jobs/:id/paid` | `{ utr? }` customer says they've paid |
| POST | `/public/jobs/:id/cancel` | before payment |
| GET | `/public/jobs/:id` | status page (poll every few seconds) |

`FileOptions`: `{ contentType: "application/pdf"|"image/jpeg"|"image/png", pageCount, pageRange: "1-3,5", copies, color: "bw"|"color", duplex, paperSize: "A4"|"A3"|"Letter"|"Legal", orientation }`. The web app reads `pageCount` in the browser with pdf.js, and the agent reports actual pages after printing.

### Owner (`Authorization: Bearer <token>`)
| Method | Path | Notes |
|---|---|---|
| POST | `/auth/signup` | `{ shopName, ownerName, email, phone, password, address?, slug? }` → `{ token, shop }` (starts the 14-day trial) |
| POST | `/auth/login` | `{ email, password }` |
| GET / PATCH | `/owner/shop` | profile, `upiId`, `payeeName`, `pricing`, `settings` (`acceptingOrders`, `acceptUpi`, `acceptCounter`, `autoPrint`, `requireUtr`) |
| POST | `/owner/shop/rotate-key` | new 6-digit agent key |
| POST | `/owner/password` | `{ currentPassword, newPassword }` |
| GET | `/owner/agents` / DELETE `/owner/agents/:id` | paired PCs, online status, printers |
| PUT | `/owner/printers` | `{ enabled: [names], bw, color }` (limited by plan) |
| GET | `/owner/jobs?status=awaiting_approval,queued&cursor=` | newest first |
| GET | `/owner/jobs/:id` | |
| POST | `/owner/jobs/:id/approve` \| `/reject` `{reason}` \| `/retry` | |
| GET | `/owner/stats?days=7` | totals, per-day, today's usage (7/30/90 days by plan) |
| GET | `/owner/subscription` | plan + orders |
| POST | `/owner/subscription/checkout` | `{ planId }` → `{ orderId, paymentSessionId, mode }` → open Cashfree JS checkout |
| POST | `/owner/subscription/verify` | `{ orderId }` after the redirect back to `/admin/billing?order_id=` |

### Agent (`Authorization: Agent <token>`)
| Method | Path | Notes |
|---|---|---|
| POST | `/agent/pair` | `{ shopKey, deviceName, version }` → `{ agentId, token, shop, wsUrl }` (token shown once; limited to 20 tries/hour per IP) |
| GET | `/agent/me` | shop, plan, printer choices, settings |
| POST | `/agent/printers` | `{ printers: [{ name, isDefault, color, duplex, paperSizes }] }`. The first printer reported is enabled automatically. |
| POST | `/agent/heartbeat` | every ~60 s |
| GET | `/agent/jobs` | queued jobs, oldest first (on start and on reconnect) |
| POST | `/agent/jobs/:id/claim` | `{ printer }` → job + presigned `downloadUrl`s + print options |
| POST | `/agent/jobs/:id/complete` | `{ actualPages }` |
| POST | `/agent/jobs/:id/fail` | `{ error }` |

### WebSocket
Connect to `WsUrl?token=<owner JWT or agent token>`. Send `{"action":"ping"}` every ~5 minutes, because API Gateway drops idle sockets after 10.
Server events: `{ type, data, at }` where `type` is one of `job.queued` (agents), `job.updated` (admin panels), `job.cancelled`, `printers.updated`, `plan.updated`, `agent.paired`, `agent.printers`, `agent.revoked`.

## Deploy

Prerequisites: AWS CLI configured, [SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html), Node 20+.

```bash
npm install
npm test
sam build
sam deploy --guided   # first time; answers are saved to samconfig.toml
```

Parameters:
- `JwtSecret`: 32+ random characters (`openssl rand -hex 32`)
- `CashfreeClientId` / `CashfreeClientSecret`: from the Cashfree dashboard
- `CashfreeEnv`: `sandbox` while testing, then `production`
- `WebAppUrl`: where `printgo-web` is hosted, e.g. `https://printgo.in`
- `Stage`: `dev` or `prod`

After deploying, copy the `CashfreeWebhookUrl` output into Cashfree → Developers → Webhooks.

## Project layout

```
template.yaml            SAM stack: table, bucket, HTTP API, WebSocket API, 2 functions
src/http.mjs             REST entry + route table
src/ws.mjs               WebSocket entry
src/routes/              auth, owner, public (customer), agent, subscription (Cashfree)
src/services/            auth (JWT/agent token), shops, jobs (state machine + daily limit)
src/lib/                 http helpers, crypto, plans, pricing, upi, cashfree, db, storage, push, time
test/                    unit tests (node --test)
```
