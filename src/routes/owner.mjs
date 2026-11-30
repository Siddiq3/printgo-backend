// Shop owner panel API (requires owner JWT).
import { readJson, str, json, badRequest, int, HttpError, phone as phoneField } from '../lib/http.mjs';
import { agentFromRow, jobFromRow, placeholders } from '../lib/db.mjs';
import { newShopKey, hashPassword, verifyPassword } from '../lib/crypto.mjs';
import { activePlan } from '../lib/plans.mjs';
import { sanitizePricing } from '../lib/pricing.mjs';
import { isValidVpa } from '../lib/upi.mjs';
import { istDate, istDayStartIso, nowIso } from '../lib/time.mjs';
import { deleteFiles } from '../lib/files.mjs';
import { pushToShop } from '../lib/push.mjs';
import { requireOwner } from '../services/auth.mjs';
import { loadShop, ownerShopView, shopSettings, DEFAULT_SETTINGS } from '../services/shops.mjs';
import { STATUS, loadShopJob, ownerJobView, queueJob, transition, notifyJob } from '../services/jobs.mjs';

const todayUsage = async (env, shopId) =>
  (await env.DB.prepare('SELECT pages FROM usage WHERE shop_id = ? AND day = ?').bind(shopId, istDate()).first())?.pages || 0;

// ---------- shop profile & settings ----------

export async function getShop(c) {
  const { shopId } = await requireOwner(c);
  const shop = await loadShop(c.env, shopId);
  const plan = activePlan(shop.plan);
  return json(200, {
    shop: ownerShopView(c.env, shop),
    today: { pages: await todayUsage(c.env, shopId), limit: plan ? plan.dailyPages : 0 },
  });
}

export async function updateShop(c) {
  const { env } = c;
  const { shopId } = await requireOwner(c);
  const body = await readJson(c.req);
  const shop = await loadShop(env, shopId);
  const set = {};

  if (body.name !== undefined) set.name = str(body.name, 'name', { min: 2, max: 80 });
  if (body.ownerName !== undefined) set.owner_name = str(body.ownerName, 'ownerName', { min: 2, max: 80 });
  if (body.phone !== undefined) set.phone = phoneField(body.phone);
  if (body.address !== undefined) set.address = str(body.address, 'address', { max: 200, optional: true }) || '';
  if (body.payeeName !== undefined) set.payee_name = str(body.payeeName, 'payeeName', { min: 2, max: 50 });
  if (body.upiId !== undefined) {
    const upi = String(body.upiId || '').trim();
    if (upi && !isValidVpa(upi)) throw badRequest('invalid_upi', 'Enter a valid UPI ID, e.g. shopname@okaxis');
    set.upi_id = upi;
  }
  if (body.pricing !== undefined) set.pricing = JSON.stringify(sanitizePricing(body.pricing));
  if (body.settings !== undefined) {
    if (typeof body.settings !== 'object' || body.settings === null) throw badRequest('invalid_settings', 'settings must be an object');
    const next = { ...shopSettings(shop) };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (body.settings[key] !== undefined) next[key] = Boolean(body.settings[key]);
    }
    set.settings = JSON.stringify(next);
  }
  set.updated_at = nowIso();

  const cols = Object.keys(set);
  await env.DB.prepare(`UPDATE shops SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .bind(...cols.map((k) => set[k]), shopId)
    .run();
  return json(200, { shop: ownerShopView(env, await loadShop(env, shopId)) });
}

export async function changePassword(c) {
  const { shopId } = await requireOwner(c);
  const body = await readJson(c.req);
  const current = str(body.currentPassword, 'currentPassword', { max: 128 });
  const next = str(body.newPassword, 'newPassword', { min: 8, max: 128 });
  const shop = await loadShop(c.env, shopId);
  if (!(await verifyPassword(current, shop.passwordHash))) throw new HttpError(400, 'wrong_password', 'Current password is wrong');
  await c.env.DB.prepare('UPDATE shops SET password_hash = ?, updated_at = ? WHERE id = ?').bind(await hashPassword(next), nowIso(), shopId).run();
  return json(200, { ok: true });
}

/** New 6-digit key for pairing PCs. Already-paired PCs keep working. */
export async function rotateShopKey(c) {
  const { shopId } = await requireOwner(c);
  for (let attempt = 0; attempt < 5; attempt++) {
    const shopKey = newShopKey();
    try {
      await c.env.DB.prepare('UPDATE shops SET shop_key = ?, updated_at = ? WHERE id = ?').bind(shopKey, nowIso(), shopId).run();
      return json(200, { shopKey });
    } catch (err) {
      if (!/UNIQUE/i.test(String(err?.message))) throw err;
    }
  }
  throw badRequest('rotate_failed', 'Please try again');
}

// ---------- agents & printers ----------

const ONLINE_WINDOW_MS = 2.5 * 60 * 1000;

async function listAgentsRaw(env, shopId) {
  const { results } = await env.DB.prepare('SELECT * FROM agents WHERE shop_id = ? ORDER BY created_at').bind(shopId).all();
  return results.map(agentFromRow);
}

function agentView(a) {
  return {
    id: a.agentId,
    deviceName: a.deviceName,
    version: a.version || null,
    printers: a.printers || [],
    lastSeenAt: a.lastSeenAt || null,
    online: Boolean(a.lastSeenAt && Date.now() - new Date(a.lastSeenAt).getTime() < ONLINE_WINDOW_MS),
    pairedAt: a.createdAt,
  };
}

export async function listAgents(c) {
  const { shopId } = await requireOwner(c);
  return json(200, { agents: (await listAgentsRaw(c.env, shopId)).map(agentView) });
}

export async function removeAgent(c) {
  const { shopId } = await requireOwner(c);
  const id = c.params.id;
  await c.env.DB.prepare('DELETE FROM agents WHERE id = ? AND shop_id = ?').bind(id, shopId).run();
  await pushToShop(c.env, shopId, 'agent.revoked', { agentId: id }, ['agent']);
  return json(200, { ok: true });
}

/** body: { enabled: ["HP LaserJet"], bw: "HP LaserJet", color: "Epson L3250" } */
export async function setPrinters(c) {
  const { env } = c;
  const { shopId } = await requireOwner(c);
  const body = await readJson(c.req);
  const shop = await loadShop(env, shopId);
  const plan = activePlan(shop.plan);
  if (!plan) throw new HttpError(402, 'plan_expired', 'Renew your plan to change printers');

  const enabled = Array.isArray(body.enabled) ? [...new Set(body.enabled.map((p) => String(p).trim()).filter(Boolean))] : [];
  if (enabled.length > plan.printers) {
    throw new HttpError(403, 'printer_limit', `Your ${plan.name} plan supports ${plan.printers} printer(s). Upgrade to add more.`);
  }
  const reported = new Set((await listAgentsRaw(env, shopId)).flatMap((a) => (a.printers || []).map((p) => p.name)));
  const unknown = enabled.filter((p) => !reported.has(p));
  if (unknown.length) throw badRequest('unknown_printer', `Printer not found on any connected PC: ${unknown.join(', ')}`);

  const pick = (v) => (v && enabled.includes(v) ? v : enabled[0] || null);
  const printers = { enabled, bw: pick(body.bw), color: pick(body.color) };
  await env.DB.prepare('UPDATE shops SET printers = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(printers), nowIso(), shopId).run();
  await pushToShop(env, shopId, 'printers.updated', printers, ['agent']);
  return json(200, { printers });
}

// ---------- jobs ----------

export async function listJobs(c) {
  const { shopId } = await requireOwner(c);
  const qs = c.url.searchParams;
  const limit = int(qs.get('limit') || undefined, 'limit', { min: 1, max: 100, optional: true }) || 30;
  const statuses = qs.get('status') ? qs.get('status').split(',').filter((s) => Object.values(STATUS).includes(s)) : [];

  let sql = "SELECT * FROM jobs WHERE shop_id = ? AND status <> 'uploading'";
  const values = [shopId];
  if (statuses.length) {
    sql += ` AND status IN (${placeholders(statuses.length)})`;
    values.push(...statuses);
  }
  const cursor = qs.get('cursor');
  if (cursor) {
    const [at, id] = atob(cursor).split('|');
    sql += ' AND (created_at < ? OR (created_at = ? AND id < ?))';
    values.push(at, at, id);
  }
  sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
  values.push(limit + 1);

  const { results } = await c.env.DB.prepare(sql).bind(...values).all();
  const rows = results.slice(0, limit).map(jobFromRow);
  const next = results.length > limit ? btoa(`${rows.at(-1).createdAt}|${rows.at(-1).id}`) : null;
  return json(200, { jobs: rows.map(ownerJobView), cursor: next });
}

export async function getJob(c) {
  const { shopId } = await requireOwner(c);
  return json(200, { job: ownerJobView(await loadShopJob(c.env, shopId, c.params.id)) });
}

/** Owner confirms payment (UPI received / cash collected) → job goes to the printer. */
export async function approveJob(c) {
  const { shopId } = await requireOwner(c);
  const shop = await loadShop(c.env, shopId);
  const job = await loadShopJob(c.env, shopId, c.params.id);
  const queued = await queueJob(c.env, job, shop, {
    by: 'owner',
    from: [STATUS.AWAITING_APPROVAL, STATUS.AWAITING_PAYMENT],
    set: {
      payment: { ...(job.payment || {}), method: job.payment?.method || 'upi', status: 'confirmed', confirmedAt: nowIso() },
    },
  });
  return json(200, { job: ownerJobView(queued) });
}

export async function rejectJob(c) {
  const { shopId } = await requireOwner(c);
  const body = await readJson(c.req);
  const reason = str(body.reason, 'reason', { max: 200, optional: true }) || 'Rejected by shop';
  const job = await loadShopJob(c.env, shopId, c.params.id);
  const updated = await transition(
    c.env,
    job,
    [STATUS.UPLOADING, STATUS.AWAITING_PAYMENT, STATUS.AWAITING_APPROVAL, STATUS.QUEUED, STATUS.FAILED],
    STATUS.REJECTED,
    { by: 'owner', note: reason, set: { rejectReason: reason } },
  );
  await deleteFiles(c.env, job.files.map((f) => f.key)).catch(() => {});
  await notifyJob(c.env, updated);
  await pushToShop(c.env, shopId, 'job.cancelled', { id: job.id }, ['agent']);
  return json(200, { job: ownerJobView(updated) });
}

/** Send a failed job to the printer again (pages are not counted twice). */
export async function retryJob(c) {
  const { shopId } = await requireOwner(c);
  const shop = await loadShop(c.env, shopId);
  const job = await loadShopJob(c.env, shopId, c.params.id);
  const queued = await queueJob(c.env, job, shop, { by: 'owner', from: [STATUS.FAILED, STATUS.PRINTING], set: { error: null } });
  return json(200, { job: ownerJobView(queued) });
}

// ---------- dashboard ----------

const STATS_DAYS_BY_DASHBOARD = { basic: 7, detailed: 30, advanced: 90 };

export async function stats(c) {
  const { env } = c;
  const { shopId } = await requireOwner(c);
  const shop = await loadShop(env, shopId);
  const plan = activePlan(shop.plan);
  const maxDays = STATS_DAYS_BY_DASHBOARD[plan?.dashboard || 'basic'];
  const days = Math.min(int(c.url.searchParams.get('days') || undefined, 'days', { min: 1, max: 90, optional: true }) || 7, maxDays);

  const { results } = await env.DB.prepare(
    `SELECT status, created_at, total_pages, total_paise, payment, files FROM jobs
     WHERE shop_id = ? AND created_at >= ? AND status NOT IN ('uploading', 'cancelled')`,
  )
    .bind(shopId, istDayStartIso(days - 1))
    .all();

  const byDay = {};
  for (let d = days - 1; d >= 0; d--) {
    byDay[istDate(Date.now() - d * 86400000)] = { orders: 0, printed: 0, pages: 0, revenuePaise: 0 };
  }
  const totals = { orders: 0, printed: 0, pages: 0, revenuePaise: 0, upiPaise: 0, counterPaise: 0, colorPages: 0, bwPages: 0, rejected: 0, failed: 0 };
  let pending = 0;

  for (const row of results) {
    const bucket = byDay[istDate(new Date(row.created_at).getTime())];
    totals.orders++;
    if (bucket) bucket.orders++;
    if (row.status === STATUS.AWAITING_APPROVAL || row.status === STATUS.AWAITING_PAYMENT) pending++;
    if (row.status === STATUS.REJECTED) totals.rejected++;
    if (row.status === STATUS.FAILED) totals.failed++;
    if (row.status !== STATUS.DONE) continue;
    const payment = JSON.parse(row.payment || '{}');
    totals.printed++;
    totals.pages += row.total_pages;
    totals.revenuePaise += row.total_paise;
    if (payment.method === 'counter') totals.counterPaise += row.total_paise;
    else totals.upiPaise += row.total_paise;
    for (const f of JSON.parse(row.files || '[]')) {
      if (f.color === 'color') totals.colorPages += f.sides;
      else totals.bwPages += f.sides;
    }
    if (bucket) {
      bucket.printed++;
      bucket.pages += row.total_pages;
      bucket.revenuePaise += row.total_paise;
    }
  }

  return json(200, {
    days,
    maxDays,
    dashboard: plan?.dashboard || 'basic',
    totals,
    byDay: Object.entries(byDay).map(([date, v]) => ({ date, ...v })),
    today: { pages: await todayUsage(env, shopId), limit: plan ? plan.dailyPages : 0 },
    pendingApproval: pending,
  });
}

