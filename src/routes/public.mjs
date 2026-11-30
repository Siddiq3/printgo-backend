// Customer upload page API (no login). Customer scans the shop QR → /s/<slug>.
import { readJson, str, json, badRequest, oneOf, HttpError, phone as phoneField } from '../lib/http.mjs';
import { newId, newJobCode } from '../lib/crypto.mjs';
import { quoteJob, ALLOWED_CONTENT_TYPES, MAX_FILE_BYTES } from '../lib/pricing.mjs';
import { buildUpiLink } from '../lib/upi.mjs';
import { publicPlans } from '../lib/plans.mjs';
import { nowIso } from '../lib/time.mjs';
import { uploadUrl, headFile, fileKey } from '../lib/files.mjs';
import { loadShop, loadShopBySlug, publicShopView, shopPricing, shopSettings, allowedPaperSizes } from '../services/shops.mjs';
import { STATUS, loadJob, insertJob, publicJobView, queueJob, transition, notifyJob } from '../services/jobs.mjs';

export const plans = () => json(200, { plans: publicPlans() });

export async function getShop(c) {
  return json(200, { shop: publicShopView(await loadShopBySlug(c.env, c.params.slug)) });
}

function ensureOpen(shop) {
  const view = publicShopView(shop);
  if (!view.open) {
    throw new HttpError(403, 'shop_closed', view.closedReason === 'closed' ? 'This shop is not taking online orders right now' : 'This shop is not available right now');
  }
  return view;
}

/** Price preview while the customer picks options (nothing saved). */
export async function quote(c) {
  const shop = await loadShopBySlug(c.env, c.params.slug);
  const body = await readJson(c.req);
  return json(200, { quote: quoteJob(body.files, shopPricing(shop), allowedPaperSizes(shop)) });
}

/**
 * Create an order and get upload links.
 * body: { customerName, customerPhone?, files: [{ name, contentType, size, pageCount, pageRange, copies, color, duplex, paperSize, orientation }] }
 */
export async function createJob(c) {
  const { env } = c;
  const shop = await loadShopBySlug(env, c.params.slug);
  ensureOpen(shop);
  const body = await readJson(c.req);
  const customerName = str(body.customerName, 'customerName', { min: 1, max: 60 });
  const customerPhone = phoneField(body.customerPhone, 'customerPhone', { optional: true });
  const q = quoteJob(body.files, shopPricing(shop), allowedPaperSizes(shop));
  const id = newId();

  const files = body.files.map((raw, index) => {
    const size = Number(raw.size);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_FILE_BYTES) {
      throw badRequest('file_too_large', `Each file must be under ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB`);
    }
    const priced = q.items[index];
    return {
      index,
      name: str(raw.name, 'file name', { max: 150 }),
      size,
      key: fileKey(shop.id, id, index, ALLOWED_CONTENT_TYPES[priced.contentType]),
      ...priced,
    };
  });

  const job = await insertJob(env, {
    id,
    code: newJobCode(),
    shop,
    customerName,
    customerPhone,
    files,
    quote: q,
    ip: c.req.headers.get('cf-connecting-ip'),
  });

  const uploads = await Promise.all(
    files.map(async (f) => ({
      index: f.index,
      method: 'PUT',
      url: await uploadUrl(env, c.origin, f.key, f.contentType, f.size),
      headers: { 'content-type': f.contentType },
    })),
  );
  return json(201, { job: publicJobView(job), uploads });
}

function upiFor(job, shop) {
  if (job.payment?.method !== 'upi' || !shop.upiId || job.totalPaise <= 0) return null;
  return {
    link: buildUpiLink({
      vpa: shop.upiId,
      payeeName: shop.payeeName || shop.name,
      amountPaise: job.totalPaise,
      note: `Print ${job.code}`,
      ref: `PG${job.code}${job.id.slice(0, 8)}`,
    }),
    upiId: shop.upiId,
    payeeName: shop.payeeName || shop.name,
    amountPaise: job.totalPaise,
  };
}

/** Upload finished, customer chose how to pay. body: { paymentMethod: 'upi' | 'counter' } */
export async function submitJob(c) {
  const { env } = c;
  const body = await readJson(c.req);
  const job = await loadJob(env, c.params.id);
  const shop = await loadShop(env, job.shopId);
  const view = ensureOpen(shop);
  const method = oneOf(body.paymentMethod, 'paymentMethod', ['upi', 'counter']);
  if (!view.paymentMethods.includes(method)) throw badRequest('payment_method_unavailable', 'This payment option is not available at this shop');

  if (job.status !== STATUS.UPLOADING) return json(200, { job: publicJobView(job), upi: upiFor(job, shop) });

  for (const f of job.files) {
    const head = await headFile(env, f.key);
    if (!head) throw badRequest('upload_incomplete', `"${f.name}" has not finished uploading`);
    if (head.size > MAX_FILE_BYTES || Math.abs(head.size - f.size) > 1024) {
      throw badRequest('upload_mismatch', `"${f.name}" does not match the uploaded file, please upload again`);
    }
  }

  const next = method === 'upi' ? STATUS.AWAITING_PAYMENT : STATUS.AWAITING_APPROVAL;
  const updated = await transition(env, job, [STATUS.UPLOADING], next, {
    by: 'customer',
    set: { payment: { method, status: 'pending' }, submittedAt: nowIso() },
  });
  await notifyJob(env, updated);
  return json(200, { job: publicJobView(updated), upi: upiFor(updated, shop) });
}

/** Customer says they've paid by UPI. body: { utr?: "last 4+ digits" } */
export async function markPaid(c) {
  const { env } = c;
  const body = await readJson(c.req);
  const job = await loadJob(env, c.params.id);
  const shop = await loadShop(env, job.shopId);
  const settings = shopSettings(shop);
  if (job.status !== STATUS.AWAITING_PAYMENT) return json(200, { job: publicJobView(job) });

  const utr = body.utr === undefined || body.utr === '' ? undefined : String(body.utr).replace(/\D/g, '');
  if (settings.requireUtr && (!utr || utr.length < 4)) throw badRequest('utr_required', 'Enter the last 4 digits of your UPI reference number');
  if (utr && (utr.length < 4 || utr.length > 12)) throw badRequest('invalid_utr', 'UPI reference must be 4-12 digits');
  const payment = { method: 'upi', status: 'claimed', claimedAt: nowIso(), utr };

  if (settings.autoPrint) {
    try {
      const queued = await queueJob(env, job, shop, { by: 'customer', from: [STATUS.AWAITING_PAYMENT], set: { payment } });
      return json(200, { job: publicJobView(queued) });
    } catch (err) {
      // plan expired / daily limit: fall back to manual approval so the order isn't lost
      if (!(err instanceof HttpError) || ![402, 429].includes(err.status)) throw err;
    }
  }
  const updated = await transition(env, job, [STATUS.AWAITING_PAYMENT], STATUS.AWAITING_APPROVAL, { by: 'customer', set: { payment } });
  await notifyJob(env, updated);
  return json(200, { job: publicJobView(updated) });
}

export async function cancelJob(c) {
  const job = await loadJob(c.env, c.params.id);
  const updated = await transition(c.env, job, [STATUS.UPLOADING, STATUS.AWAITING_PAYMENT], STATUS.CANCELLED, { by: 'customer' });
  await notifyJob(c.env, updated);
  return json(200, { job: publicJobView(updated) });
}

export async function getJob(c) {
  const job = await loadJob(c.env, c.params.id);
  const shop = await loadShop(c.env, job.shopId);
  return json(200, {
    job: publicJobView(job),
    shop: { name: shop.name, slug: shop.slug },
    upi: job.status === STATUS.AWAITING_PAYMENT ? upiFor(job, shop) : null,
  });
}
