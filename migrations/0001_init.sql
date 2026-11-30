-- PrintGo D1 schema. Apply with: npx wrangler d1 migrations apply printgo --remote
-- JSON columns are stored as TEXT.

CREATE TABLE shops (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  slug          TEXT NOT NULL UNIQUE,
  owner_name    TEXT,
  email         TEXT NOT NULL UNIQUE,
  phone         TEXT,
  address       TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  shop_key      TEXT NOT NULL UNIQUE,
  upi_id        TEXT NOT NULL DEFAULT '',
  payee_name    TEXT,
  pricing       TEXT NOT NULL,
  settings      TEXT NOT NULL,
  printers      TEXT NOT NULL,
  plan          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE agents (
  id           TEXT PRIMARY KEY,
  shop_id      TEXT NOT NULL,
  device_name  TEXT,
  version      TEXT,
  token_hash   TEXT NOT NULL UNIQUE,
  printers     TEXT NOT NULL DEFAULT '[]',
  created_at   TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE INDEX agents_shop ON agents (shop_id);

CREATE TABLE jobs (
  id             TEXT PRIMARY KEY,
  shop_id        TEXT NOT NULL,
  code           TEXT NOT NULL,
  status         TEXT NOT NULL,
  customer_name  TEXT,
  customer_phone TEXT,
  files          TEXT NOT NULL,
  total_pages    INTEGER NOT NULL,
  total_sheets   INTEGER NOT NULL,
  total_paise    INTEGER NOT NULL,
  payment        TEXT NOT NULL,
  usage_counted  INTEGER NOT NULL DEFAULT 0,
  history        TEXT NOT NULL,
  agent_id       TEXT,
  printer        TEXT,
  error          TEXT,
  reject_reason  TEXT,
  actual_pages   INTEGER,
  page_mismatch  INTEGER,
  client_ip      TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  submitted_at   TEXT,
  queued_at      TEXT,
  claimed_at     TEXT,
  completed_at   TEXT
);
CREATE INDEX jobs_shop_created ON jobs (shop_id, created_at);
CREATE INDEX jobs_shop_status ON jobs (shop_id, status);

-- pages printed per shop per IST day (daily plan limit)
CREATE TABLE usage (
  shop_id TEXT NOT NULL,
  day     TEXT NOT NULL,
  pages   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (shop_id, day)
);

CREATE TABLE sub_orders (
  id              TEXT PRIMARY KEY,
  shop_id         TEXT NOT NULL,
  plan_id         TEXT NOT NULL,
  amount_paise    INTEGER NOT NULL,
  status          TEXT NOT NULL,
  cf_order_id     TEXT,
  created_at      TEXT NOT NULL,
  paid_at         TEXT,
  plan_expires_at TEXT
);
CREATE INDEX sub_orders_shop ON sub_orders (shop_id, created_at);

CREATE TABLE rate_limits (
  key        TEXT PRIMARY KEY,
  count      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
