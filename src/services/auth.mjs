// Who is calling: shop owner (JWT) or a paired Windows agent (opaque token).
import { unauthorized } from '../lib/http.mjs';
import { verifyJwt, sha256 } from '../lib/crypto.mjs';

export function bearer(request) {
  const value = request.headers.get('authorization') || '';
  const m = value.match(/^(Bearer|Agent)\s+(.+)$/i);
  return m ? m[2].trim() : null;
}

export async function ownerFromToken(env, token) {
  const payload = await verifyJwt(token, env.JWT_SECRET);
  if (!payload || payload.role !== 'owner' || !payload.sub) return null;
  return { shopId: payload.sub, role: 'owner' };
}

export async function requireOwner(c) {
  const owner = await ownerFromToken(c.env, bearer(c.req));
  if (!owner) throw unauthorized();
  return owner;
}

export async function agentFromToken(env, token) {
  if (!token || !token.startsWith('pga_')) return null;
  const row = await env.DB.prepare('SELECT id, shop_id FROM agents WHERE token_hash = ?').bind(await sha256(token)).first();
  return row ? { shopId: row.shop_id, agentId: row.id, role: 'agent' } : null;
}

export async function requireAgent(c) {
  const agent = await agentFromToken(c.env, bearer(c.req));
  if (!agent) throw unauthorized('Agent not paired or token revoked');
  return agent;
}
