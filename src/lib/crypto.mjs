// Auth + id helpers on Web Crypto (works in Cloudflare Workers and Node 20+).
const enc = new TextEncoder();

export function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => Uint8Array.from(hex.match(/.{2}/g) || [], (h) => parseInt(h, 16));

/** Constant-time string compare. */
export function safeEqual(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

/** HMAC-SHA256 of data; output 'b64url' (default) or 'base64'. */
export async function hmac(secret, data, output = 'b64url') {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data));
  if (output === 'base64') {
    let s = '';
    for (const b of new Uint8Array(sig)) s += String.fromCharCode(b);
    return btoa(s);
  }
  return b64url(sig);
}

export async function sha256(value) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(value)));
}

// ---------- passwords (PBKDF2-SHA256; 100k is the Workers maximum) ----------
const ITERATIONS = 100_000;

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt, ITERATIONS);
  return `pbkdf2$${ITERATIONS}$${toHex(salt)}$${toHex(bits)}`;
}

export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [scheme, iter, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'pbkdf2' || !iter || !saltHex || !hashHex) return false;
  const bits = await pbkdf2(password, fromHex(saltHex), Number(iter));
  return safeEqual(toHex(bits), hashHex);
}

// ---------- JWT (HS256) ----------

export async function signJwt(payload, secret, { expiresInSec = 60 * 60 * 24 * 30 } = {}) {
  if (!secret) throw new Error('JWT secret missing');
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify({ ...payload, iat: now, exp: now + expiresInSec })));
  return `${header}.${body}.${await hmac(secret, `${header}.${body}`)}`;
}

export async function verifyJwt(token, secret) {
  if (!token || !secret) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  if (!safeEqual(await hmac(secret, `${header}.${body}`), sig)) return null;
  try {
    const head = JSON.parse(new TextDecoder().decode(fromB64url(header)));
    if (head.alg !== 'HS256') return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------- signed, expiring tokens (file links) ----------

export async function signToken(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  return `${body}.${await hmac(secret, `file.${body}`)}`;
}

export async function verifyToken(token, secret) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig || !safeEqual(await hmac(secret, `file.${body}`), sig)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------- ids / codes ----------

export const newId = () => crypto.randomUUID();

/** Uniform random integer in [0, max). */
export function randomInt(max) {
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf);
  while (buf[0] >= limit);
  return buf[0] % max;
}

export const newAgentToken = () => `pga_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;

/** 6-digit shop key typed into the Windows agent. */
export const newShopKey = () => String(randomInt(1_000_000)).padStart(6, '0');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L

/** Short code shown to the customer and on the counter, e.g. "K7P2". */
export function newJobCode(length = 4) {
  let out = '';
  for (let i = 0; i < length; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}
