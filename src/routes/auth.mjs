// Shop owner signup / login.
import { parseBody, str, email as emailField, phone as phoneField, json, badRequest, unauthorized, conflict } from '../lib/http.mjs';
import { hashPassword, verifyPassword, signJwt, newId, newShopKey } from '../lib/crypto.mjs';
import { get, keys, transact } from '../lib/db.mjs';
import { trialPlan } from '../lib/plans.mjs';
import { DEFAULT_PRICING } from '../lib/pricing.mjs';
import { nowIso } from '../lib/time.mjs';
import { DEFAULT_SETTINGS, ownerShopView, loadShop } from '../services/shops.mjs';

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

function issueToken(shopId) {
  return signJwt({ sub: shopId, role: 'owner' }, process.env.JWT_SECRET);
}

export async function signup(event) {
  const body = parseBody(event);
  const shopName = str(body.shopName, 'shopName', { min: 2, max: 80 });
  const ownerName = str(body.ownerName, 'ownerName', { min: 2, max: 80 });
  const email = emailField(body.email);
  const phone = phoneField(body.phone);
  const password = str(body.password, 'password', { min: 8, max: 128 });
  const address = str(body.address, 'address', { max: 200, optional: true });

  if (await get(keys.email(email))) throw conflict('email_taken', 'An account with this email already exists');

  const shopId = newId();
  const now = nowIso();
  const baseSlug = slugify(body.slug || shopName);
  const passwordHash = hashPassword(password);

  for (let attempt = 0; attempt < 6; attempt++) {
    const slug = attempt === 0 ? baseSlug : `${baseSlug}-${Math.floor(100 + Math.random() * 900)}`;
    const shopKey = newShopKey();
    const shop = {
      ...keys.shop(shopId),
      type: 'shop',
      id: shopId,
      name: shopName,
      slug,
      ownerName,
      email,
      phone,
      address,
      passwordHash,
      shopKey,
      upiId: '',
      payeeName: shopName,
      pricing: DEFAULT_PRICING,
      settings: DEFAULT_SETTINGS,
      printers: { enabled: [], bw: null, color: null },
      plan: trialPlan(),
      createdAt: now,
      updatedAt: now,
    };
    try {
      await transact([
        { put: { item: shop, condition: 'attribute_not_exists(PK)' } },
        { put: { item: { ...keys.email(email), shopId }, condition: 'attribute_not_exists(PK)' } },
        { put: { item: { ...keys.slug(slug), shopId }, condition: 'attribute_not_exists(PK)' } },
        { put: { item: { ...keys.shopKey(shopKey), shopId }, condition: 'attribute_not_exists(PK)' } },
      ]);
      return json(201, { token: issueToken(shopId), shop: ownerShopView(shop) });
    } catch (err) {
      if (err?.name !== 'TransactionCanceledException') throw err;
      const reasons = (err.CancellationReasons || []).map((r) => r?.Code);
      if (reasons[1] === 'ConditionalCheckFailed') throw conflict('email_taken', 'An account with this email already exists');
      if (reasons[2] === 'ConditionalCheckFailed' && body.slug && attempt === 0) {
        throw conflict('slug_taken', 'This shop link is already taken, choose another');
      }
      // slug or shop key collision: try again with new values
    }
  }
  throw badRequest('signup_failed', 'Could not create the shop, please try again');
}

export async function login(event) {
  const body = parseBody(event);
  const email = emailField(body.email);
  const password = str(body.password, 'password', { max: 128 });
  const lookup = await get(keys.email(email));
  if (!lookup) throw unauthorized('Wrong email or password');
  const shop = await loadShop(lookup.shopId);
  if (!verifyPassword(password, shop.passwordHash)) throw unauthorized('Wrong email or password');
  return json(200, { token: issueToken(shop.id), shop: ownerShopView(shop) });
}
