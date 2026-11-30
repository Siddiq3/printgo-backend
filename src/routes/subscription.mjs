// Shops buy / renew PrintGo plans through Cashfree.
import crypto from 'node:crypto';
import { parseBody, json, badRequest, HttpError, header, rawBody, notFound, str } from '../lib/http.mjs';
import { get, put, keys, update, query, isConditionFailure } from '../lib/db.mjs';
import { getPlan, applyPlanPurchase, planSummary } from '../lib/plans.mjs';
import { createOrder, getOrder, verifyWebhookSignature, cashfreeConfigured, checkoutMode } from '../lib/cashfree.mjs';
import { nowIso } from '../lib/time.mjs';
import { pushToShop } from '../lib/push.mjs';
import { requireOwner } from '../services/auth.mjs';
import { loadShop } from '../services/shops.mjs';

function apiBaseUrl(event) {
  const domain = event.requestContext?.domainName;
  const stage = event.requestContext?.stage;
  if (!domain) return null;
  return `https://${domain}${stage && stage !== '$default' ? `/${stage}` : ''}`;
}

const orderView = (o) => ({
  orderId: o.orderId,
  planId: o.planId,
  amountPaise: o.amountPaise,
  status: o.status,
  createdAt: o.createdAt,
  paidAt: o.paidAt || null,
});

export async function getSubscription(event) {
  const { shopId } = requireOwner(event);
  const shop = await loadShop(shopId);
  const orders = await query({ index: 'GSI1', pk: `SHOP#${shopId}#SUBS`, forward: false, limit: 20 });
  return json(200, { plan: planSummary(shop.plan), orders: orders.items.map(orderView) });
}

/** body: { planId } → { orderId, paymentSessionId, mode } for Cashfree JS checkout */
export async function checkout(event) {
  const { shopId } = requireOwner(event);
  if (!cashfreeConfigured()) throw new HttpError(503, 'payments_unavailable', 'Online payment is not configured yet');
  const body = parseBody(event);
  const plan = getPlan(str(body.planId, 'planId', { max: 40 }));
  if (!plan || !plan.purchasable) throw badRequest('invalid_plan', 'Choose a valid plan');
  const shop = await loadShop(shopId);

  const orderId = `PG_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const createdAt = nowIso();
  await put({
    ...keys.subOrder(orderId),
    GSI1PK: `SHOP#${shopId}#SUBS`,
    GSI1SK: `${createdAt}#${orderId}`,
    type: 'subOrder',
    orderId,
    shopId,
    planId: plan.id,
    amountPaise: plan.pricePaise,
    status: 'created',
    createdAt,
  });

  const web = (process.env.WEB_APP_URL || '').replace(/\/$/, '');
  const api = apiBaseUrl(event);
  const order = await createOrder({
    orderId,
    amountPaise: plan.pricePaise,
    customer: { id: shopId.replace(/-/g, '').slice(0, 40), email: shop.email, phone: shop.phone, name: shop.ownerName },
    returnUrl: `${web}/admin/billing?order_id={order_id}`,
    notifyUrl: api ? `${api}/webhooks/cashfree` : undefined,
    note: `PrintGo ${plan.name}`,
    tags: { shopId, planId: plan.id },
  });

  await update(keys.subOrder(orderId), { set: { cfOrderId: order.cf_order_id ? String(order.cf_order_id) : undefined } });
  return json(201, { orderId, paymentSessionId: order.payment_session_id, mode: checkoutMode(), plan });
}

/**
 * Mark an order paid and extend the shop's plan exactly once.
 * Always re-checks the order with Cashfree's API instead of trusting the caller.
 */
export async function applyPaidOrder(orderId) {
  const sub = await get(keys.subOrder(orderId), { consistent: true });
  if (!sub) throw notFound('Order');
  if (sub.status === 'paid') return { sub, applied: false };

  const cf = await getOrder(orderId);
  if (cf.order_status !== 'PAID') return { sub: { ...sub, cfStatus: cf.order_status }, applied: false };
  if (Math.round(Number(cf.order_amount) * 100) !== sub.amountPaise) {
    console.error('Amount mismatch for order', orderId, cf.order_amount, sub.amountPaise);
    throw new HttpError(400, 'amount_mismatch', 'Paid amount does not match the plan price');
  }

  try {
    await update(keys.subOrder(orderId), {
      set: { status: 'paid', paidAt: nowIso() },
      condition: '#s <> :paid',
      names: { '#s': 'status' },
      values: { ':paid': 'paid' },
    });
  } catch (err) {
    if (isConditionFailure(err)) return { sub: { ...sub, status: 'paid' }, applied: false };
    throw err;
  }

  const shop = await loadShop(sub.shopId);
  const plan = applyPlanPurchase(shop.plan, sub.planId);
  await update(keys.shop(sub.shopId), { set: { plan, updatedAt: nowIso() } });
  await update(keys.subOrder(orderId), { set: { planExpiresAt: plan.expiresAt } });
  await pushToShop(sub.shopId, 'plan.updated', planSummary(plan));
  return { sub: { ...sub, status: 'paid' }, applied: true, plan };
}

/** Called by the web app after Cashfree redirects back. body: { orderId } */
export async function verify(event) {
  const { shopId } = requireOwner(event);
  const body = parseBody(event);
  const orderId = str(body.orderId, 'orderId', { max: 60 });
  const sub = await get(keys.subOrder(orderId));
  if (!sub || sub.shopId !== shopId) throw notFound('Order');
  const result = await applyPaidOrder(orderId);
  const shop = await loadShop(shopId);
  return json(200, { status: result.sub.status, paymentStatus: result.sub.cfStatus || null, plan: planSummary(shop.plan) });
}

/** Cashfree webhook (set the URL from the stack output CashfreeWebhookUrl). */
export async function webhook(event) {
  const raw = rawBody(event);
  const ok = verifyWebhookSignature(raw, header(event, 'x-webhook-timestamp'), header(event, 'x-webhook-signature'));
  if (!ok) return json(401, { error: 'invalid_signature' });

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json(400, { error: 'invalid_json' });
  }
  const orderId = payload?.data?.order?.order_id;
  if (!orderId || !String(orderId).startsWith('PG_')) return json(200, { ignored: true });

  try {
    const result = await applyPaidOrder(orderId);
    return json(200, { ok: true, applied: result.applied });
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return json(200, { ignored: true });
    throw err; // 5xx → Cashfree retries
  }
}
