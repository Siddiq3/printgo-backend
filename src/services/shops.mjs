import { get, keys } from '../lib/db.mjs';
import { notFound } from '../lib/http.mjs';
import { activePlan, planSummary } from '../lib/plans.mjs';
import { DEFAULT_PRICING } from '../lib/pricing.mjs';

export const DEFAULT_SETTINGS = {
  acceptingOrders: true, // shop open / closed switch
  acceptUpi: true,
  acceptCounter: true,
  autoPrint: false, // print UPI jobs as soon as customer says "paid", without owner approval
  requireUtr: false, // ask customer for last 4 digits of UPI reference
};

export async function loadShop(shopId) {
  const shop = await get(keys.shop(shopId));
  if (!shop) throw notFound('Shop');
  return shop;
}

export async function loadShopBySlug(slug) {
  const lookup = await get(keys.slug(String(slug).toLowerCase()));
  if (!lookup) throw notFound('Shop');
  return loadShop(lookup.shopId);
}

export function shopSettings(shop) {
  return { ...DEFAULT_SETTINGS, ...(shop.settings || {}) };
}

export function shopPricing(shop) {
  return shop.pricing || DEFAULT_PRICING;
}

/** Paper sizes the customer may choose: allowed by plan AND priced by the shop. */
export function allowedPaperSizes(shop) {
  const plan = activePlan(shop.plan);
  return plan ? plan.paperSizes : [];
}

export function shopLink(shop) {
  const base = (process.env.WEB_APP_URL || '').replace(/\/$/, '');
  return `${base}/s/${shop.slug}`;
}

/** What the shop owner sees about their own shop. */
export function ownerShopView(shop) {
  return {
    id: shop.id,
    name: shop.name,
    slug: shop.slug,
    link: shopLink(shop),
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

/** What a customer sees on the upload page. Never exposes owner details or keys. */
export function publicShopView(shop) {
  const settings = shopSettings(shop);
  const plan = activePlan(shop.plan);
  const hasUpi = Boolean(shop.upiId);
  const paymentMethods = [];
  if (settings.acceptUpi && hasUpi) paymentMethods.push('upi');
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
