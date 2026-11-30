import { notFound } from '../lib/http.mjs';
import { shopFromRow } from '../lib/db.mjs';
import { activePlan, planSummary } from '../lib/plans.mjs';
import { DEFAULT_PRICING } from '../lib/pricing.mjs';

export const DEFAULT_SETTINGS = {
  acceptingOrders: true, // open / closed switch
  acceptUpi: true,
  acceptCounter: true,
  autoPrint: false, // print UPI jobs as soon as the customer says "paid"
  requireUtr: false, // ask for last 4 digits of the UPI reference
};

export async function loadShop(env, shopId) {
  const shop = shopFromRow(await env.DB.prepare('SELECT * FROM shops WHERE id = ?').bind(shopId).first());
  if (!shop) throw notFound('Shop');
  return shop;
}

export async function loadShopBySlug(env, slug) {
  const shop = shopFromRow(await env.DB.prepare('SELECT * FROM shops WHERE slug = ?').bind(String(slug).toLowerCase()).first());
  if (!shop) throw notFound('Shop');
  return shop;
}

export const shopSettings = (shop) => ({ ...DEFAULT_SETTINGS, ...(shop.settings || {}) });
export const shopPricing = (shop) => shop.pricing || DEFAULT_PRICING;

export function allowedPaperSizes(shop) {
  const plan = activePlan(shop.plan);
  return plan ? plan.paperSizes : [];
}

export const shopLink = (env, shop) => `${String(env.WEB_APP_URL || '').replace(/\/$/, '')}/s/${shop.slug}`;

export function ownerShopView(env, shop) {
  return {
    id: shop.id,
    name: shop.name,
    slug: shop.slug,
    link: shopLink(env, shop),
    ownerName: shop.ownerName,
    email: shop.email,
    phone: shop.phone,
    address: shop.address || '',
    upiId: shop.upiId || '',
    payeeName: shop.payeeName || shop.name,
    shopKey: shop.shopKey,
    pricing: shopPricing(shop),
    settings: shopSettings(shop),
    printers: shop.printers || { enabled: [], bw: null, color: null },
    plan: planSummary(shop.plan),
    createdAt: shop.createdAt,
  };
}

/** What a customer sees on the upload page. */
export function publicShopView(shop) {
  const settings = shopSettings(shop);
  const plan = activePlan(shop.plan);
  const paymentMethods = [];
  if (settings.acceptUpi && shop.upiId) paymentMethods.push('upi');
  if (settings.acceptCounter) paymentMethods.push('counter');
  const open = Boolean(plan) && settings.acceptingOrders && paymentMethods.length > 0;
  return {
    name: shop.name,
    slug: shop.slug,
    address: shop.address || '',
    open,
    closedReason: open ? null : !plan ? 'unavailable' : !settings.acceptingOrders ? 'closed' : 'no_payment_method',
    paperSizes: allowedPaperSizes(shop),
    pricing: shopPricing(shop),
    paymentMethods,
    requireUtr: settings.requireUtr,
  };
}
