// Lambda entry for the REST API (HTTP API, /{proxy+}).
import { createRouter, routePath, json, errorResponse } from './lib/http.mjs';
import * as auth from './routes/auth.mjs';
import * as owner from './routes/owner.mjs';
import * as pub from './routes/public.mjs';
import * as agent from './routes/agent.mjs';
import * as sub from './routes/subscription.mjs';

export const routes = {
  'GET /health': async () => json(200, { ok: true, service: 'printgo-backend' }),
  'GET /plans': pub.plans,

  // owner auth
  'POST /auth/signup': auth.signup,
  'POST /auth/login': auth.login,

  // owner admin panel
  'GET /owner/shop': owner.getShop,
  'PATCH /owner/shop': owner.updateShop,
  'POST /owner/shop/rotate-key': owner.rotateShopKey,
  'POST /owner/password': owner.changePassword,
  'GET /owner/agents': owner.listAgents,
  'DELETE /owner/agents/:id': owner.removeAgent,
  'PUT /owner/printers': owner.setPrinters,
  'GET /owner/jobs': owner.listJobs,
  'GET /owner/jobs/:id': owner.getJob,
  'POST /owner/jobs/:id/approve': owner.approveJob,
  'POST /owner/jobs/:id/reject': owner.rejectJob,
  'POST /owner/jobs/:id/retry': owner.retryJob,
  'GET /owner/stats': owner.stats,

  // owner billing (Cashfree)
  'GET /owner/subscription': sub.getSubscription,
  'POST /owner/subscription/checkout': sub.checkout,
  'POST /owner/subscription/verify': sub.verify,
  'POST /webhooks/cashfree': sub.webhook,

  // customer upload page
  'GET /public/shops/:slug': pub.getShop,
  'POST /public/shops/:slug/quote': pub.quote,
  'POST /public/shops/:slug/jobs': pub.createJob,
  'GET /public/jobs/:id': pub.getJob,
  'POST /public/jobs/:id/submit': pub.submitJob,
  'POST /public/jobs/:id/paid': pub.markPaid,
  'POST /public/jobs/:id/cancel': pub.cancelJob,

  // Windows agent
  'POST /agent/pair': agent.pair,
  'GET /agent/me': agent.me,
  'POST /agent/printers': agent.reportPrinters,
  'POST /agent/heartbeat': agent.heartbeat,
  'GET /agent/jobs': agent.pendingJobs,
  'POST /agent/jobs/:id/claim': agent.claimJob,
  'POST /agent/jobs/:id/complete': agent.completeJob,
  'POST /agent/jobs/:id/fail': agent.failJob,
};

const match = createRouter(routes);

export async function handler(event) {
  const method = event.requestContext?.http?.method || event.httpMethod || 'GET';
  if (method === 'OPTIONS') return json(204);
  const path = routePath(event);
  try {
    const found = match(method, path);
    if (!found) return json(404, { error: 'not_found', message: `No route ${method} ${path}` });
    if (found.methodNotAllowed) return json(405, { error: 'method_not_allowed' });
    return await found.handler(event, found.params);
  } catch (err) {
    return errorResponse(err);
  }
}
