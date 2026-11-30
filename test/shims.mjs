// In-memory stand-ins for Cloudflare bindings so the Worker runs under `node --test`.
//   D1  → node:sqlite (same SQLite engine D1 uses), schema from migrations/
//   R2  → Map
//   HUB → records pushes instead of sending WebSocket messages
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const conv = (values) => values.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

class Stmt {
  constructor(db, sql, values = []) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }
  bind(...values) {
    return new Stmt(this.db, this.sql, values);
  }
  _exec() {
    const s = this.db.prepare(this.sql);
    if (/^\s*select/i.test(this.sql)) return { results: s.all(...conv(this.values)).map((r) => ({ ...r })), success: true, meta: {} };
    const r = s.run(...conv(this.values));
    return { success: true, meta: { changes: Number(r.changes) } };
  }
  async first() {
    const row = this.db.prepare(this.sql).get(...conv(this.values));
    return row ? { ...row } : null;
  }
  async all() {
    return this._exec();
  }
  async run() {
    return this._exec();
  }
}

export class D1Shim {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../migrations');
    for (const f of fs.readdirSync(dir).sort()) this.db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  async batch(statements) {
    this.db.exec('BEGIN');
    try {
      const out = statements.map((s) => s._exec());
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

export class R2Shim {
  constructor() {
    this.objects = new Map();
  }
  async put(key, body, opts = {}) {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    this.objects.set(key, { bytes, httpMetadata: opts.httpMetadata || {}, uploaded: new Date() });
  }
  async get(key) {
    const o = this.objects.get(key);
    return o ? { body: o.bytes, size: o.bytes.length, httpMetadata: o.httpMetadata } : null;
  }
  async head(key) {
    const o = this.objects.get(key);
    return o ? { size: o.bytes.length, httpMetadata: o.httpMetadata } : null;
  }
  async delete(keys) {
    for (const k of [].concat(keys)) this.objects.delete(k);
  }
  async list({ prefix = '' } = {}) {
    const objects = [...this.objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, uploaded: o.uploaded }));
    return { objects, truncated: false };
  }
}

export class HubShim {
  constructor() {
    this.pushes = [];
  }
  idFromName(name) {
    return name;
  }
  get(shopId) {
    return {
      fetch: async (url, init) => {
        if (String(url).endsWith('/push')) this.pushes.push({ shopId, ...JSON.parse(init.body) });
        return new Response('{"sent":0}');
      },
    };
  }
}

export function makeEnv(overrides = {}) {
  return {
    DB: new D1Shim(),
    FILES: new R2Shim(),
    HUB: new HubShim(),
    JWT_SECRET: 'test-secret-'.padEnd(40, 'x'),
    WEB_APP_URL: 'https://printgo.test',
    CASHFREE_ENV: 'sandbox',
    CASHFREE_CLIENT_ID: 'cf_id',
    CASHFREE_CLIENT_SECRET: 'cf_secret',
    FILE_RETENTION_HOURS: '24',
    JOB_RETENTION_DAYS: '90',
    ...overrides,
  };
}
