const Minio = require('minio');
const dotenv = require('dotenv');

dotenv.config();

const {
  MINIO_ENDPOINT,
  MINIO_PORT,
  MINIO_ACCESS_KEY,
  MINIO_SECRET_KEY,
  MINIO_BUCKET,
  NODE_ENV,
} = process.env;

const DEFAULT_MINIO_ACCESS_KEY = 'minioadmin';

/**
 * The MinIO client used to fall back to the well-known minioadmin/minioadmin
 * pair, so a production deployment with no MINIO_* variables silently ran on
 * default credentials. Refuse to boot in production instead.
 *
 * Version note: minio 8.0.7 is the latest release and is above the 7.1.3 floor
 * that fixed the old advisories, but its own dependency tree still carries three
 * high advisories (minio -> query-string -> decode-uri-component, and
 * stream-json). Neither override is compatible: stream-json >= 3.6 dropped the
 * jsonl/Parser.js path minio requires, and decode-uri-component 0.5.x is
 * ESM-only, so minio fails to load. The vulnerable code paths are object tagging
 * (query-string) and bucket notifications (stream-json), and this codebase uses
 * neither. Re-check on every minio release before adding either feature.
 */
function resolveMinioCredentials() {
  const accessKey = MINIO_ACCESS_KEY || DEFAULT_MINIO_ACCESS_KEY;
  const secretKey = MINIO_SECRET_KEY || DEFAULT_MINIO_ACCESS_KEY;

  if (
    NODE_ENV === 'production' &&
    (accessKey === DEFAULT_MINIO_ACCESS_KEY || secretKey === DEFAULT_MINIO_ACCESS_KEY)
  ) {
    throw new Error(
      'MINIO_ACCESS_KEY and MINIO_SECRET_KEY must be set in production; refusing the default minioadmin credentials'
    );
  }

  return { accessKey, secretKey };
}

const rawClient = new Minio.Client({
  endPoint: MINIO_ENDPOINT || 'localhost',
  port: parseInt(MINIO_PORT) || 9000,
  useSSL: NODE_ENV === 'production',
  accessKey: resolveMinioCredentials().accessKey,
  secretKey: resolveMinioCredentials().secretKey,
});

const bucketName = MINIO_BUCKET || 'medchat-files';

// Controllers call putObject/getObject/removeObject AWS-SDK style
// ({ Bucket, Key, ... }, callback); the minio 7.x client expects
// (bucket, key, ...). Accept both forms here so every caller works.
const isParams = (a) => a && typeof a === 'object' && !Buffer.isBuffer(a);
const withCb = (promise, cb) => {
  if (typeof cb !== 'function') return promise;
  promise.then((res) => cb(null, res), (err) => cb(err));
  return undefined;
};
const adapters = {
  putObject(a, ...rest) {
    if (!isParams(a)) return rawClient.putObject(a, ...rest);
    const cb = rest.find((x) => typeof x === 'function');
    const meta = a.ContentType ? { 'Content-Type': a.ContentType } : {};
    return withCb(rawClient.putObject(a.Bucket, a.Key, a.Body, a.ContentLength, meta), cb);
  },
  getObject(a, ...rest) {
    if (!isParams(a)) return rawClient.getObject(a, ...rest);
    const cb = rest.find((x) => typeof x === 'function');
    return withCb(rawClient.getObject(a.Bucket, a.Key), cb);
  },
  removeObject(a, ...rest) {
    if (!isParams(a)) return rawClient.removeObject(a, ...rest);
    const cb = rest.find((x) => typeof x === 'function');
    return withCb(rawClient.removeObject(a.Bucket, a.Key), cb);
  },
};
const minioClient = new Proxy(rawClient, {
  get(target, prop) {
    if (adapters[prop]) return adapters[prop];
    const v = target[prop];
    return typeof v === 'function' ? v.bind(target) : v;
  },
});

// Bucket creation is private by default. Production compose runs the
// minio-init one-shot service before the API and applies "mc anonymous set none"
// so legacy public-read policies are removed using the supported MinIO client.
async function initializeBucket() {
  const bucketExists = await minioClient.bucketExists(bucketName);
  if (!bucketExists) {
    await minioClient.makeBucket(bucketName);
    console.log(`Created private bucket: ${bucketName}`);
  }
}

initializeBucket().catch((error) => {
  console.error('Failed to initialize private MinIO bucket:', error);
  if (NODE_ENV === 'production') process.exit(1);
});

module.exports = {
  minioClient,
  bucketName,
  // File types
  FILE_TYPES: {
    DOCTOR_UPLOAD: 'doctor-upload',
    PATIENT_UPLOAD: 'patient-upload',
    AVATAR: 'avatar',
    DOCUMENT: 'document',
    IMAGE: 'image',
    AUDIO: 'audio',
    VIDEO: 'video',
  },

};
