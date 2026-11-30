// S3 presigned URLs for customer files. Files auto-delete via bucket lifecycle.
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const s3 = new S3Client({});
const BUCKET = process.env.BUCKET_NAME;

export const fileKey = (shopId, jobId, index, ext) => `jobs/${shopId}/${jobId}/${index}.${ext}`;

export function uploadUrl(key, contentType, expiresIn = 15 * 60) {
  return getSignedUrl(s3, new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: contentType }), { expiresIn });
}

export function downloadUrl(key, fileName, expiresIn = 15 * 60) {
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: key,
      ResponseContentDisposition: fileName ? `attachment; filename="${fileName.replace(/["\\\r\n]/g, '_')}"` : undefined,
    }),
    { expiresIn },
  );
}

/** Returns { size, contentType } or null if the object is missing. */
export async function headFile(key) {
  try {
    const res = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return { size: res.ContentLength, contentType: res.ContentType };
  } catch (err) {
    if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

export async function deleteFile(key) {
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}
