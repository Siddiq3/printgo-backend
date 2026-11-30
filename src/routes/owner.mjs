// Shop owner admin panel API (requires owner JWT).
import { parseBody, str, json, badRequest, int, HttpError, phone as phoneField } from '../lib/http.mjs';
import { get, keys, update, query, queryAll, transact, del, isConditionFailure } from '../lib/db.mjs';
import { newShopKey, hashPassword, verifyPassword } from '../lib/crypto.mjs';
import { activePlan } from '../lib/plans.mjs';
import { sanitizePricing } from '../lib/pricing.mjs';
import { isValidVpa } from '../lib/upi.mjs';
import { istDate, istDayStartIso, nowIso } from '../lib/time.mjs';
import { deleteFile } from '../lib/storage.mjs';
import { pushToShop } from '../lib/push.mjs';
import { requireOwner } from '../services/auth.mjs';
import { loadShop, ownerShopView, shopSettings, DEFAULT_SETTINGS } from '../services/shops.mjs';
import { STATUS, loadShopJob, ownerJobView, queueJob, transition, notifyJob } from '../services/jobs.mjs';

// ---------- shop profile & settings ----------

export async function getShop(event) {
  const { shopId } = requireOwner(event);
  const shop = await loadShop(shopId);
  const plan = activePlan(shop.plan);
  const usage = await get(keys.usage(shopId, istDate()));
  return json(200, {
    shop: ownerShopView(shop),
    today: { pages: usage?.pages || 0, limit: plan ? plan.dailyPages : 0 },
  });
}

export async function updateShop(event) {
  const { shopId } = requireOwner(event);
  const body = parseBody(event);
  const shop = await loadShop(shopId);
  const set = { updatedAt: nowIso() };

  if (body.name !== undefined) set.name = str(body.name, 'name', { min: 2, max: 80 });
  if (body.ownerName !== undefined) set.ownerName = str(body.ownerName, 'ownerName', { min: 2, max: 80 });
  if (body.phone !== undefined) set.phone = phoneField(body.phone);
  if (body.address !== undefined) set.address = str(body.address, 'address', { max: 200, optional: true }) || '';
  if (body.payeeName !== undefined) set.payeeName = str(body.payeeName, 'payeeName', { min: 2, max: 50 });
  if (body.upiId !== undefined) {
    const upi = String(body.upiId || '').trim();
    if (upi && !isValidVpa(upi)) throw badRequest('invalid_upi', 'Enter a valid UPI ID, e.g. shopname@okaxis');
    set.upiId = upi;
  }
  if (body.pricing !== undefined) set.pricing = sanitizePricing(body.pricing);
  if (body.settings !== undefined) {
    if (typeof body.settings !== 'object' || body.settings === null) throw badRequest('invalid_settings', 'settings must be an object');
    const next = { ...shopSettings(shop) };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (body.settings[key] !== undefined) next[key] = Boolean(body.settings[key]);
    }
    set.settings = next;
  }

  const updated = await update(keys.shop(shopId), { set });
  return json(200, { shop: ownerShopView(updated) });
}

export async function changePassword(event) {
  const { shopId } = requireOwner(event);
  const body = parseBody(event);
  const current = str(body.currentPassword, 'currentPassword', { max: 128 });
  const next = str(body.newPassword, 'newPassword', { min: 8, max: 128 });
  const shop = await loadShop(shopId);
  if (!verifyPassword(current, shop.passwordHash)) throw new HttpError(400, 'wrong_password', 'Current password is wrong');
  await update(keys.shop(shopId), { set: { passwordHash: hashPassword(next), updatedAt: nowIso() } });
  return json(200, { ok: true });
}

/** New 6-digit key for pairing agents. Already-paired agents keep working. */
export async function rotateShopKey(event) {
  const { shopId } = requireOwner(event);
  const shop = await loadShop(shopId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const shopKey = newShopKey();
    try {
      await transact([
        { put: { item: { ...keys.shopKey(shopKey), shopId }, condition: 'attribute_not_exists(PK)' } },
        { del: { key: keys.shopKey(shop.shopKey) } },
        {
          update: {
            Key: keys.shop(shopId),
            UpdateExpression: 'SET shopKey = :k, updatedAt = :u',
            ExpressionAttributeValues: { ':k': shopKey, ':u': nowIso() },
          },
        },
      ]);
      return json(200, { shopKey });
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }
  throw badRequest('rotate_failed', 'Please try again');
}

// ---------- agents & printers ----------

async function listAgentsRaw(shopId) {
  return queryAll({ pk: `SHOP#${shopId}`, skPrefix: 'AGENT#' });
}

const ONLINE_WINDOW_MS = 2 * 60 * 1000;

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

export async function listAgents(event) {
  const { shopId } = requireOwner(event);
  const agents = await listAgentsRaw(shopId);
  return json(200, { agents: agents.map(agentView) });
}

export async function removeAgent(event, { id }) {
  const { shopId } = requireOwner(event);
  const agent = await get(keys.agent(shopId, id));
  if (!agent) return json(200, { ok: true });
  await Promise.all([del(keys.agent(shopId, id)), del(keys.agentToken(agent.tokenHash))]);
  await pushToShop(shopId, 'agent.revoked', { agentId: id }, ['agent']);
  return json(200, { ok: true });
}

/**
 * Choose which printers PrintGo may use (limited by plan) and the default
 * printer for B&W and colour jobs.
 * body: { enabled: ["HP LaserJet", "Epson L3250"], bw: "HP LaserJet", color: "Epson L3250" }
 */
export async function setPrinters(event) {
  const { shopId } = requireOwner(event);
  const body = parseBody(event);
  const shop = await loadShop(shopId);
  const plan = activePlan(shop.plan);
  if (!plan) throw new HttpError(402, 'plan_expired', 'Renew your plan to change printers');

  const enabled = Array.isArray(body.enabled) ? [...new Set(body.enabled.map((p) => String(p).trim()).filter(Boolean))] : [];
  if (enabled.length > plan.printers) {
    throw new HttpError(403, 'printer_limit', `Your ${plan.name} plan supports ${plan.printers} printer(s). Upgrade to add more.`);
  }
  const reported = new Set((await listAgentsRaw(shopId)).flatMap((a) => (a.printers || []).map((p) => p.name)));
  const unknown = enabled.filter((p) => !reported.has(p));
  if (unknown.length) throw badRequest('unknown_printer', `Printer not found on any connected PC: ${unknown.join(', ')}`);

  const pick = (v) => (v && enabled.includes(v) ? v : enabled[0] || null);
  const printers = { enabled, bw: pick(body.bw), color: pick(body.color) };
  await update(keys.shop(shopId), { set: { printers, updatedAt: nowIso() } });
  await pushToShop(shopId, 'printers.updated', printers, ['agent']);
  return json(200, { printers });
}

// ---------- jobs ----------

export async function listJobs(event) {
  const { shopId } = requireOwner(event);
  const qs = event.queryStringParameters || {};
  const limit = int(qs.limit, 'limit', { min: 1, max: 100, optional: true }) || 30;
  const statuses = qs.status ? String(qs.status).split(',').filter((s) => Object.values(STATUS).includes(s)) : [];
  const values = {};
  statuses.forEach((s, i) => (values[`:st${i}`] = s));
  const page = await query({
    index: 'GSI1',
    pk: `SHOP#${shopId}#JOBS`,
    forward: false,
    limit,
    cursor: qs.cursor,
    filter: statuses.length ? `#status IN (${statuses.map((_, i) => `:st${i}`).join(', ')})` : undefined,
    names: statuses.length ? { '#status': 'status' } : undefined,
    values: statuses.length ? values : undefined,
  });
  return json(200, { jobs: page.items.map(ownerJobView), cursor: page.cursor });
}

export async function getJob(event, { id }) {
  const { shopId } = requireOwner(event);
  const job = await loadShopJob(shopId, id);
  return json(200, { job: ownerJobView(job) });
}

/** Owner confirms payment (UPI received / cash collected) → job goes to printer. */
export async function approveJob(event, { id }) {
  const { shopId } = requireOwner(event);
  const shop = await loadShop(shopId);
  const job = await loadShopJob(shopId, id);
  const queued = await queueJob(job, shop, {
    by: 'owner',
    from: [STATUS.AWAITING_APPROVAL, STATUS.AWAITING_PAYMENT],
    set: {
      payment: {
        ...(job.payment || {}),
        method: job.payment?.method || 'upi',
        status: 'confirmed',
        confirmedAt: nowIso(),
      },
    },
  });
  return json(200, { job: ownerJobView(queued) });
}

export async function rejectJob(event, { id }) {
  const { shopId } = requireOwner(event);
  const body = parseBody(event);
  const reason = str(body.reason, 'reason', { max: 200, optional: true }) || 'Rejected by shop';
  const job = await loadShopJob(shopId, id);
  const updated = await transition(
    job,
    [STATUS.UPLOADING, STATUS.AWAITING_PAYMENT, STATUS.AWAITING_APPROVAL, STATUS.QUEUED, STATUS.FAILED],
    STATUS.REJECTED,
    { by: 'owner', note: reason, set: { rejectReason: reason } },
  );
  await Promise.allSettled((job.files || []).map((f) => deleteFile(f.key)));
  await notifyJob(updated);
  await pushToShop(shopId, 'job.cancelled', { id: job.id }, ['agent']);
  return json(200, { job: ownerJobView(updated) });
}

/** Send a failed job to the printer again (does not count pages twice). */
export async function retryJob(event, { id }) {
  const { shopId } = requireOwner(event);
  const shop = await loadShop(shopId);
  const job = await loadShopJob(shopId, id);
  const queued = await queueJob(job, shop, { by: 'owner', from: [STATUS.FAILED, STATUS.PRINTING], set: { error: null } });
  return json(200, { job: ownerJobView(queued) });
}

// ---------- dashboard ----------

const STATS_DAYS_BY_DASHBOARD = { basic: 7, detailed: 30, advanced: 90 };

export async function stats(event) {
  const { shopId } = requireOwner(event);
  const shop = await loadShop(shopId);
  const plan = activePlan(shop.plan);
  const maxDays = STATS_DAYS_BY_DASHBOARD[plan?.dashboard || 'basic'];
  const qs = event.queryStringParameters || {};
  const days = Math.min(int(qs.days, 'days', { min: 1, max: 90, optional: true }) || 7, maxDays);

  const jobs = await queryAll({
    index: 'GSI1',
    pk: `SHOP#${shopId}#JOBS`,
    skBetween: [istDayStartIso(days - 1), '~'],
  });

  const byDay = {};
  for (let d = days - 1; d >= 0; d--) {
    byDay[istDate(Date.now() - d * 86400000)] = { orders: 0, printed: 0, pages: 0, revenuePaise: 0 };
  }
  const totals = { orders: 0, printed: 0, pages: 0, revenuePaise: 0, upiPaise: 0, counterPaise: 0, colorPages: 0, bwPages: 0, rejected: 0, failed: 0 };

  for (const job of jobs) {
    const day = istDate(new Date(job.createdAt).getTime());
    const bucket = byDay[day];
    if (job.status === STATUS.UPLOADING || job.status === STATUS.CANCELLED) continue;
    totals.orders++;
    if (bucket) bucket.orders++;
    if (job.status === STATUS.REJECTED) totals.rejected++;
    if (job.status === STATUS.FAILED) totals.failed++;
    if (job.status === STATUS.DONE) {
      totals.printed++;
      totals.pages += job.totalPages;
      totals.revenuePaise += job.totalPaise;
      if (job.payment?.method === 'counter') totals.counterPaise += job.totalPaise;
      else totals.upiPaise += job.totalPaise;
      for (const f of job.files || []) {
        if (f.color === 'color') totals.colorPages += f.sides;
        else totals.bwPages += f.sides;
      }
      if (bucket) {
        bucket.printed++;
        bucket.pages += job.totalPages;
        bucket.revenuePaise += job.totalPaise;
      }
    }
  }

  const usage = await get(keys.usage(shopId, istDate()));
  const pending = jobs.filter((j) => [STATUS.AWAITING_APPROVAL, STATUS.AWAITING_PAYMENT].includes(j.status)).length;

  return json(200, {
    days,
    maxDays,
    dashboard: plan?.dashboard || 'basic',
    totals,
    byDay: Object.entries(byDay).map(([date, v]) => ({ date, ...v })),
    today: { pages: usage?.pages || 0, limit: plan ? plan.dailyPages : 0 },
    pendingApproval: pending,
  });
}
