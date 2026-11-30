// Subscription plans for shops. Prices in paise (₹1 = 100 paise).
// dailyPages: null = unlimited. Pages = printed sides (copies included).

export const ALL_PAPER_SIZES = ['A4', 'A3', 'Letter', 'Legal'];

export const PLANS = {
  trial: {
    id: 'trial',
    name: 'Free trial',
    pricePaise: 0,
    days: 14,
    dailyPages: 100,
    printers: 1,
    paperSizes: ['A4'],
    dashboard: 'basic',
    purchasable: false,
  },
  basic: {
    id: 'basic',
    name: 'Basic',
    pricePaise: 14900,
    days: 30,
    dailyPages: 100,
    printers: 1,
    paperSizes: ['A4'],
    dashboard: 'basic',
    purchasable: true,
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    pricePaise: 29900,
    days: 30,
    dailyPages: 500,
    printers: 3,
    paperSizes: ['A4', 'A3'],
    dashboard: 'detailed',
    purchasable: true,
  },
  unlimited: {
    id: 'unlimited',
    name: 'Unlimited',
    pricePaise: 39900,
    days: 30,
    dailyPages: null,
    printers: 5,
    paperSizes: ALL_PAPER_SIZES,
    dashboard: 'advanced',
    purchasable: true,
  },
  unlimited_yearly: {
    id: 'unlimited_yearly',
    name: 'Unlimited Yearly',
    pricePaise: 199900,
    days: 365,
    dailyPages: null,
    printers: 5,
    paperSizes: ALL_PAPER_SIZES,
    dashboard: 'advanced',
    purchasable: true,
  },
};

const DAY_MS = 24 * 60 * 60 * 1000;

export function getPlan(planId) {
  return PLANS[planId] || null;
}

export function publicPlans() {
  return Object.values(PLANS)
    .filter((p) => p.purchasable)
    .map(({ purchasable, ...p }) => p);
}

/** Current plan of a shop, or null if expired / none. */
export function activePlan(shopPlan, now = Date.now()) {
  if (!shopPlan?.id || !shopPlan.expiresAt) return null;
  if (new Date(shopPlan.expiresAt).getTime() <= now) return null;
  return getPlan(shopPlan.id);
}

/**
 * New plan state after a successful payment.
 * - Renewing the same plan while active: extend from the current expiry.
 * - Switching plan (or after expiry): the new plan starts now. Unused days of a
 *   different active plan are carried over pro-rata by value so nobody loses money.
 */
export function applyPlanPurchase(currentPlan, planId, now = Date.now()) {
  const plan = getPlan(planId);
  if (!plan || !plan.purchasable) throw new Error(`Unknown plan ${planId}`);

  const current = activePlan(currentPlan, now);
  let start = now;
  let bonusMs = 0;

  if (current && current.id === plan.id) {
    start = new Date(currentPlan.expiresAt).getTime();
  } else if (current && current.pricePaise > 0) {
    const remainingMs = new Date(currentPlan.expiresAt).getTime() - now;
    const valuePerMsOld = current.pricePaise / (current.days * DAY_MS);
    const valuePerMsNew = plan.pricePaise / (plan.days * DAY_MS);
    bonusMs = Math.floor((remainingMs * valuePerMsOld) / valuePerMsNew);
  }

  return {
    id: plan.id,
    startedAt: new Date(now).toISOString(),
    expiresAt: new Date(start + plan.days * DAY_MS + bonusMs).toISOString(),
  };
}

export function trialPlan(now = Date.now()) {
  return {
    id: 'trial',
    startedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PLANS.trial.days * DAY_MS).toISOString(),
  };
}

export function planSummary(shopPlan, now = Date.now()) {
  const plan = getPlan(shopPlan?.id);
  const active = activePlan(shopPlan, now);
  const expiresAt = shopPlan?.expiresAt || null;
  const daysLeft = expiresAt ? Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / DAY_MS)) : 0;
  return {
    id: plan?.id || null,
    name: plan?.name || null,
    active: Boolean(active),
    expiresAt,
    daysLeft,
    limits: plan
      ? { dailyPages: plan.dailyPages, printers: plan.printers, paperSizes: plan.paperSizes, dashboard: plan.dashboard }
      : null,
  };
}
