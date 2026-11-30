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

const rawClient = new Minio.Client({
  endPoint: MINIO_ENDPOINT || 'localhost',
  port: parseInt(MINIO_PORT) || 9000,
  useSSL: NODE_ENV === 'production',
  accessKey: MINIO_ACCESS_KEY || 'minioadmin',
  secretKey: MINIO_SECRET_KEY || 'minioadmin',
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

// The bucket contains medical documents and must never be publicly readable.
// Remove any legacy public-read policy on every startup. If MinIO cannot confirm
// that the policy is removed, production startup fails closed.
async function initializeBucket() {
  const bucketExists = await minioClient.bucketExists(bucketName);
  if (!bucketExists) {
    await minioClient.makeBucket(bucketName);
    console.log(`Created private bucket: ${bucketName}`);
  }

  try {
    await minioClient.removeBucketPolicy(bucketName);
    console.log(`Removed any public bucket policy from ${bucketName}`);
  } catch (error) {
    if (error && error.code === 'NoSuchBucketPolicy') {
      console.log(`Bucket ${bucketName} has no public policy`);
      return;
    }
    throw error;
  }
}

initializeBucket().catch((error) => {
  console.error('Failed to enforce private MinIO bucket policy:', error);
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
  // Get file URL
  getFileUrl: (filename) => {
    return `${NODE_ENV === 'production' ? 'https' : 'http'}://${MINIO_ENDPOINT || 'localhost'}:${MINIO_PORT || 9000}/${bucketName}/${filename}`;
  },
};
