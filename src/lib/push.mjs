// Live events to a shop's connected PCs and owner panels, through its ShopHub Durable Object.
// Never throws: a failed push must not fail the API call (agents also poll).
export async function pushToShop(env, shopId, type, data, roles) {
  try {
    const stub = env.HUB.get(env.HUB.idFromName(shopId));
    await stub.fetch('https://hub/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type, data, roles }),
    });
  } catch (err) {
    console.warn('push failed', err?.message);
  }
}
