// Resolve who is calling: shop owner (JWT) or paired Windows agent (opaque token).
import { header, unauthorized } from '../lib/http.mjs';
import { verifyJwt, sha256 } from '../lib/crypto.mjs';
import { get, keys } from '../lib/db.mjs';

function bearer(event) {
  const value = header(event, 'authorization') || '';
  const m = value.match(/^(Bearer|Agent)\s+(.+)$/i);
  return m ? m[2].trim() : null;
}

export function ownerFromToken(token) {
  const payload = verifyJwt(token, process.env.JWT_SECRET);
  if (!payload || payload.role !== 'owner' || !payload.sub) return null;
  return { shopId: payload.sub, role: 'owner' };
}

export function requireOwner(event) {
  const owner = ownerFromToken(bearer(event));
  if (!owner) throw unauthorized();
  return owner;
}

export async function agentFromToken(token) {
  if (!token || !token.startsWith('pga_')) return null;
  const lookup = await get(keys.agentToken(sha256(token)));
  if (!lookup) return null;
  return { shopId: lookup.shopId, agentId: lookup.agentId, role: 'agent' };
}

export async function requireAgent(event) {
  const agent = await agentFromToken(bearer(event));
  if (!agent) throw unauthorized('Agent not paired or token revoked');
  return agent;
}
