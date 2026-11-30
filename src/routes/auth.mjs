// Shop owner signup / login.
import { readJson, str, email as emailField, phone as phoneField, json, unauthorized, conflict, badRequest } from '../lib/http.mjs';
import { hashPassword, verifyPassword, signJwt, newId, newShopKey } from '../lib/crypto.mjs';
import { shopFromRow } from '../lib/db.mjs';
import { trialPlan } from '../lib/plans.mjs';
import { DEFAULT_PRICING } from '../lib/pricing.mjs';
import { nowIso } from '../lib/time.mjs';
import { DEFAULT_SETTINGS, ownerShopView } from '../services/shops.mjs';

const RESERVED_SLUGS = new Set(['admin', 'api', 'app', 'login', 'signup', 'pricing', 'help', 'support', 'www', 's', 'shop', 'job', 'jobs']);

export function slugify(name) {
  const base = String(name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base.length >= 3 && !RESERVED_SLUGS.has(base) ? base : `shop-${base}`.replace(/-+$/, '');
}

const issueToken = (env, shopId) => signJwt({ sub: shopId, role: 'owner' }, env.JWT_SECRET);

export async function signup(c) {
  const { env } = c;
  const body = await readJson(c.req);
  const shopName = str(body.shopName, 'shopName', { min: 2, max: 80 });
  const ownerName = str(body.ownerName, 'ownerName', { min: 2, max: 80 });
  const email = emailField(body.email);
  const phone = phoneField(body.phone);
  const password = str(body.password, 'password', { min: 8, max: 128 });
  const address = str(body.address, 'address', { max: 200, optional: true }) || '';

  if (await env.DB.prepare('SELECT 1 FROM shops WHERE email = ?').bind(email).first()) {
    throw conflict('email_taken', 'An account with this email already exists');
  }

  const id = newId();
  const now = nowIso();
  const baseSlug = slugify(body.slug || shopName);
  const passwordHash = await hashPassword(password);

  for (let attempt = 0; attempt < 6; attempt++) {
    const slug = attempt === 0 ? baseSlug : `${baseSlug}-${Math.floor(100 + Math.random() * 900)}`;
    const shopKey = newShopKey();
    try {
      await env.DB.prepare(
        `INSERT INTO shops (id, name, slug, owner_name, email, phone, address, password_hash, shop_key, upi_id,
          payee_name, pricing, settings, printers, plan, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          id,
          shopName,
          slug,
          ownerName,
          email,
          phone,
          address,
          passwordHash,
          shopKey,
          shopName,
          JSON.stringify(DEFAULT_PRICING),
          JSON.stringify(DEFAULT_SETTINGS),
          JSON.stringify({ enabled: [], bw: null, color: null }),
          JSON.stringify(trialPlan()),
          now,
          now,
        )
        .run();
      const shop = shopFromRow(await env.DB.prepare('SELECT * FROM shops WHERE id = ?').bind(id).first());
      return json(201, { token: await issueToken(env, id), shop: ownerShopView(env, shop) });
    } catch (err) {
      const msg = String(err?.message || err);
      if (!/UNIQUE/i.test(msg)) throw err;
      if (/email/i.test(msg)) throw conflict('email_taken', 'An account with this email already exists');
      if (/slug/i.test(msg) && body.slug && attempt === 0) throw conflict('slug_taken', 'This shop link is already taken, choose another');
      // slug or shop key collision: retry with new values
    }
  }
  throw badRequest('signup_failed', 'Could not create the shop, please try again');
}

export async function login(c) {
  const { env } = c;
  const body = await readJson(c.req);
  const email = emailField(body.email);
  const password = str(body.password, 'password', { max: 128 });
  const shop = shopFromRow(await env.DB.prepare('SELECT * FROM shops WHERE email = ?').bind(email).first());
  if (!shop || !(await verifyPassword(password, shop.passwordHash))) throw unauthorized('Wrong email or password');
  return json(200, { token: await issueToken(env, shop.id), shop: ownerShopView(env, shop) });
}
