// Print job state machine.
//
//   uploading ──submit(upi)──▶ awaiting_payment ──"I've paid"──▶ awaiting_approval ─┐
//            └─submit(counter)──────────────────────────────▶ awaiting_approval ──┤ owner approves / autoPrint
//                                                                                  ▼
//   queued ──agent claims──▶ printing ──▶ done | failed (owner can retry ▶ queued)
//   open states ──owner──▶ rejected ;  uploading/awaiting_payment ──customer──▶ cancelled
import { HttpError, conflict, notFound } from '../lib/http.mjs';
import { jobFromRow, jobSet, placeholders, changes } from '../lib/db.mjs';
import { activePlan } from '../lib/plans.mjs';
import { istDate, nowIso } from '../lib/time.mjs';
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

export async function loadJob(env, jobId) {
  const job = jobFromRow(await env.DB.prepare('SELECT * FROM jobs WHERE id = ?').bind(jobId).first());
  if (!job) throw notFound('Order');
  return job;
}

export async function loadShopJob(env, shopId, jobId) {
  const job = await loadJob(env, jobId);
  if (job.shopId !== shopId) throw notFound('Order');
  return job;
}

const historyEntry = (status, by, note) => ({ status, by, at: nowIso(), ...(note ? { note } : {}) });
const addHistory = (job, status, by, note) => [...(job.history || []), historyEntry(status, by, note)].slice(-30);

/** Move a job to `to` only if it is currently in one of `from`; returns the updated job or throws 409. */
export async function transition(env, job, from, to, { by, note, set = {} } = {}) {
  const { sql, values } = jobSet({ ...set, status: to, updatedAt: nowIso(), history: addHistory(job, to, by, note) });
  const res = await env.DB.prepare(`UPDATE jobs SET ${sql} WHERE id = ? AND status IN (${placeholders(from.length)})`)
    .bind(...values, job.id, ...from)
    .run();
  if (!changes(res)) {
    const current = await loadJob(env, job.id);
    throw conflict('invalid_state', `Order is no longer in a state that allows this (current: ${current.status})`);
  }
  return loadJob(env, job.id);
}

/**
 * Release a job to the printer. Checks the plan and the daily page limit and counts
 * the pages in one D1 transaction, then notifies the shop's PCs.
 */
export async function queueJob(env, job, shop, { by, from, set = {} }) {
  const plan = activePlan(shop.plan);
  if (!plan) throw new HttpError(402, 'plan_expired', 'Your PrintGo plan has expired. Renew to keep printing.');
  const countUsage = !job.usageCounted;
  if (countUsage && plan.dailyPages !== null && job.totalPages > plan.dailyPages) {
    throw new HttpError(429, 'daily_limit_reached', `This order (${job.totalPages} pages) is above your plan's ${plan.dailyPages} pages/day limit.`);
  }

  const now = nowIso();
  const day = istDate();
  const { sql, values } = jobSet({
    ...set,
    status: 'queued',
    updatedAt: now,
    queuedAt: now,
    usageCounted: true,
    history: addHistory(job, 'queued', by),
  });

  let where = `id = ? AND status IN (${placeholders(from.length)})`;
  const whereValues = [job.id, ...from];
  if (countUsage && plan.dailyPages !== null) {
    where += ' AND COALESCE((SELECT pages FROM usage WHERE shop_id = ? AND day = ?), 0) + ? <= ?';
    whereValues.push(shop.id, day, job.totalPages, plan.dailyPages);
  }
  const statements = [env.DB.prepare(`UPDATE jobs SET ${sql} WHERE ${where}`).bind(...values, ...whereValues)];
  if (countUsage) {
    // changes() = rows touched by the UPDATE above, inside the same transaction
    statements.push(
      env.DB.prepare(
        `INSERT INTO usage (shop_id, day, pages) SELECT ?, ?, ? WHERE changes() = 1
         ON CONFLICT (shop_id, day) DO UPDATE SET pages = pages + excluded.pages`,
      ).bind(shop.id, day, job.totalPages),
    );
  }
  const [updated] = await env.DB.batch(statements);

  if (!changes(updated)) {
    const current = await loadJob(env, job.id);
    if (from.includes(current.status) && countUsage) {
      throw new HttpError(429, 'daily_limit_reached', `Daily limit of ${plan.dailyPages} pages reached. Upgrade your plan or try tomorrow.`);
    }
    throw conflict('invalid_state', `Order is no longer in a state that allows this (current: ${current.status})`);
  }

  const queued = await loadJob(env, job.id);
  await notifyJob(env, queued);
  return queued;
}

/** Tell PCs and owner panels about a job change. */
export async function notifyJob(env, job) {
  const view = ownerJobView(job);
  if (job.status === STATUS.QUEUED) await pushToShop(env, job.shopId, 'job.queued', view, ['agent']);
  await pushToShop(env, job.shopId, 'job.updated', view, ['owner']);
}

export async function insertJob(env, { id, code, shop, customerName, customerPhone, files, quote, ip }) {
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO jobs (id, shop_id, code, status, customer_name, customer_phone, files, total_pages, total_sheets,
      total_paise, payment, usage_counted, history, client_ip, created_at, updated_at)
     VALUES (?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      shop.id,
      code,
      customerName,
      customerPhone ?? null,
      JSON.stringify(files),
      quote.totalPages,
      quote.totalSheets,
      quote.totalPaise,
      JSON.stringify({ method: null, status: 'pending' }),
      JSON.stringify([historyEntry('uploading', 'customer')]),
      ip ?? null,
      now,
      now,
    )
    .run();
  return loadJob(env, id);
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
