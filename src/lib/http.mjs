// Small HTTP helpers shared by all routes (no AWS SDK imports: safe to unit test).

export class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const badRequest = (code, message, extra) => new HttpError(400, code, message, extra);
export const unauthorized = (message = 'Login required') => new HttpError(401, 'unauthorized', message);
export const forbidden = (code = 'forbidden', message) => new HttpError(403, code, message);
export const notFound = (what = 'Resource') => new HttpError(404, 'not_found', `${what} not found`);
export const conflict = (code, message) => new HttpError(409, code, message);

export function json(statusCode, body, headers = {}) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? '' : JSON.stringify(body),
  };
}

export function errorResponse(err) {
  if (err instanceof HttpError) {
    return json(err.status, { error: err.code, message: err.message, ...(err.extra || {}) });
  }
  console.error('Unhandled error', err);
  return json(500, { error: 'internal_error', message: 'Something went wrong' });
}

export function rawBody(event) {
  if (!event.body) return '';
  return event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
}

export function parseBody(event) {
  const raw = rawBody(event);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') throw new Error('not an object');
    return parsed;
  } catch {
    throw badRequest('invalid_json', 'Request body must be a JSON object');
  }
}

export function header(event, name) {
  const headers = event.headers || {};
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/** Strip the stage prefix (/dev, /prod) that HTTP API adds to rawPath for named stages. */
export function routePath(event) {
  let path = event.rawPath || event.path || '/';
  const stage = event.requestContext?.stage;
  if (stage && stage !== '$default' && (path === `/${stage}` || path.startsWith(`/${stage}/`))) {
    path = path.slice(stage.length + 1) || '/';
  }
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

/**
 * Tiny router. Routes look like 'GET /owner/jobs/:id'.
 * Returns { handler, params } or null.
 */
export function createRouter(routes) {
  const compiled = Object.entries(routes).map(([key, handler]) => {
    const [method, pattern] = key.split(' ');
    const names = [];
    const regex = new RegExp(
      '^' +
        pattern.replace(/:([a-zA-Z]+)/g, (_, n) => {
          names.push(n);
          return '([^/]+)';
        }) +
        '$',
    );
    return { method, regex, names, handler };
  });

  return function match(method, path) {
    let pathMatched = false;
    for (const r of compiled) {
      const m = path.match(r.regex);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1])));
      return { handler: r.handler, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  };
}

// ---------- validation helpers ----------

export function str(value, field, { min = 1, max = 200, optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    throw badRequest('invalid_field', `${field} is required`, { field });
  }
  if (typeof value !== 'string') throw badRequest('invalid_field', `${field} must be text`, { field });
  const v = value.trim();
  if (v.length < min || v.length > max) {
    throw badRequest('invalid_field', `${field} must be ${min}-${max} characters`, { field });
  }
  return v;
}

export function int(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER, optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    throw badRequest('invalid_field', `${field} is required`, { field });
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw badRequest('invalid_field', `${field} must be a whole number between ${min} and ${max}`, { field });
  }
  return n;
}

export function oneOf(value, field, allowed, { optional = false, fallback } = {}) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    if (optional) return undefined;
    throw badRequest('invalid_field', `${field} is required`, { field });
  }
  if (!allowed.includes(value)) {
    throw badRequest('invalid_field', `${field} must be one of: ${allowed.join(', ')}`, { field });
  }
  return value;
}

export function email(value, field = 'email') {
  const v = str(value, field, { max: 254 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw badRequest('invalid_field', 'Enter a valid email', { field });
  return v;
}

export function phone(value, field = 'phone', { optional = false } = {}) {
  if ((value === undefined || value === null || value === '') && optional) return undefined;
  const digits = String(value ?? '').replace(/[^\d]/g, '').replace(/^91(?=\d{10}$)/, '');
  if (!/^[6-9]\d{9}$/.test(digits)) throw badRequest('invalid_field', 'Enter a valid 10-digit mobile number', { field });
  return digits;
}
