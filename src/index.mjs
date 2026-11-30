// PrintGo API on Cloudflare Workers: REST routes, file links, live WebSocket and hourly cleanup.
import { createRouter, json, errorResponse, CORS } from './lib/http.mjs';
import { handleFile } from './lib/files.mjs';
import { ownerFromToken, agentFromToken } from './services/auth.mjs';
import * as auth from './routes/auth.mjs';
import * as owner from './routes/owner.mjs';
import * as pub from './routes/public.mjs';
import * as agent from './routes/agent.mjs';
import * as sub from './routes/subscription.mjs';

export const routes = {
  'GET /health': () => json(200, { ok: true, service: 'printgo-api' }),
  'GET /plans': pub.plans,

  'POST /auth/signup': auth.signup,
  'POST /auth/login': auth.login,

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

  'GET /owner/subscription': sub.getSubscription,
  'POST /owner/subscription/checkout': sub.checkout,
  'POST /owner/subscription/verify': sub.verify,
  'POST /webhooks/cashfree': sub.webhook,

  'GET /public/shops/:slug': pub.getShop,
  'POST /public/shops/:slug/quote': pub.quote,
  'POST /public/shops/:slug/jobs': pub.createJob,
  'GET /public/jobs/:id': pub.getJob,
  'POST /public/jobs/:id/submit': pub.submitJob,
  'POST /public/jobs/:id/paid': pub.markPaid,
  'POST /public/jobs/:id/cancel': pub.cancelJob,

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

/** wss://<host>/ws?token=<owner JWT | agent token> → the shop's ShopHub Durable Object. */
async function connectSocket(request, env) {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json(426, { error: 'upgrade_required' });
  const token = new URL(request.url).searchParams.get('token');
  const who = (await ownerFromToken(env, token)) || (await agentFromToken(env, token));
  if (!who) return json(401, { error: 'unauthorized' });
  const stub = env.HUB.get(env.HUB.idFromName(who.shopId));
  const headers = new Headers(request.headers);
  headers.set('x-role', who.role);
  if (who.agentId) headers.set('x-agent-id', who.agentId);
  return stub.fetch(new Request('https://hub/connect', { headers }));
}

export async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  try {
    if (path === '/ws') return await connectSocket(request, env);
    if (path.startsWith('/files/')) return await handleFile(request, env, decodeURIComponent(path.slice(7)));

    const found = match(request.method, path);
    if (!found) return json(404, { error: 'not_found', message: `No route ${request.method} ${path}` });
    if (found.methodNotAllowed) return json(405, { error: 'method_not_allowed' });
    return await found.handler({ req: request, env, ctx, url, origin: url.origin, params: found.params });
  } catch (err) {
    return errorResponse(err);
  }
}

/** Hourly: delete customer files past retention, old jobs, usage rows and rate-limit rows. */
export async function cleanup(env, now = Date.now()) {
  const fileCutoff = now - Number(env.FILE_RETENTION_HOURS || 24) * 3600 * 1000;
  let cursor;
  let deleted = 0;
  do {
    const page = await env.FILES.list({ prefix: 'jobs/', cursor, limit: 1000 });
    const old = page.objects.filter((o) => new Date(o.uploaded).getTime() < fileCutoff).map((o) => o.key);
    if (old.length) {
      await env.FILES.delete(old);
      deleted += old.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const jobCutoff = new Date(now - Number(env.JOB_RETENTION_DAYS || 90) * 86400000).toISOString();
  const usageCutoff = new Date(now - 40 * 86400000).toISOString().slice(0, 10);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM jobs WHERE created_at < ?').bind(jobCutoff),
    // orders abandoned mid-upload
    env.DB.prepare("UPDATE jobs SET status = 'cancelled' WHERE status = 'uploading' AND created_at < ?").bind(new Date(now - 6 * 3600 * 1000).toISOString()),
    env.DB.prepare('DELETE FROM usage WHERE day < ?').bind(usageCutoff),
    env.DB.prepare('DELETE FROM rate_limits WHERE expires_at < ?').bind(now),
  ]);
  return { deletedFiles: deleted };
}

export default {
  fetch: handleRequest,
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanup(env).then((r) => console.log('cleanup', r)));
  },
};

/**
 * One per shop. Holds the WebSockets of its PCs ("agent") and owner panels ("owner").
 * Uses WebSocket hibernation, and answers {"action":"ping"} automatically, so idle
 * connections cost almost nothing.
 */
export class ShopHub {
  constructor(state) {
    this.state = state;
    try {
      state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"action":"ping"}', '{"type":"pong"}'));
    } catch {
      /* not available in local tests */
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/connect') {
      const role = request.headers.get('x-role') === 'agent' ? 'agent' : 'owner';
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server, [role]);
      server.serializeAttachment({ role, agentId: request.headers.get('x-agent-id') });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === '/push' && request.method === 'POST') {
      const { type, data, roles } = await request.json();
      const message = JSON.stringify({ type, data, at: new Date().toISOString() });
      const sockets = roles?.length ? roles.flatMap((r) => this.state.getWebSockets(r)) : this.state.getWebSockets();
      let sent = 0;
      for (const ws of sockets) {
        try {
          ws.send(message);
          sent++;
        } catch {
          /* closed */
        }
      }
      return new Response(JSON.stringify({ sent }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  }

  webSocketMessage() {
    // clients only send pings, which are auto-answered
  }

  webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      /* already closed */
    }
  }
}
