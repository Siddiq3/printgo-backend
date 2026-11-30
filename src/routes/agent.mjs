// Windows print agent API. Pair once with the 6-digit shop key, then send
// "Authorization: Agent pga_..." on every call.
import { readJson, str, json, badRequest, HttpError, int } from '../lib/http.mjs';
import { jobFromRow } from '../lib/db.mjs';
import { newId, newAgentToken, sha256 } from '../lib/crypto.mjs';
import { activePlan, planSummary } from '../lib/plans.mjs';
import { downloadUrl, deleteFiles } from '../lib/files.mjs';
import { istDayStartIso, nowIso } from '../lib/time.mjs';
import { pushToShop } from '../lib/push.mjs';
import { requireAgent } from '../services/auth.mjs';
import { loadShop, shopSettings } from '../services/shops.mjs';
import { STATUS, loadShopJob, ownerJobView, transition, notifyJob } from '../services/jobs.mjs';

const PAIR_ATTEMPTS_PER_HOUR = 20;

async function limitPairAttempts(env, ip) {
  const key = `pair:${ip || 'unknown'}:${new Date().toISOString().slice(0, 13)}`;
  const res = await env.DB.prepare(
    `INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET count = count + 1 WHERE count < ?`,
  )
    .bind(key, Date.now() + 2 * 3600 * 1000, PAIR_ATTEMPTS_PER_HOUR)
    .run();
  if (!res.meta?.changes) throw new HttpError(429, 'too_many_attempts', 'Too many pairing attempts. Try again in an hour.');
}

const touch = (env, agentId, version) =>
  env.DB.prepare('UPDATE agents SET last_seen_at = ?, version = COALESCE(?, version) WHERE id = ?')
    .bind(nowIso(), version ? String(version).slice(0, 20) : null, agentId)
    .run();

/** body: { shopKey: "123456", deviceName: "COUNTER-PC", version: "1.0.0" } */
export async function pair(c) {
  const { env } = c;
  const body = await readJson(c.req);
  await limitPairAttempts(env, c.req.headers.get('cf-connecting-ip'));
  const shopKey = String(body.shopKey || '').replace(/\D/g, '');
  if (shopKey.length !== 6) throw badRequest('invalid_shop_key', 'Enter the 6-digit shop key from your admin panel');
  const deviceName = str(body.deviceName, 'deviceName', { max: 80, optional: true }) || 'Shop PC';

  const row = await env.DB.prepare('SELECT id, name FROM shops WHERE shop_key = ?').bind(shopKey).first();
  if (!row) throw new HttpError(401, 'invalid_shop_key', 'Shop key not found. Check it in your admin panel.');

  const agentId = newId();
  const token = newAgentToken();
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO agents (id, shop_id, device_name, version, token_hash, printers, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, '[]', ?, ?)`,
  )
    .bind(agentId, row.id, deviceName, body.version ? String(body.version).slice(0, 20) : null, await sha256(token), now, now)
    .run();
  await pushToShop(env, row.id, 'agent.paired', { agentId, deviceName }, ['owner']);

  return json(201, {
    agentId,
    token, // shown once; the agent stores it encrypted (DPAPI)
    shop: { id: row.id, name: row.name },
    wsUrl: `${c.origin.replace(/^http/, 'ws')}/ws`,
  });
}

export async function me(c) {
  const { shopId, agentId } = await requireAgent(c);
  const shop = await loadShop(c.env, shopId);
  return json(200, {
    agentId,
    shop: { id: shop.id, name: shop.name, slug: shop.slug },
    plan: planSummary(shop.plan),
    printers: shop.printers || { enabled: [], bw: null, color: null },
    settings: shopSettings(shop),
  });
}

/** body: { printers: [{ name, isDefault, color, duplex, paperSizes }], version } */
export async function reportPrinters(c) {
  const { env } = c;
  const { shopId, agentId } = await requireAgent(c);
  const body = await readJson(c.req);
  if (!Array.isArray(body.printers)) throw badRequest('invalid_printers', 'printers must be a list');
  const printers = body.printers.slice(0, 30).map((p) => ({
    name: str(p.name, 'printer name', { max: 120 }),
    isDefault: Boolean(p.isDefault),
    color: p.color === undefined || p.color === null ? null : Boolean(p.color),
    duplex: p.duplex === undefined || p.duplex === null ? null : Boolean(p.duplex),
    paperSizes: Array.isArray(p.paperSizes) ? p.paperSizes.slice(0, 20).map(String) : [],
  }));
  await env.DB.prepare('UPDATE agents SET printers = ?, last_seen_at = ?, version = COALESCE(?, version) WHERE id = ?')
    .bind(JSON.stringify(printers), nowIso(), body.version ? String(body.version).slice(0, 20) : null, agentId)
    .run();

  // first printer ever reported: enable it so the shop can print straight away
  const shop = await loadShop(env, shopId);
  if (activePlan(shop.plan) && printers.length && !(shop.printers?.enabled || []).length) {
    const first = printers.find((p) => p.isDefault) || printers[0];
    await env.DB.prepare('UPDATE shops SET printers = ? WHERE id = ?')
      .bind(JSON.stringify({ enabled: [first.name], bw: first.name, color: first.name }), shopId)
      .run();
  }
  await pushToShop(env, shopId, 'agent.printers', { agentId, printers }, ['owner']);
  return json(200, { ok: true });
}

export async function heartbeat(c) {
  const { agentId } = await requireAgent(c);
  const body = await readJson(c.req);
  await touch(c.env, agentId, body.version);
  return json(200, { ok: true, serverTime: nowIso() });
}

/** Queued jobs (oldest first) plus jobs this PC claimed but never finished. */
export async function pendingJobs(c) {
  const { shopId, agentId } = await requireAgent(c);
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM jobs WHERE shop_id = ? AND created_at >= ?
       AND (status = 'queued' OR (status = 'printing' AND agent_id = ?))
     ORDER BY COALESCE(queued_at, created_at) LIMIT 50`,
  )
    .bind(shopId, istDayStartIso(7), agentId)
    .all();
  await touch(c.env, agentId);
  return json(200, { jobs: results.map(jobFromRow).map(ownerJobView) });
}

/** Lock a job for printing and get download links. body: { printer? } */
export async function claimJob(c) {
  const { env } = c;
  const { shopId, agentId } = await requireAgent(c);
  const body = await readJson(c.req);
  const job = await loadShopJob(env, shopId, c.params.id);
  const shop = await loadShop(env, shopId);
  if (!activePlan(shop.plan)) throw new HttpError(402, 'plan_expired', 'PrintGo plan expired');

  let claimed = job;
  if (!(job.status === STATUS.PRINTING && job.agentId === agentId)) {
    claimed = await transition(env, job, [STATUS.QUEUED], STATUS.PRINTING, {
      by: 'agent',
      set: { agentId, printer: body.printer ? String(body.printer).slice(0, 120) : null, claimedAt: nowIso() },
    });
    await notifyJob(env, claimed);
  }

  const files = await Promise.all(
    claimed.files.map(async (f) => ({
      index: f.index,
      name: f.name,
      contentType: f.contentType,
      size: f.size,
      downloadUrl: await downloadUrl(env, c.origin, f.key, f.name),
      print: {
        pageCount: f.pageCount,
        pageRange: f.pageRange,
        copies: f.copies,
        color: f.color,
        duplex: f.duplex,
        paperSize: f.paperSize,
        orientation: f.orientation,
      },
    })),
  );
  return json(200, { job: ownerJobView(claimed), files, printers: shop.printers || null });
}

/** body: { actualPages? } — files are deleted from storage right away. */
export async function completeJob(c) {
  const { env } = c;
  const { shopId, agentId } = await requireAgent(c);
  const body = await readJson(c.req);
  const job = await loadShopJob(env, shopId, c.params.id);
  if (job.agentId !== agentId) throw new HttpError(409, 'not_your_job', 'This job is being printed by another PC');
  const actualPages = int(body.actualPages, 'actualPages', { min: 0, max: 100000, optional: true });
  const mismatch = actualPages !== undefined && actualPages !== job.totalPages;
  const updated = await transition(env, job, [STATUS.PRINTING], STATUS.DONE, {
    by: 'agent',
    note: mismatch ? `Printed ${actualPages} pages, order said ${job.totalPages}` : undefined,
    set: { completedAt: nowIso(), actualPages, pageMismatch: mismatch },
  });
  await deleteFiles(env, job.files.map((f) => f.key)).catch(() => {});
  await notifyJob(env, updated);
  return json(200, { job: ownerJobView(updated) });
}

/** body: { error: "Printer out of paper" } */
export async function failJob(c) {
  const { env } = c;
  const { shopId, agentId } = await requireAgent(c);
  const body = await readJson(c.req);
  const job = await loadShopJob(env, shopId, c.params.id);
  if (job.agentId !== agentId) throw new HttpError(409, 'not_your_job', 'This job is being printed by another PC');
  const error = str(body.error, 'error', { max: 300, optional: true }) || 'Print failed';
  const updated = await transition(env, job, [STATUS.PRINTING], STATUS.FAILED, { by: 'agent', note: error, set: { error } });
  await notifyJob(env, updated);
  return json(200, { job: ownerJobView(updated) });
}
