// Unit tests for modules with no AWS dependencies. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createRouter, routePath, phone, HttpError } from '../src/lib/http.mjs';
import { hashPassword, verifyPassword, signJwt, verifyJwt, newShopKey, newJobCode } from '../src/lib/crypto.mjs';
import { PLANS, activePlan, applyPlanPurchase, trialPlan, planSummary } from '../src/lib/plans.mjs';
import { countSelectedPages, quoteJob, sanitizePricing, DEFAULT_PRICING } from '../src/lib/pricing.mjs';
import { buildUpiLink, isValidVpa } from '../src/lib/upi.mjs';
import { istDate, istDayStartIso } from '../src/lib/time.mjs';
import { verifyWebhookSignature } from '../src/lib/cashfree.mjs';

const DAY = 86400000;

test('router matches params, 404 and 405', () => {
  const match = createRouter({ 'GET /a/:id': 'getA', 'POST /a/:id/go': 'goA', 'GET /plans': 'plans' });
  assert.deepEqual(match('GET', '/a/xyz'), { handler: 'getA', params: { id: 'xyz' } });
  assert.equal(match('POST', '/a/1/go').handler, 'goA');
  assert.equal(match('GET', '/nope'), null);
  assert.deepEqual(match('DELETE', '/a/1'), { methodNotAllowed: true });
});

test('routePath strips named stage', () => {
  assert.equal(routePath({ rawPath: '/dev/owner/shop', requestContext: { stage: 'dev' } }), '/owner/shop');
  assert.equal(routePath({ rawPath: '/owner/shop/', requestContext: { stage: '$default' } }), '/owner/shop');
  assert.equal(routePath({ rawPath: '/devices', requestContext: { stage: 'dev' } }), '/devices');
});

test('phone validation', () => {
  assert.equal(phone('+91 98765 43210'), '9876543210');
  assert.throws(() => phone('12345'), HttpError);
  assert.equal(phone('', 'p', { optional: true }), undefined);
});

test('password hashing', () => {
  const h = hashPassword('secret123');
  assert.ok(verifyPassword('secret123', h));
  assert.ok(!verifyPassword('wrong', h));
  assert.ok(!verifyPassword('x', 'garbage'));
});

test('jwt sign/verify/tamper/expire', () => {
  const t = signJwt({ sub: 'shop1', role: 'owner' }, 's'.repeat(32));
  assert.equal(verifyJwt(t, 's'.repeat(32)).sub, 'shop1');
  assert.equal(verifyJwt(t, 'x'.repeat(32)), null);
  const [h, , s] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 'other', role: 'owner', exp: 9e9 })).toString('base64url');
  assert.equal(verifyJwt(`${h}.${forged}.${s}`, 's'.repeat(32)), null);
  const expired = signJwt({ sub: 'a' }, 'k'.repeat(32), { expiresInSec: -10 });
  assert.equal(verifyJwt(expired, 'k'.repeat(32)), null);
});

test('ids', () => {
  assert.match(newShopKey(), /^\d{6}$/);
  assert.match(newJobCode(), /^[A-Z2-9]{4}$/);
});

test('plans: trial, renewal, upgrade carry-over, expiry', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const trial = trialPlan(now);
  assert.equal(activePlan(trial, now).id, 'trial');
  assert.equal(activePlan(trial, now + 15 * DAY), null);

  // Buying during trial starts now (trial is free, no carry-over)
  const basic = applyPlanPurchase(trial, 'basic', now);
  assert.equal(Date.parse(basic.expiresAt), now + 30 * DAY);

  // Renewing same plan extends from expiry
  const renewed = applyPlanPurchase(basic, 'basic', now + 10 * DAY);
  assert.equal(Date.parse(renewed.expiresAt), now + 60 * DAY);

  // Upgrade basic -> pro halfway: 15 days of basic (₹74.5 value) ≈ 7.47 days of pro
  const pro = applyPlanPurchase(basic, 'pro', now + 15 * DAY);
  const extraDays = (Date.parse(pro.expiresAt) - (now + 15 * DAY) - 30 * DAY) / DAY;
  assert.ok(extraDays > 7.4 && extraDays < 7.5, `extraDays=${extraDays}`);

  assert.throws(() => applyPlanPurchase(null, 'trial', now));
  assert.equal(planSummary(basic, now).daysLeft, 30);
  assert.equal(PLANS.unlimited.dailyPages, null);
});

test('page ranges', () => {
  assert.equal(countSelectedPages('', 10), 10);
  assert.equal(countSelectedPages('all', 10), 10);
  assert.equal(countSelectedPages('1-3,5', 10), 4);
  assert.equal(countSelectedPages('1-3,2-4', 10), 4);
  assert.equal(countSelectedPages('8-', 10), 3);
  assert.throws(() => countSelectedPages('5-12', 10));
  assert.throws(() => countSelectedPages('abc', 10));
  assert.throws(() => countSelectedPages('3-1', 10));
});

test('quote: B&W, colour, duplex, copies, images', () => {
  const q = quoteJob(
    [
      { contentType: 'application/pdf', pageCount: 10, copies: 2 }, // 20 sides × ₹2 = ₹40
      { contentType: 'application/pdf', pageCount: 5, color: 'color', duplex: true }, // 5 × ₹8 = ₹40, 3 sheets
      { contentType: 'image/jpeg', pageCount: 99, copies: 3, duplex: true }, // image = 1 page, no duplex: 3 × ₹2
    ],
    DEFAULT_PRICING,
    ['A4'],
  );
  assert.equal(q.totalPages, 28);
  assert.equal(q.totalPaise, 4000 + 4000 + 600);
  assert.equal(q.items[1].sheets, 3);
  assert.equal(q.items[2].duplex, false);
  assert.throws(() => quoteJob([{ contentType: 'application/pdf', pageCount: 1, paperSize: 'A3' }], DEFAULT_PRICING, ['A4']), /not available/);
  assert.throws(() => quoteJob([{ contentType: 'text/plain', pageCount: 1 }], DEFAULT_PRICING, ['A4']));
  assert.throws(() => quoteJob([], DEFAULT_PRICING, ['A4']));
});

test('quote uses paise exactly (no float drift)', () => {
  const pricing = sanitizePricing({ A4: { bw: 1.1, color: 10, bwDuplex: 0.7, colorDuplex: 8 } });
  const q = quoteJob([{ contentType: 'application/pdf', pageCount: 3, copies: 1 }], pricing, ['A4']);
  assert.equal(q.totalPaise, 330);
  assert.throws(() => sanitizePricing({ A4: { bw: -1 } }));
});

test('UPI link', () => {
  assert.ok(isValidVpa('shop.name@okaxis'));
  assert.ok(!isValidVpa('not a vpa'));
  const link = buildUpiLink({ vpa: 'ravi@ybl', payeeName: 'Ravi Xerox', amountPaise: 1250, note: 'Print K7P2', ref: 'PGK7P2abcd' });
  assert.equal(link, 'upi://pay?pa=ravi%40ybl&pn=Ravi%20Xerox&am=12.50&cu=INR&tn=Print%20K7P2&tr=PGK7P2abcd');
  assert.throws(() => buildUpiLink({ vpa: 'ravi@ybl', amountPaise: 0 }));
});

test('IST dates', () => {
  // 20:00 UTC on 30 Nov = 01:30 IST on 1 Dec
  assert.equal(istDate(Date.parse('2026-11-30T20:00:00Z')), '2026-12-01');
  assert.equal(istDayStartIso(0, Date.parse('2026-11-30T20:00:00Z')), '2026-11-30T18:30:00.000Z');
});

test('Cashfree webhook signature', () => {
  const secret = 'cf_secret';
  const body = '{"data":{"order":{"order_id":"PG_1"}}}';
  const ts = '1700000000';
  const sig = crypto.createHmac('sha256', secret).update(ts + body).digest('base64');
  assert.ok(verifyWebhookSignature(body, ts, sig, secret));
  assert.ok(!verifyWebhookSignature(body + ' ', ts, sig, secret));
  assert.ok(!verifyWebhookSignature(body, ts, undefined, secret));
});
