// Shops buy / renew PrintGo plans through Cashfree.
import { readJson, json, badRequest, HttpError, notFound, str } from '../lib/http.mjs';
import { b64url } from '../lib/crypto.mjs';
import { getPlan, applyPlanPurchase, planSummary } from '../lib/plans.mjs';
import { createOrder, getOrder, verifyWebhookSignature, cashfreeConfigured, cashfreeConfig } from '../lib/cashfree.mjs';
import { nowIso } from '../lib/time.mjs';
import { pushToShop } from '../lib/push.mjs';
import { requireOwner } from '../services/auth.mjs';
import { loadShop } from '../services/shops.mjs';

const orderView = (o) => ({
  orderId: o.id,
  planId: o.plan_id,
  amountPaise: o.amount_paise,
  status: o.status,
  createdAt: o.created_at,
  paidAt: o.paid_at || null,
});

export async function getSubscription(c) {
  const { shopId } = await requireOwner(c);
  const shop = await loadShop(c.env, shopId);
  const { results } = await c.env.DB.prepare('SELECT * FROM sub_orders WHERE shop_id = ? ORDER BY created_at DESC LIMIT 20').bind(shopId).all();
  return json(200, { plan: planSummary(shop.plan), orders: results.map(orderView) });
}

/** body: { planId } → { orderId, paymentSessionId, mode } for Cashfree JS checkout */
export async function checkout(c) {
  const { env } = c;
  const { shopId } = await requireOwner(c);
  if (!cashfreeConfigured(env)) throw new HttpError(503, 'payments_unavailable', 'Online payment is not configured yet');
  const body = await readJson(c.req);
  const plan = getPlan(str(body.planId, 'planId', { max: 40 }));
  if (!plan || !plan.purchasable) throw badRequest('invalid_plan', 'Choose a valid plan');
  const shop = await loadShop(env, shopId);

  const orderId = `PG_${Date.now()}_${b64url(crypto.getRandomValues(new Uint8Array(4))).replace(/[^A-Za-z0-9]/g, 'x')}`;
  await env.DB.prepare(`INSERT INTO sub_orders (id, shop_id, plan_id, amount_paise, status, created_at) VALUES (?, ?, ?, ?, 'created', ?)`)
    .bind(orderId, shopId, plan.id, plan.pricePaise, nowIso())
    .run();

  const web = String(env.WEB_APP_URL || '').replace(/\/$/, '');
  const order = await createOrder(env, {
    orderId,
    amountPaise: plan.pricePaise,
    customer: { id: shopId.replace(/-/g, '').slice(0, 40), email: shop.email, phone: shop.phone, name: shop.ownerName },
    returnUrl: `${web}/admin/billing?order_id={order_id}`,
    notifyUrl: `${c.origin}/webhooks/cashfree`,
    note: `PrintGo ${plan.name}`,
    tags: { shopId, planId: plan.id },
  });
  if (order.cf_order_id) {
    await env.DB.prepare('UPDATE sub_orders SET cf_order_id = ? WHERE id = ?').bind(String(order.cf_order_id), orderId).run();
  }
  return json(201, { orderId, paymentSessionId: order.payment_session_id, mode: cashfreeConfig(env).mode, plan });
}

/** Mark an order paid and extend the plan exactly once. Always re-checks with Cashfree's API. */
export async function applyPaidOrder(env, orderId) {
  const sub = await env.DB.prepare('SELECT * FROM sub_orders WHERE id = ?').bind(orderId).first();
  if (!sub) throw notFound('Order');
  if (sub.status === 'paid') return { status: 'paid', applied: false };

  const cf = await getOrder(env, orderId);
  if (cf.order_status !== 'PAID') return { status: sub.status, cfStatus: cf.order_status, applied: false };
  if (Math.round(Number(cf.order_amount) * 100) !== sub.amount_paise) {
    console.error('Amount mismatch for order', orderId, cf.order_amount, sub.amount_paise);
    throw new HttpError(400, 'amount_mismatch', 'Paid amount does not match the plan price');
  }

  const claim = await env.DB.prepare("UPDATE sub_orders SET status = 'paid', paid_at = ? WHERE id = ? AND status <> 'paid'").bind(nowIso(), orderId).run();
  if (!claim.meta?.changes) return { status: 'paid', applied: false };

  const shop = await loadShop(env, sub.shop_id);
  const plan = applyPlanPurchase(shop.plan, sub.plan_id);
  await env.DB.batch([
    env.DB.prepare('UPDATE shops SET plan = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(plan), nowIso(), sub.shop_id),
    env.DB.prepare('UPDATE sub_orders SET plan_expires_at = ? WHERE id = ?').bind(plan.expiresAt, orderId),
  ]);
  await pushToShop(env, sub.shop_id, 'plan.updated', planSummary(plan));
  return { status: 'paid', applied: true, plan };
}

/** Called by the web app after Cashfree redirects back. body: { orderId } */
export async function verify(c) {
  const { shopId } = await requireOwner(c);
  const body = await readJson(c.req);
  const orderId = str(body.orderId, 'orderId', { max: 60 });
  const sub = await c.env.DB.prepare('SELECT shop_id FROM sub_orders WHERE id = ?').bind(orderId).first();
  if (!sub || sub.shop_id !== shopId) throw notFound('Order');
  const result = await applyPaidOrder(c.env, orderId);
  const shop = await loadShop(c.env, shopId);
  return json(200, { status: result.status, paymentStatus: result.cfStatus || null, plan: planSummary(shop.plan) });
}

/** Cashfree webhook: POST /webhooks/cashfree */
export async function webhook(c) {
  const raw = await c.req.text();
  const ok = await verifyWebhookSignature(
    raw,
    c.req.headers.get('x-webhook-timestamp'),
    c.req.headers.get('x-webhook-signature'),
    c.env.CASHFREE_CLIENT_SECRET,
  );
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
    const result = await applyPaidOrder(c.env, orderId);
    return json(200, { ok: true, applied: result.applied });
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return json(200, { ignored: true });
    throw err; // 5xx → Cashfree retries
  }
}
