// Customer files live in R2 (no egress fees). Instead of S3 presigned URLs, the Worker
// hands out short-lived signed links to its own /files/<token> route, which streams to/from R2.
import { signToken, verifyToken } from './crypto.mjs';
import { HttpError, CORS } from './http.mjs';

export const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;

export const fileKey = (shopId, jobId, index, ext) => `jobs/${shopId}/${jobId}/${index}.${ext}`;

export async function uploadUrl(env, origin, key, contentType, size) {
  const token = await signToken({ k: key, op: 'put', ct: contentType, sz: size, exp: Date.now() + 30 * 60 * 1000 }, env.JWT_SECRET);
  return `${origin}/files/${token}`;
}

export async function downloadUrl(env, origin, key, name) {
  const token = await signToken({ k: key, op: 'get', n: name, exp: Date.now() + 15 * 60 * 1000 }, env.JWT_SECRET);
  return `${origin}/files/${token}`;
}

/** PUT /files/:token (customer upload) and GET /files/:token (agent download). */
export async function handleFile(request, env, token) {
  const t = await verifyToken(token, env.JWT_SECRET);
  if (!t) throw new HttpError(403, 'link_expired', 'This link has expired. Start again.');

  if (request.method === 'PUT') {
    if (t.op !== 'put') throw new HttpError(405, 'method_not_allowed', 'Upload not allowed on this link');
    const type = (request.headers.get('content-type') || '').split(';')[0].trim();
    if (type !== t.ct) throw new HttpError(400, 'wrong_type', 'File type does not match');
    const length = Number(request.headers.get('content-length'));
    if (!length || length > MAX_UPLOAD_BYTES) throw new HttpError(413, 'file_too_large', 'Each file must be under 30 MB');
    if (Math.abs(length - t.sz) > 1024) throw new HttpError(400, 'upload_mismatch', 'File size does not match');
    await env.FILES.put(t.k, request.body, { httpMetadata: { contentType: t.ct } });
    return new Response(null, { status: 200, headers: CORS });
  }

  if (request.method === 'GET') {
    if (t.op !== 'get') throw new HttpError(405, 'method_not_allowed', 'Download not allowed on this link');
    const obj = await env.FILES.get(t.k);
    if (!obj) throw new HttpError(404, 'not_found', 'File not found (it may have been deleted after printing)');
    const name = String(t.n || 'file').replace(/["\\\r\n]/g, '_');
    return new Response(obj.body, {
      headers: {
        ...CORS,
        'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
        'content-length': String(obj.size),
        'content-disposition': `attachment; filename="${name}"`,
        'cache-control': 'no-store',
      },
    });
  }
  throw new HttpError(405, 'method_not_allowed', 'Use GET or PUT');
}

export const headFile = async (env, key) => {
  const obj = await env.FILES.head(key);
  return obj ? { size: obj.size } : null;
};

export async function deleteFiles(env, keys) {
  if (keys.length) await env.FILES.delete(keys);
}
