// Cashfree Payment Gateway — used ONLY for shops buying PrintGo plans.
// Customer print payments never go through Cashfree (direct UPI / counter).
// Docs: https://docs.cashfree.com/reference/pg-new-apis-endpoint
import crypto from 'node:crypto';

const API_VERSION = '2023-08-01';

function config() {
  const env = process.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox';
  return {
    env,
    baseUrl: env === 'production' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg',
    clientId: process.env.CASHFREE_CLIENT_ID,
    clientSecret: process.env.CASHFREE_CLIENT_SECRET,
  };
}

export function cashfreeConfigured() {
  const c = config();
  return Boolean(c.clientId && c.clientSecret);
}

async function call(method, path, body) {
  const c = config();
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

/**
 * Create a checkout order. Returns { payment_session_id, order_id, order_status, ... }.
 * The web app opens Cashfree checkout (JS SDK) with payment_session_id.
 */
export function createOrder({ orderId, amountPaise, customer, returnUrl, notifyUrl, note, tags }) {
  return call('POST', '/orders', {
    order_id: orderId,
    order_amount: Number((amountPaise / 100).toFixed(2)),
    order_currency: 'INR',
    customer_details: {
      customer_id: customer.id,
      customer_email: customer.email,
      customer_phone: customer.phone,
      customer_name: customer.name,
    },
    order_meta: {
      return_url: returnUrl,
      ...(notifyUrl ? { notify_url: notifyUrl } : {}),
    },
    order_note: note,
    order_tags: tags,
  });
}

/** Fetch an order. order_status is ACTIVE | PAID | EXPIRED | TERMINATED ... */
export function getOrder(orderId) {
  return call('GET', `/orders/${encodeURIComponent(orderId)}`);
}

export function checkoutMode() {
  return config().env;
}

/**
 * Verify a Cashfree webhook: signature = base64(HMAC_SHA256(timestamp + rawBody, clientSecret)).
 */
export function verifyWebhookSignature(rawBody, timestamp, signature, secret = config().clientSecret) {
  if (!rawBody || !timestamp || !signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}${rawBody}`).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
