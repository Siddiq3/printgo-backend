// Windows print agent API. Pair once with the 6-digit shop key, then use
// "Authorization: Agent pga_..." on every call.
import { parseBody, str, json, badRequest, HttpError, int } from '../lib/http.mjs';
import { get, keys, update, queryAll, transact, isConditionFailure } from '../lib/db.mjs';
import { newId, newAgentToken, sha256 } from '../lib/crypto.mjs';
import { activePlan, planSummary } from '../lib/plans.mjs';
import { downloadUrl, deleteFile } from '../lib/storage.mjs';
import { istDayStartIso, nowIso, ttlInDays } from '../lib/time.mjs';
import { pushToShop } from '../lib/push.mjs';
import { requireAgent } from '../services/auth.mjs';
import { loadShop, shopSettings } from '../services/shops.mjs';
import { STATUS, loadShopJob, ownerJobView, transition, notifyJob } from '../services/jobs.mjs';

const PAIR_ATTEMPTS_PER_HOUR = 20;

async function limitPairAttempts(ip) {
  const hour = new Date().toISOString().slice(0, 13);
  try {
    await update(
      { PK: `RATE#pair#${ip || 'unknown'}`, SK: hour },
      {
        add: { attempts: 1 },
        set: { ttl: ttlInDays(1) },
        condition: 'attribute_not_exists(attempts) OR attempts < :max',
        values: { ':max': PAIR_ATTEMPTS_PER_HOUR },
      },
    );
  } catch (err) {
    if (isConditionFailure(err)) throw new HttpError(429, 'too_many_attempts', 'Too many pairing attempts. Try again in an hour.');
    throw err;
  }
}

/** body: { shopKey: "123456", deviceName: "COUNTER-PC", version: "1.0.0" } */
export async function pair(event) {
  const body = parseBody(event);
  await limitPairAttempts(event.requestContext?.http?.sourceIp);
  const shopKey = String(body.shopKey || '').replace(/\D/g, '');
  if (shopKey.length !== 6) throw badRequest('invalid_shop_key', 'Enter the 6-digit shop key from your admin panel');
  const deviceName = str(body.deviceName, 'deviceName', { max: 80, optional: true }) || 'Shop PC';

  const lookup = await get(keys.shopKey(shopKey));
  if (!lookup) throw new HttpError(401, 'invalid_shop_key', 'Shop key not found. Check it in your admin panel.');
  const shop = await loadShop(lookup.shopId);

  const agentId = newId();
  const token = newAgentToken();
  const tokenHash = sha256(token);
  const now = nowIso();
  await transact([
    {
      put: {
        item: {
          ...keys.agent(shop.id, agentId),
          type: 'agent',
          agentId,
          shopId: shop.id,
          deviceName,
          version: body.version ? String(body.version).slice(0, 20) : null,
          tokenHash,
          printers: [],
          createdAt: now,
          lastSeenAt: now,
        },
      },
    },
    { put: { item: { ...keys.agentToken(tokenHash), shopId: shop.id, agentId } } },
  ]);
  await pushToShop(shop.id, 'agent.paired', { agentId, deviceName }, ['owner']);

  return json(201, {
    agentId,
    token, // store securely on the PC (Windows Credential Manager / DPAPI); shown only once
    shop: { id: shop.id, name: shop.name },
    wsUrl: process.env.WS_ENDPOINT?.replace(/^https/, 'wss'),
  });
}

/** Agent config: shop, plan, printer choices, settings. */
export async function me(event) {
  const { shopId, agentId } = await requireAgent(event);
  const shop = await loadShop(shopId);
  return json(200, {
    agentId,
    shop: { id: shop.id, name: shop.name, slug: shop.slug },
    plan: planSummary(shop.plan),
    printers: shop.printers || { enabled: [], bw: null, color: null },
    settings: shopSettings(shop),
  });
}

/**
 * Report printers installed on this PC.
 * body: { printers: [{ name, isDefault, color, duplex, paperSizes: ["A4","A3"] }], version }
 */
export async function reportPrinters(event) {
  const { shopId, agentId } = await requireAgent(event);
  const body = parseBody(event);
  if (!Array.isArray(body.printers)) throw badRequest('invalid_printers', 'printers must be a list');
  const printers = body.printers.slice(0, 30).map((p) => ({
    name: str(p.name, 'printer name', { max: 120 }),
    isDefault: Boolean(p.isDefault),
    color: p.color === undefined ? null : Boolean(p.color),
    duplex: p.duplex === undefined ? null : Boolean(p.duplex),
    paperSizes: Array.isArray(p.paperSizes) ? p.paperSizes.slice(0, 20).map(String) : [],
  }));
  await update(keys.agent(shopId, agentId), {
    set: { printers, lastSeenAt: nowIso(), version: body.version ? String(body.version).slice(0, 20) : undefined },
    condition: 'attribute_exists(PK)',
  });

  // First printer ever reported: enable it automatically so the shop can start printing.
  const shop = await loadShop(shopId);
  const plan = activePlan(shop.plan);
  if (plan && printers.length && !(shop.printers?.enabled || []).length) {
    const first = printers.find((p) => p.isDefault) || printers[0];
    const auto = { enabled: [first.name], bw: first.name, color: first.name };
    await update(keys.shop(shopId), { set: { printers: auto } });
  }
  await pushToShop(shopId, 'agent.printers', { agentId, printers }, ['owner']);
  return json(200, { ok: true });
}

export async function heartbeat(event) {
  const { shopId, agentId } = await requireAgent(event);
  const body = parseBody(event);
  await update(keys.agent(shopId, agentId), {
    set: { lastSeenAt: nowIso(), version: body.version ? String(body.version).slice(0, 20) : undefined },
    condition: 'attribute_exists(PK)',
  });
  return json(200, { ok: true, serverTime: nowIso() });
}

/**
 * Jobs waiting for this shop's printer (call on startup / reconnect; live
 * jobs also arrive over WebSocket as "job.queued"). Oldest first.
 * Also returns jobs this agent claimed but never finished (crash recovery).
 */
export async function pendingJobs(event) {
  const { shopId, agentId } = await requireAgent(event);
  const jobs = await queryAll({
    index: 'GSI1',
    pk: `SHOP#${shopId}#JOBS`,
    skBetween: [istDayStartIso(7), '~'],
    filter: '#st = :q OR (#st = :p AND agentId = :a)',
    names: { '#st': 'status' },
    values: { ':q': STATUS.QUEUED, ':p': STATUS.PRINTING, ':a': agentId },
  });
  jobs.sort((a, b) => String(a.queuedAt || a.createdAt).localeCompare(String(b.queuedAt || b.createdAt)));
  return json(200, { jobs: jobs.map(ownerJobView) });
}

/**
 * Lock a job for printing and get download links.
 * body: { printer?: "HP LaserJet" }  — only one agent can claim a job.
 */
export async function claimJob(event, { id }) {
  const { shopId, agentId } = await requireAgent(event);
  const body = parseBody(event);
  const job = await loadShopJob(shopId, id);
  const shop = await loadShop(shopId);
  if (!activePlan(shop.plan)) throw new HttpError(402, 'plan_expired', 'PrintGo plan expired');

  let claimed;
  if (job.status === STATUS.PRINTING && job.agentId === agentId) {
    claimed = job; // re-claim after agent restart
  } else {
    claimed = await transition(job, [STATUS.QUEUED], STATUS.PRINTING, {
      by: 'agent',
      set: { agentId, printer: body.printer ? String(body.printer).slice(0, 120) : null, claimedAt: nowIso() },
    });
    await notifyJob(claimed);
  }

  const files = await Promise.all(
    claimed.files.map(async (f) => ({
      index: f.index,
      name: f.name,
      contentType: f.contentType,
      size: f.size,
      downloadUrl: await downloadUrl(f.key, f.name),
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

/** body: { actualPages?: number } — files are deleted from S3 right away. */
export async function completeJob(event, { id }) {
  const { shopId, agentId } = await requireAgent(event);
  const body = parseBody(event);
  const job = await loadShopJob(shopId, id);
  if (job.agentId !== agentId) throw new HttpError(409, 'not_your_job', 'This job is being printed by another PC');
  const actualPages = int(body.actualPages, 'actualPages', { min: 0, max: 100000, optional: true });
  const mismatch = actualPages !== undefined && actualPages !== job.totalPages;
  const updated = await transition(job, [STATUS.PRINTING], STATUS.DONE, {
    by: 'agent',
    note: mismatch ? `Printed ${actualPages} pages, order said ${job.totalPages}` : undefined,
    set: { completedAt: nowIso(), actualPages, pageMismatch: mismatch || undefined },
  });
  await Promise.allSettled(job.files.map((f) => deleteFile(f.key)));
  await notifyJob(updated);
  return json(200, { job: ownerJobView(updated) });
}

/** body: { error: "Printer out of paper" } */
export async function failJob(event, { id }) {
  const { shopId, agentId } = await requireAgent(event);
  const body = parseBody(event);
  const job = await loadShopJob(shopId, id);
  if (job.agentId !== agentId) throw new HttpError(409, 'not_your_job', 'This job is being printed by another PC');
  const error = str(body.error, 'error', { max: 300, optional: true }) || 'Print failed';
  const updated = await transition(job, [STATUS.PRINTING], STATUS.FAILED, { by: 'agent', note: error, set: { error } });
  await notifyJob(updated);
  return json(200, { job: ownerJobView(updated) });
}
