// Full flow through the Worker's fetch handler with local bindings (see shims.mjs):
// signup → order → upload → pay → approve → agent pair/claim/download/complete → stats → billing.
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { handleRequest, cleanup } from '../src/index.mjs';
import { makeEnv } from './shims.mjs';

const BASE = 'https://api.printgo.test';
const env = makeEnv();
const ctx = { waitUntil() {} };

async function call(method, path, { body, token, agent, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined && !raw) h['content-type'] = 'application/json';
  if (token) h.authorization = `Bearer ${token}`;
  if (agent) h.authorization = `Agent ${agent}`;
  const res = await handleRequest(
    new Request(path.startsWith('http') ? path : BASE + path, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) }),
    env,
    ctx,
  );
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, data, headers: res.headers };
}

const s = {};
const pdf = new TextEncoder().encode('%PDF-1.4 fake pdf for tests '.repeat(40));

test('health + CORS preflight', async () => {
  assert.equal((await call('GET', '/health')).status, 200);
  const pre = await call('OPTIONS', '/owner/shop');
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
});

test('signup, duplicate email, login', async () => {
  const r = await call('POST', '/auth/signup', {
    body: { shopName: 'Ravi Xerox Centre', ownerName: 'Ravi', email: 'Ravi@Shop.in', phone: '+91 98765 43210', password: 'password1' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.shop.slug, 'ravi-xerox-centre');
  assert.equal(r.data.shop.plan.id, 'trial');
  assert.match(r.data.shop.shopKey, /^\d{6}$/);
  s.token = r.data.token;
  s.shop = r.data.shop;

  const dup = await call('POST', '/auth/signup', { body: { shopName: 'Other', ownerName: 'Xavier', email: 'ravi@shop.in', phone: '9876543211', password: 'password1' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.error, 'email_taken');

  // same name → different slug
  const second = await call('POST', '/auth/signup', { body: { shopName: 'Ravi Xerox Centre', ownerName: 'Yusuf', email: 'y@shop.in', phone: '9876543212', password: 'password1' } });
  assert.equal(second.status, 201);
  assert.notEqual(second.data.shop.slug, 'ravi-xerox-centre');
  s.otherToken = second.data.token;

  assert.equal((await call('POST', '/auth/login', { body: { email: 'ravi@shop.in', password: 'nope1234' } })).status, 401);
  assert.equal((await call('POST', '/auth/login', { body: { email: 'ravi@shop.in', password: 'password1' } })).status, 200);
  assert.equal((await call('GET', '/owner/shop')).status, 401);
});

test('settings: UPI ID, pricing, auth isolation', async () => {
  const bad = await call('PATCH', '/owner/shop', { token: s.token, body: { upiId: 'not a upi' } });
  assert.equal(bad.status, 400);
  const ok = await call('PATCH', '/owner/shop', {
    token: s.token,
    body: { upiId: 'ravixerox@okaxis', address: 'Main Road', pricing: { A4: { bw: 2, color: 10, bwDuplex: 1.5, colorDuplex: 8 } } },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.shop.upiId, 'ravixerox@okaxis');
  const pub = await call('GET', `/public/shops/${s.shop.slug}`);
  assert.deepEqual(pub.data.shop.paymentMethods, ['upi', 'counter']);
  assert.equal(pub.data.shop.open, true);
  assert.equal(pub.data.shop.email, undefined, 'owner details never public');
});

test('agent pairs, rate limit key works, reports printers', async () => {
  const bad = await call('POST', '/agent/pair', { body: { shopKey: '000000' }, headers: { 'cf-connecting-ip': '1.1.1.1' } });
  assert.equal(bad.status, 401);
  const r = await call('POST', '/agent/pair', { body: { shopKey: s.shop.shopKey, deviceName: 'COUNTER-PC', version: '1.0.0' }, headers: { 'cf-connecting-ip': '1.1.1.1' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.match(r.data.token, /^pga_/);
  assert.equal(r.data.wsUrl, 'wss://api.printgo.test/ws');
  s.agent = r.data.token;
  s.agentId = r.data.agentId;

  const p = await call('POST', '/agent/printers', { agent: s.agent, body: { printers: [{ name: 'HP LaserJet', isDefault: true, color: false }, { name: 'Epson L3250', color: true }] } });
  assert.equal(p.status, 200);
  const me = await call('GET', '/agent/me', { agent: s.agent });
  assert.deepEqual(me.data.printers.enabled, ['HP LaserJet'], 'first printer auto-enabled');

  // trial allows 1 printer
  const tooMany = await call('PUT', '/owner/printers', { token: s.token, body: { enabled: ['HP LaserJet', 'Epson L3250'] } });
  assert.equal(tooMany.status, 403);
  const set = await call('PUT', '/owner/printers', { token: s.token, body: { enabled: ['Epson L3250'], bw: 'Epson L3250', color: 'Epson L3250' } });
  assert.equal(set.status, 200);
  assert.ok(env.HUB.pushes.some((x) => x.type === 'printers.updated' && x.roles[0] === 'agent'));
});

test('customer order: quote, create, upload, submit (UPI), pay', async () => {
  const q = await call('POST', `/public/shops/${s.shop.slug}/quote`, {
    body: { files: [{ contentType: 'application/pdf', pageCount: 10, pageRange: '1-3', copies: 2, color: 'color' }] },
  });
  assert.equal(q.data.quote.totalPaise, 6000); // 3 pages × 2 copies × ₹10

  const a3 = await call('POST', `/public/shops/${s.shop.slug}/quote`, { body: { files: [{ contentType: 'application/pdf', pageCount: 1, paperSize: 'A3' }] } });
  assert.equal(a3.status, 400, 'trial plan has no A3');

  const r = await call('POST', `/public/shops/${s.shop.slug}/jobs`, {
    body: {
      customerName: 'Anu',
      files: [
        { name: 'notes.pdf', contentType: 'application/pdf', size: pdf.length, pageCount: 10, pageRange: '1-3', copies: 2, color: 'color' },
        { name: 'photo.jpg', contentType: 'image/jpeg', size: 4, copies: 1 },
      ],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.job.status, 'uploading');
  assert.equal(r.data.job.totalPaise, 6000 + 200);
  s.job = r.data.job;
  s.uploads = r.data.uploads;

  // submit before upload → refused
  assert.equal((await call('POST', `/public/jobs/${s.job.id}/submit`, { body: { paymentMethod: 'upi' } })).data.error, 'upload_incomplete');

  // wrong content type on the signed link → refused
  const wrong = await call('PUT', s.uploads[0].url, { raw: pdf, headers: { 'content-type': 'image/png', 'content-length': String(pdf.length) } });
  assert.equal(wrong.status, 400);
  const up1 = await call('PUT', s.uploads[0].url, { raw: pdf, headers: { 'content-type': 'application/pdf', 'content-length': String(pdf.length) } });
  assert.equal(up1.status, 200, JSON.stringify(up1.data));
  const img = new Uint8Array([1, 2, 3, 4]);
  const up2 = await call('PUT', s.uploads[1].url, { raw: img, headers: { 'content-type': 'image/jpeg', 'content-length': '4' } });
  assert.equal(up2.status, 200);
  assert.equal(env.FILES.objects.size, 2);

  const sub = await call('POST', `/public/jobs/${s.job.id}/submit`, { body: { paymentMethod: 'upi' } });
  assert.equal(sub.status, 200, JSON.stringify(sub.data));
  assert.equal(sub.data.job.status, 'awaiting_payment');
  assert.equal(sub.data.upi.link, `upi://pay?pa=ravixerox%40okaxis&pn=Ravi%20Xerox%20Centre&am=62.00&cu=INR&tn=Print%20${s.job.code}&tr=PG${s.job.code}${s.job.id.slice(0, 8)}`);

  const paid = await call('POST', `/public/jobs/${s.job.id}/paid`, { body: { utr: '4821' } });
  assert.equal(paid.data.job.status, 'awaiting_approval');
  assert.ok(env.HUB.pushes.some((x) => x.type === 'job.updated' && x.data.status === 'awaiting_approval'));
});

test('owner lists and approves; other shop cannot touch it', async () => {
  const list = await call('GET', '/owner/jobs?status=awaiting_approval', { token: s.token });
  assert.equal(list.data.jobs.length, 1);
  assert.equal(list.data.jobs[0].payment.utr, '4821');

  assert.equal((await call('POST', `/owner/jobs/${s.job.id}/approve`, { token: s.otherToken })).status, 404);

  const ok = await call('POST', `/owner/jobs/${s.job.id}/approve`, { token: s.token });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.job.status, 'queued');
  assert.equal(ok.data.job.payment.status, 'confirmed');
  assert.ok(env.HUB.pushes.some((x) => x.type === 'job.queued' && x.roles[0] === 'agent'));

  const again = await call('POST', `/owner/jobs/${s.job.id}/approve`, { token: s.token });
  assert.equal(again.status, 409);
  const usage = await env.DB.prepare('SELECT pages FROM usage WHERE shop_id = ?').bind(s.shop.id).first();
  assert.equal(usage.pages, 7, 'pages counted once (6 + 1)');
});

test('agent: pending, claim, download, fail, retry (no double count), complete', async () => {
  const pending = await call('GET', '/agent/jobs', { agent: s.agent });
  assert.equal(pending.data.jobs.length, 1);

  const claim = await call('POST', `/agent/jobs/${s.job.id}/claim`, { agent: s.agent, body: { printer: 'Epson L3250' } });
  assert.equal(claim.status, 200, JSON.stringify(claim.data));
  assert.equal(claim.data.files[0].print.pageRange, '1-3');
  assert.equal(claim.data.files[0].print.color, 'color');

  const dl = await handleRequest(new Request(claim.data.files[0].downloadUrl), env, ctx);
  assert.equal(dl.status, 200);
  assert.deepEqual(new Uint8Array(await dl.arrayBuffer()), pdf);
  assert.match(dl.headers.get('content-disposition'), /notes\.pdf/);

  // an upload link can't be used to download, and vice versa
  assert.equal((await handleRequest(new Request(s.uploads[0].url), env, ctx)).status, 405);

  const fail = await call('POST', `/agent/jobs/${s.job.id}/fail`, { agent: s.agent, body: { error: 'Out of paper' } });
  assert.equal(fail.data.job.status, 'failed');
  const retry = await call('POST', `/owner/jobs/${s.job.id}/retry`, { token: s.token });
  assert.equal(retry.data.job.status, 'queued');
  const usage = await env.DB.prepare('SELECT pages FROM usage WHERE shop_id = ?').bind(s.shop.id).first();
  assert.equal(usage.pages, 7, 'retry does not count pages again');

  await call('POST', `/agent/jobs/${s.job.id}/claim`, { agent: s.agent, body: {} });
  const done = await call('POST', `/agent/jobs/${s.job.id}/complete`, { agent: s.agent, body: { actualPages: 7 } });
  assert.equal(done.data.job.status, 'done');
  assert.equal(env.FILES.objects.size, 0, 'files deleted after printing');

  const cust = await call('GET', `/public/jobs/${s.job.id}`);
  assert.equal(cust.data.job.status, 'done');
  assert.equal(cust.data.job.customerPhone, undefined);
});

test('daily page limit is enforced atomically', async () => {
  // trial = 100 pages/day; 7 used. A 95-page counter order must be refused, a 90-page one accepted.
  const make = async (pages) => {
    const r = await call('POST', `/public/shops/${s.shop.slug}/jobs`, {
      body: { customerName: 'Big', files: [{ name: 'big.pdf', contentType: 'application/pdf', size: 10, pageCount: pages }] },
    });
    await call('PUT', r.data.uploads[0].url, { raw: new Uint8Array(10), headers: { 'content-type': 'application/pdf', 'content-length': '10' } });
    await call('POST', `/public/jobs/${r.data.job.id}/submit`, { body: { paymentMethod: 'counter' } });
    return r.data.job.id;
  };
  const tooBig = await make(95);
  const refused = await call('POST', `/owner/jobs/${tooBig}/approve`, { token: s.token });
  assert.equal(refused.status, 429);
  assert.equal(refused.data.error, 'daily_limit_reached');
  const fits = await make(90);
  assert.equal((await call('POST', `/owner/jobs/${fits}/approve`, { token: s.token })).status, 200);
  const usage = await env.DB.prepare('SELECT pages FROM usage WHERE shop_id = ?').bind(s.shop.id).first();
  assert.equal(usage.pages, 97);
  const rej = await call('POST', `/owner/jobs/${tooBig}/reject`, { token: s.token, body: { reason: 'Too many pages today' } });
  assert.equal(rej.data.job.status, 'rejected');
});

test('stats and paging', async () => {
  const st = await call('GET', '/owner/stats?days=30', { token: s.token });
  assert.equal(st.status, 200);
  assert.equal(st.data.days, 7, 'trial dashboard capped at 7 days');
  assert.equal(st.data.totals.printed, 1);
  assert.equal(st.data.totals.revenuePaise, 6200);
  assert.equal(st.data.totals.colorPages, 6);
  assert.equal(st.data.today.pages, 97);

  const page1 = await call('GET', '/owner/jobs?limit=2', { token: s.token });
  assert.equal(page1.data.jobs.length, 2);
  assert.ok(page1.data.cursor);
  const page2 = await call('GET', `/owner/jobs?limit=2&cursor=${encodeURIComponent(page1.data.cursor)}`, { token: s.token });
  assert.equal(page2.data.jobs.length, 1);
  assert.ok(!page1.data.jobs.some((j) => j.id === page2.data.jobs[0].id));
});

test('billing: checkout + verified webhook extends the plan once', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/pg/orders')) {
      const b = JSON.parse(init.body);
      return new Response(JSON.stringify({ order_id: b.order_id, cf_order_id: 123, payment_session_id: 'sess_1', order_status: 'ACTIVE' }));
    }
    if (u.includes('/pg/orders/')) return new Response(JSON.stringify({ order_status: 'PAID', order_amount: 299 }));
    return realFetch(url, init);
  };
  try {
    const co = await call('POST', '/owner/subscription/checkout', { token: s.token, body: { planId: 'pro' } });
    assert.equal(co.status, 201, JSON.stringify(co.data));
    assert.equal(co.data.paymentSessionId, 'sess_1');

    const body = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: co.data.orderId } } });
    const ts = String(Date.now());
    const badSig = await call('POST', '/webhooks/cashfree', { raw: body, headers: { 'x-webhook-timestamp': ts, 'x-webhook-signature': 'nope' } });
    assert.equal(badSig.status, 401);
    const sig = nodeCrypto.createHmac('sha256', 'cf_secret').update(ts + body).digest('base64');
    const hook = await call('POST', '/webhooks/cashfree', { raw: body, headers: { 'x-webhook-timestamp': ts, 'x-webhook-signature': sig } });
    assert.equal(hook.data.applied, true);
    const again = await call('POST', '/webhooks/cashfree', { raw: body, headers: { 'x-webhook-timestamp': ts, 'x-webhook-signature': sig } });
    assert.equal(again.data.applied, false, 'applied exactly once');

    const shop = await call('GET', '/owner/shop', { token: s.token });
    assert.equal(shop.data.shop.plan.id, 'pro');
    assert.equal(shop.data.shop.plan.daysLeft, 30);
    const subs = await call('GET', '/owner/subscription', { token: s.token });
    assert.equal(subs.data.orders[0].status, 'paid');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('revoked PC loses access; cleanup removes stale files', async () => {
  await call('DELETE', `/owner/agents/${s.agentId}`, { token: s.token });
  assert.equal((await call('GET', '/agent/me', { agent: s.agent })).status, 401);

  await env.FILES.put('jobs/x/y/0.pdf', new Uint8Array(3));
  env.FILES.objects.get('jobs/x/y/0.pdf').uploaded = new Date(Date.now() - 30 * 3600 * 1000);
  await env.FILES.put('jobs/x/z/0.pdf', new Uint8Array(3));
  const r = await cleanup(env);
  assert.equal(r.deletedFiles, 1);
  assert.ok(env.FILES.objects.has('jobs/x/z/0.pdf'));
});

test('ShopHub sends pushes only to the requested role; /ws checks the token', async () => {
  const { ShopHub } = await import('../src/index.mjs');
  const sent = { agent: [], owner: [] };
  const sock = (role) => ({ send: (m) => sent[role].push(JSON.parse(m)) });
  const hub = new ShopHub({ getWebSockets: (tag) => (tag === 'agent' ? [sock('agent')] : tag === 'owner' ? [sock('owner')] : [sock('agent'), sock('owner')]) });
  const res = await hub.fetch(new Request('https://hub/push', { method: 'POST', body: JSON.stringify({ type: 'job.queued', data: { id: 1 }, roles: ['agent'] }) }));
  assert.equal((await res.json()).sent, 1);
  assert.equal(sent.agent[0].type, 'job.queued');
  assert.equal(sent.owner.length, 0);

  assert.equal((await call('GET', '/ws?token=x')).status, 426);
  assert.equal((await call('GET', '/ws?token=bad', { headers: { upgrade: 'websocket' } })).status, 401);
});
