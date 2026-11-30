# printgo-backend

API for **PrintGo**, a QR upload-and-print SaaS for Xerox / print shops. A customer scans the shop's QR code, uploads a PDF or photo, picks options and pays by UPI or at the counter. The file then prints on the shop's PC through the Windows agent.

Runs on **Cloudflare Workers**:

| Piece | Cloudflare product | Why |
|---|---|---|
| REST API | Workers | 10M requests/month in the $5 plan |
| Database | D1 (SQLite) | shops, PCs, orders, usage, billing |
| Customer files | R2 | **no download (egress) fees**, unlike S3 |
| Live updates | Durable Objects (one per shop) | WebSockets to the shop PC and owner panel; pings answered for free while idle |
| Cleanup | Cron trigger (hourly) | deletes customer files after 24 h, old orders after 90 days |

| Repo | What it is |
|---|---|
| `printgo-backend` | this repo |
| `printgo-web` | landing + pricing, customer page `/s/<slug>`, shop panel `/admin` |
| `printgo-agent` | Windows tray app that pairs with a 6-digit shop key and prints jobs |

## Payments

- **Shops pay PrintGo** for plans through **Cashfree** (checkout + webhook).
- **Customers pay the shop directly**: UPI to the shop's own UPI ID (a `upi://pay` link with amount and order code filled in) or at the counter, with no gateway and no fees. Direct UPI can't be verified automatically, so the customer taps "I've paid" and the owner taps **Approve**. Shops can turn on `settings.autoPrint` to skip the approval.

## Plans

| Plan | Price | Validity | Pages/day | Printers | Paper |
|---|---|---|---|---|---|
| Free trial (on signup) | ₹0 | 14 days | 100 | 1 | A4 |
| Basic | ₹149 | 30 days | 100 | 1 | A4 |
| Pro | ₹299 | 30 days | 500 | 3 | A4, A3 |
| Unlimited | ₹399 | 30 days | unlimited | 5 | all |
| Unlimited Yearly | ₹1,999 | 365 days | unlimited | 5 | all |

Edit them in `src/lib/plans.mjs`. Pages are printed sides including copies, counted per IST day. The daily limit is checked and counted in one D1 transaction, so two approvals at once can't go over it.

## Order lifecycle

```
uploading ──submit(upi)────▶ awaiting_payment ──"I've paid"──▶ awaiting_approval ──owner approves──▶ queued
          └─submit(counter)─────────────────────────────────▶ awaiting_approval        (or autoPrint)
queued ──PC claims──▶ printing ──▶ done            (files deleted right away)
                               └─▶ failed ──owner retry──▶ queued   (pages not counted twice)
```

## Deploy (about 10 minutes)

You need a Cloudflare account with the **Workers Paid plan ($5/month)**, which Durable Objects require, and Node 22.

```bash
npm install
npx wrangler login

# 1. database: copy the database_id it prints into wrangler.toml
npx wrangler d1 create printgo
npm run db:migrate

# 2. file storage
npx wrangler r2 bucket create printgo-files

# 3. secrets
npx wrangler secret put JWT_SECRET               # any random 40+ characters (e.g. openssl rand -hex 32)
npx wrangler secret put CASHFREE_CLIENT_ID
npx wrangler secret put CASHFREE_CLIENT_SECRET

# 4. set WEB_APP_URL (and CASHFREE_ENV=production when live) in wrangler.toml, then
npm run deploy
```

Wrangler prints the API address, e.g. `https://printgo-api.<you>.workers.dev`. Then:

- **printgo-web** `config.js`: set `apiUrl` to that address and `wsUrl` to the same address with `wss://` and `/ws` on the end.
- **printgo-agent**: set the repo variable `PRINTGO_API_URL` to that address.
- **Cashfree dashboard → Webhooks**: add `https://<api address>/webhooks/cashfree`.
- Optional: add a custom domain such as `api.printgo.in` under Workers → Settings → Domains.

## API

JSON in and out. Errors look like `{ "error": "code", "message": "..." }`. Money is in **paise**.

### Public / customer (no auth)
| Method | Path | Notes |
|---|---|---|
| GET | `/plans` | |
| GET | `/public/shops/:slug` | name, open/closed, paper sizes, pricing, payment methods |
| POST | `/public/shops/:slug/quote` | `{ files: [FileOptions] }` → price preview |
| POST | `/public/shops/:slug/jobs` | `{ customerName, customerPhone?, files }` → `{ job, uploads: [{ url, method: "PUT", headers }] }` |
| PUT | `/files/:token` | upload the file to the signed link (30 min, exact type and size) |
| POST | `/public/jobs/:id/submit` | `{ paymentMethod: "upi" \| "counter" }` → `{ job, upi: { link, upiId, amountPaise } }` |
| POST | `/public/jobs/:id/paid` | `{ utr? }` |
| POST | `/public/jobs/:id/cancel` | before payment |
| GET | `/public/jobs/:id` | status page |

`FileOptions`: `{ contentType: "application/pdf"|"image/jpeg"|"image/png", pageCount, pageRange: "1-3,5", copies, color: "bw"|"color", duplex, paperSize: "A4"|"A3"|"Letter"|"Legal", orientation }`.

### Owner (`Authorization: Bearer <token>`)
`POST /auth/signup`, `POST /auth/login`, `GET|PATCH /owner/shop`, `POST /owner/shop/rotate-key`, `POST /owner/password`, `GET /owner/agents`, `DELETE /owner/agents/:id`, `PUT /owner/printers`, `GET /owner/jobs?status=&cursor=`, `GET /owner/jobs/:id`, `POST /owner/jobs/:id/approve|reject|retry`, `GET /owner/stats?days=`, `GET /owner/subscription`, `POST /owner/subscription/checkout|verify`, and `POST /webhooks/cashfree` for Cashfree.

### Agent (`Authorization: Agent <token>`)
`POST /agent/pair` `{ shopKey, deviceName, version }` → `{ agentId, token, shop, wsUrl }` (20 tries/hour per IP), `GET /agent/me`, `POST /agent/printers`, `POST /agent/heartbeat`, `GET /agent/jobs`, `POST /agent/jobs/:id/claim` (returns signed `downloadUrl`s valid 15 min), `POST /agent/jobs/:id/complete`, `POST /agent/jobs/:id/fail`.

### Live updates
`wss://<api address>/ws?token=<owner JWT or agent token>`. Send `{"action":"ping"}` every few minutes. Events arrive as `{ type, data, at }`: `job.queued` (PCs), `job.updated` (owner panels), `job.cancelled`, `printers.updated`, `plan.updated`, `agent.paired`, `agent.printers`, `agent.revoked`.

## Tests

```bash
npm test
```

Runs unit tests plus a full end-to-end flow through the Worker: signup → order → upload → UPI → approve → PC claims, downloads and prints → stats → Cashfree webhook → cleanup. D1 runs on Node's built-in SQLite and R2/Durable Objects are in-memory (`test/shims.mjs`). CI also bundles the Worker with `wrangler deploy --dry-run`.

## Layout

```
wrangler.toml              bindings: D1, R2, Durable Object, cron
migrations/0001_init.sql   database schema
src/index.mjs              routes, /ws, /files, cron cleanup, ShopHub Durable Object
src/routes/                auth, owner, public (customer), agent, subscription (Cashfree)
src/services/              auth, shops, jobs (state machine + daily limit)
src/lib/                   http, crypto (Web Crypto), plans, pricing, upi, cashfree, db, files, push, time
test/                      unit + end-to-end tests
```
