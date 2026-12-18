'use strict';

const {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');
const dotenv = require('dotenv');
const { isProductionLike } = require('../utils/runtimeEnvironment');

dotenv.config();

const {
  MINIO_ENDPOINT,
  MINIO_PORT,
  MINIO_ACCESS_KEY,
  MINIO_SECRET_KEY,
  MINIO_BUCKET,
  MINIO_REGION,
  MINIO_USE_SSL,
  NODE_ENV,
} = process.env;

const port = Number.parseInt(MINIO_PORT || '9000', 10);
// TLS is opt-in because production Compose terminates TLS at nginx and
// talks to MinIO over the private Docker network using HTTP. Remote MinIO
// deployments should set MINIO_ENDPOINT to an explicit https:// URL or
// MINIO_USE_SSL=true when supplying a hostname only.
const protocol = MINIO_USE_SSL === 'true' ? 'https' : 'http';
const configuredEndpoint = MINIO_ENDPOINT || 'localhost';
if (isProductionLike() && !MINIO_ENDPOINT) {
  throw new Error('MINIO_ENDPOINT must be explicitly configured in production');
}
const hasExplicitScheme = configuredEndpoint.startsWith('http://')
  || configuredEndpoint.startsWith('https://');
const endpoint = hasExplicitScheme
  ? configuredEndpoint
  : `${protocol}://${configuredEndpoint}:${port}`;

const accessKeyId = MINIO_ACCESS_KEY || (isProductionLike() ? '' : 'minioadmin');
const secretAccessKey = MINIO_SECRET_KEY || (isProductionLike() ? '' : 'minioadmin');
if (!accessKeyId || !secretAccessKey) {
  throw new Error('MINIO_ACCESS_KEY and MINIO_SECRET_KEY are required in production');
}

const s3Client = new S3Client({
  endpoint,
  region: MINIO_REGION || 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId,
    secretAccessKey,
  },
  maxAttempts: 3,
});

const bucketName = MINIO_BUCKET || 'medchat-files';
const isParams = (value) => value && typeof value === 'object' && !Buffer.isBuffer(value);

function withCallback(promise, callback, map = (value) => value) {
  const mapped = promise.then(map);
  if (typeof callback !== 'function') return mapped;
  mapped.then((value) => callback(null, value), (error) => callback(error));
  return undefined;
}

function objectParams(first, rest, operation) {
  if (isParams(first)) {
    return { params: first, callback: rest.find((value) => typeof value === 'function') };
  }

  const [key, bodyOrCallback, contentLength, metadata, trailingCallback] = rest;
  if (operation === 'put') {
    return {
      params: {
        Bucket: first,
        Key: key,
        Body: bodyOrCallback,
        ContentLength: contentLength,
        ContentType: metadata && (metadata['Content-Type'] || metadata['content-type']),
      },
      callback: [bodyOrCallback, contentLength, metadata, trailingCallback]
        .find((value) => typeof value === 'function'),
    };
  }

  return {
    params: { Bucket: first, Key: key },
    callback: [key, bodyOrCallback].find((value) => typeof value === 'function'),
  };
}

const minioClient = {
  async bucketExists(bucket) {
    try {
      await s3Client.send(new HeadBucketCommand({ Bucket: bucket }));
      return true;
    } catch (error) {
      if (
        error?.$metadata?.httpStatusCode === 404
        || error?.name === 'NotFound'
        || error?.name === 'NoSuchBucket'
      ) return false;
      throw error;
    }
  },

  makeBucket(bucket) {
    return s3Client.send(new CreateBucketCommand({ Bucket: bucket }));
  },

  putObject(first, ...rest) {
    const { params, callback } = objectParams(first, rest, 'put');
    return withCallback(
      s3Client.send(new PutObjectCommand(params)),
      callback,
      (result) => result.ETag,
    );
  },

  getObject(first, ...rest) {
    const { params, callback } = objectParams(first, rest, 'get');
    return withCallback(
      s3Client.send(new GetObjectCommand(params)),
      callback,
      (result) => result.Body,
    );
  },

  removeObject(first, ...rest) {
    const { params, callback } = objectParams(first, rest, 'delete');
    return withCallback(s3Client.send(new DeleteObjectCommand(params)), callback, () => undefined);
  },

  async statObject(bucket, key) {
    const result = await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return { ...result, size: result.ContentLength };
  },

  async listObjects(bucket, prefix) {
    const objects = [];
    let continuationToken;
    do {
      const result = await s3Client.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }));
      for (const item of result.Contents || []) {
        if (item.Key) objects.push({ Key: item.Key, Size: item.Size });
      }
      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);
    return objects;
  },
};

// Bucket creation is private by default. Production compose runs the
// minio-init one-shot service before the API and applies "mc anonymous set none".
async function initializeBucket() {
  const exists = await minioClient.bucketExists(bucketName);
  if (!exists) {
    await minioClient.makeBucket(bucketName);
    console.log(`Created private bucket: ${bucketName}`);
  }
}

// Bucket bootstrap is triggered by the server entry point so importing this
// module (controllers, tests) never starts network I/O as a side effect.
function startBucketInitialization() {
  return initializeBucket().catch((error) => {
    console.error('Failed to initialize private MinIO bucket:', error);
    if (isProductionLike()) process.exit(1);
  });
}

module.exports = {
  minioClient,
  bucketName,
  initializeBucket,
  startBucketInitialization,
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
