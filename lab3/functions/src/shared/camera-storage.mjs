import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const MAX_FRAME_BYTES = 1048576;
export const UPLOAD_URL_TTL_SECONDS = 300;
export const IMAGE_URL_TTL_SECONDS = 600;

const s3 = new S3Client({});

function bucketName() {
  const name = process.env.CAMERA_BUCKET;
  if (!name) throw new Error('CAMERA_BUCKET must be set');
  return name;
}

export async function presignFrameUpload({ objectKey, contentType, sizeBytes }) {
  const command = new PutObjectCommand({
    Bucket: bucketName(),
    Key: objectKey,
    ContentType: contentType,
    ContentLength: sizeBytes,
    IfNoneMatch: '*',
  });
  return getSignedUrl(s3, command, {
    expiresIn: UPLOAD_URL_TTL_SECONDS,
    signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']),
  });
}

export async function presignFrameDownload(objectKey) {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: bucketName(), Key: objectKey }), {
    expiresIn: IMAGE_URL_TTL_SECONDS,
  });
}

export async function describeFrame(objectKey) {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucketName(), Key: objectKey }));
    return { exists: true, sizeBytes: head.ContentLength, contentType: head.ContentType };
  } catch (error) {
    const status = error.$metadata?.httpStatusCode;
    if (error.name === 'NotFound' || status === 404) return { exists: false };
    if (status === 403) throw new Error(`access to camera object ${objectKey} denied (HTTP 403)`);
    throw error;
  }
}
