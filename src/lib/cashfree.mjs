// Cashfree Payment Gateway, used ONLY for shops buying PrintGo plans.
// Customer print payments never go through Cashfree (direct UPI / counter).
// Docs: https://docs.cashfree.com/reference/pg-new-apis-endpoint
import { hmac, safeEqual } from './crypto.mjs';

const API_VERSION = '2023-08-01';

export function cashfreeConfig(env) {
  const mode = env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox';
  return {
    mode,
    baseUrl: mode === 'production' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg',
    clientId: env.CASHFREE_CLIENT_ID,
    clientSecret: env.CASHFREE_CLIENT_SECRET,
  };
}

export const cashfreeConfigured = (env) => {
  const c = cashfreeConfig(env);
  return Boolean(c.clientId && c.clientSecret);
};

async function call(env, method, path, body) {
  const c = cashfreeConfig(env);
  const res = await fetch(`${c.baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-api-version': API_VERSION,
      'x-client-id': c.clientId,
      'x-client-secret': c.clientSecret,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`Cashfree ${method} ${path} failed: ${res.status} ${data?.message || text}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/** Create a checkout order → { payment_session_id, order_id, order_status, ... } */
export function createOrder(env, { orderId, amountPaise, customer, returnUrl, notifyUrl, note, tags }) {
  return call(env, 'POST', '/orders', {
    order_id: orderId,
    order_amount: Number((amountPaise / 100).toFixed(2)),
    order_currency: 'INR',
    customer_details: {
      customer_id: customer.id,
      customer_email: customer.email,
      customer_phone: customer.phone,
      customer_name: customer.name,
    },
    order_meta: { return_url: returnUrl, ...(notifyUrl ? { notify_url: notifyUrl } : {}) },
    order_note: note,
    order_tags: tags,
  });
}

/** order_status is ACTIVE | PAID | EXPIRED | TERMINATED ... */
export const getOrder = (env, orderId) => call(env, 'GET', `/orders/${encodeURIComponent(orderId)}`);

/** Webhook signature = base64(HMAC_SHA256(timestamp + rawBody, clientSecret)). */
export async function verifyWebhookSignature(rawBody, timestamp, signature, secret) {
  if (!rawBody || !timestamp || !signature || !secret) return false;
  const expected = await hmac(secret, `${timestamp}${rawBody}`, 'base64');
  return safeEqual(expected, signature);
}
