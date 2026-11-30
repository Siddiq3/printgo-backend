// Lambda entry for the WebSocket API.
// Connect: wss://.../<stage>?token=<owner JWT or agent token>
// Messages from client: {"action":"ping"}  → {"type":"pong"}
// Server pushes: job.queued (agents), job.updated (owners), job.cancelled,
//                printers.updated, plan.updated, agent.paired, agent.printers, agent.revoked
import { put, del, get, keys, update } from './lib/db.mjs';
import { ttlInDays, nowIso } from './lib/time.mjs';
import { sendToConnection } from './lib/push.mjs';
import { ownerFromToken, agentFromToken } from './services/auth.mjs';

const ok = { statusCode: 200, body: 'ok' };

export async function handler(event) {
  const { routeKey, connectionId } = event.requestContext;

  try {
    if (routeKey === '$connect') {
      const token = event.queryStringParameters?.token;
      const who = ownerFromToken(token) || (await agentFromToken(token));
      if (!who) return { statusCode: 401, body: 'unauthorized' };
      const item = { shopId: who.shopId, role: who.role, agentId: who.agentId, connectionId, connectedAt: nowIso(), ttl: ttlInDays(1) };
      await Promise.all([put({ ...keys.conn(connectionId), ...item }), put({ ...keys.shopConn(who.shopId, connectionId), ...item })]);
      if (who.role === 'agent') {
        await update(keys.agent(who.shopId, who.agentId), { set: { lastSeenAt: nowIso() } }).catch(() => {});
      }
      return ok;
    }

    if (routeKey === '$disconnect') {
      const conn = await get(keys.conn(connectionId));
      await del(keys.conn(connectionId));
      if (conn) await del(keys.shopConn(conn.shopId, connectionId));
      return ok;
    }

    // $default: any message
    let msg = {};
    try {
      msg = JSON.parse(event.body || '{}');
    } catch {
      /* ignore */
    }
    const conn = await get(keys.conn(connectionId));
    if (!conn) return { statusCode: 401, body: 'unknown connection' };

    if (conn.role === 'agent' && conn.agentId) {
      await update(keys.agent(conn.shopId, conn.agentId), { set: { lastSeenAt: nowIso() } }).catch(() => {});
    }
    if (msg.action === 'ping') {
      await sendToConnection(connectionId, 'pong', { serverTime: nowIso() });
    }
    return ok;
  } catch (err) {
    console.error('ws error', routeKey, err);
    return { statusCode: 500, body: 'error' };
  }
}
