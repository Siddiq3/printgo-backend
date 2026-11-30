// Print job state machine.
//
//   uploading ──submit──▶ awaiting_payment (UPI) ──customer "I've paid"──▶ awaiting_approval ─┐
//            └─submit──▶ awaiting_approval (pay at counter) ───────────────────────────────┤
//                                                    owner approves / autoPrint ──────────▶ queued
//   queued ──agent claims──▶ printing ──▶ done | failed (owner can retry ▶ queued)
//   any open state ──owner──▶ rejected ;  uploading/awaiting_payment ──customer──▶ cancelled
import { get, keys, update, transact, isConditionFailure, TABLE } from '../lib/db.mjs';
import { HttpError, conflict, notFound } from '../lib/http.mjs';
import { activePlan } from '../lib/plans.mjs';
import { istDate, nowIso, ttlInDays } from '../lib/time.mjs';
import { pushToShop } from '../lib/push.mjs';

export const STATUS = {
  UPLOADING: 'uploading',
  AWAITING_PAYMENT: 'awaiting_payment',
  AWAITING_APPROVAL: 'awaiting_approval',
  QUEUED: 'queued',
  PRINTING: 'printing',
  DONE: 'done',
  FAILED: 'failed',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
};

export const OPEN_STATUSES = [STATUS.AWAITING_PAYMENT, STATUS.AWAITING_APPROVAL, STATUS.QUEUED, STATUS.PRINTING, STATUS.FAILED];

export const JOB_TTL_DAYS = 90; // job history kept for dashboard/earnings

export async function loadJob(jobId) {
  const job = await get(keys.job(jobId), { consistent: true });
  if (!job) throw notFound('Order');
  return job;
}

export async function loadShopJob(shopId, jobId) {
  const job = await loadJob(jobId);
  if (job.shopId !== shopId) throw notFound('Order');
  return job;
}

function historyEntry(status, by, note) {
  return { status, by, at: nowIso(), ...(note ? { note } : {}) };
}

/**
 * Move a job to a new status only if it is currently in one of `from`.
 * Returns the updated job or throws 409.
 */
export async function transition(job, from, to, { by, note, set = {} } = {}) {
  const values = {};
  from.forEach((s, i) => (values[`:f${i}`] = s));
  try {
    return await update(keys.job(job.id), {
      set: {
        status: to,
        updatedAt: nowIso(),
        history: [...(job.history || []), historyEntry(to, by, note)].slice(-30),
        ...set,
      },
      condition: `#st IN (${from.map((_, i) => `:f${i}`).join(', ')})`,
      names: { '#st': 'status' },
      values,
    });
  } catch (err) {
    if (isConditionFailure(err)) {
      throw conflict('invalid_state', `Order is no longer in a state that allows this (current: ${job.status})`);
    }
    throw err;
  }
}

/**
 * Release a job to the printer: checks the plan and the daily page limit
 * atomically, then notifies the shop's agent(s).
 */
export async function queueJob(job, shop, { by, from, set = {} }) {
  const plan = activePlan(shop.plan);
  if (!plan) throw new HttpError(402, 'plan_expired', 'Your PrintGo plan has expired. Renew to keep printing.');

  const now = nowIso();
  const values = { ':q': STATUS.QUEUED, ':now': now };
  from.forEach((s, i) => (values[`:f${i}`] = s));
  const setExtra = Object.entries(set);
  setExtra.forEach(([, v], i) => (values[`:x${i}`] = v));
  values[':hist'] = [...(job.history || []), historyEntry(STATUS.QUEUED, by)].slice(-30);
  const names = { '#st': 'status', '#u': 'updatedAt', '#h': 'history', '#uc': 'usageCounted', '#qa': 'queuedAt' };
  setExtra.forEach(([k], i) => (names[`#x${i}`] = k));

  const jobUpdate = {
    Key: keys.job(job.id),
    UpdateExpression:
      'SET #st = :q, #u = :now, #h = :hist, #uc = :true, #qa = :now' +
      setExtra.map((_, i) => `, #x${i} = :x${i}`).join(''),
    ConditionExpression: `#st IN (${from.map((_, i) => `:f${i}`).join(', ')})`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: { ...values, ':true': true },
  };

  const items = [];
  const countUsage = !job.usageCounted;
  if (countUsage) {
    const usageValues = { ':n': job.totalPages, ':ttl': ttlInDays(40) };
    let condition;
    if (plan.dailyPages !== null) {
      if (job.totalPages > plan.dailyPages) {
        throw new HttpError(429, 'daily_limit_reached', `This order (${job.totalPages} pages) is above your plan's ${plan.dailyPages} pages/day limit.`);
      }
      usageValues[':cap'] = plan.dailyPages - job.totalPages;
      condition = 'attribute_not_exists(#p) OR #p <= :cap';
    }
    items.push({
      update: {
        Key: keys.usage(shop.id, istDate()),
        UpdateExpression: 'ADD #p :n SET #ttl = if_not_exists(#ttl, :ttl)',
        ConditionExpression: condition,
        ExpressionAttributeNames: { '#p': 'pages', '#ttl': 'ttl' },
        ExpressionAttributeValues: usageValues,
      },
    });
  }
  items.push({ update: jobUpdate });

  try {
    await transact(items);
  } catch (err) {
    if (err?.name === 'TransactionCanceledException') {
      const reasons = err.CancellationReasons || [];
      if (countUsage && reasons[0]?.Code === 'ConditionalCheckFailed') {
        throw new HttpError(429, 'daily_limit_reached', `Daily limit of ${plan.dailyPages} pages reached. Upgrade your plan or try tomorrow.`);
      }
      if (reasons[reasons.length - 1]?.Code === 'ConditionalCheckFailed') {
        throw conflict('invalid_state', `Order is no longer in a state that allows this (current: ${job.status})`);
      }
    }
    throw err;
  }

  const queued = await loadJob(job.id);
  await notifyJob(queued);
  return queued;
}

/** Tell agents + admin panels about a job change. */
export async function notifyJob(job) {
  const view = ownerJobView(job);
  if (job.status === STATUS.QUEUED) {
    await pushToShop(job.shopId, 'job.queued', view, ['agent']);
  }
  await pushToShop(job.shopId, 'job.updated', view, ['owner']);
}

export function newJobItem({ id, code, shop, customerName, customerPhone, files, quote, ip }) {
  const createdAt = nowIso();
  return {
    ...keys.job(id),
    GSI1PK: `SHOP#${shop.id}#JOBS`,
    GSI1SK: `${createdAt}#${id}`,
    type: 'job',
    id,
    code,
    shopId: shop.id,
    customerName,
    customerPhone,
    files,
    totalPages: quote.totalPages,
    totalSheets: quote.totalSheets,
    totalPaise: quote.totalPaise,
    status: STATUS.UPLOADING,
    payment: { method: null, status: 'pending' },
    usageCounted: false,
    history: [historyEntry(STATUS.UPLOADING, 'customer')],
    createdAt,
    updatedAt: createdAt,
    clientIp: ip,
    ttl: ttlInDays(JOB_TTL_DAYS),
  };
}

const fileView = (f) => ({
  name: f.name,
  contentType: f.contentType,
  size: f.size,
  pageCount: f.pageCount,
  pageRange: f.pageRange,
  selectedPages: f.selectedPages,
  copies: f.copies,
  color: f.color,
  duplex: f.duplex,
  paperSize: f.paperSize,
  orientation: f.orientation,
  sides: f.sides,
  sheets: f.sheets,
  amountPaise: f.amountPaise,
});

/** Customer-facing view (status page). */
export function publicJobView(job) {
  return {
    id: job.id,
    code: job.code,
    status: job.status,
    files: (job.files || []).map(fileView),
    totalPages: job.totalPages,
    totalPaise: job.totalPaise,
    payment: { method: job.payment?.method, status: job.payment?.status },
    rejectReason: job.status === STATUS.REJECTED ? job.rejectReason || null : undefined,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/** Owner / agent view. */
export function ownerJobView(job) {
  return {
    ...publicJobView(job),
    customerName: job.customerName,
    customerPhone: job.customerPhone,
    totalSheets: job.totalSheets,
    payment: job.payment,
    printer: job.printer || null,
    agentId: job.agentId || null,
    error: job.error || null,
    actualPages: job.actualPages ?? null,
    rejectReason: job.rejectReason || null,
    history: job.history || [],
    queuedAt: job.queuedAt || null,
    completedAt: job.completedAt || null,
  };
}

export { TABLE };
