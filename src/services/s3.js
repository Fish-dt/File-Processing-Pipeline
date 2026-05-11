const {
    S3Client,
    GetObjectCommand,
    DeleteObjectCommand,
    HeadObjectCommand,
  } = require('@aws-sdk/client-s3');
  const { Upload } = require('@aws-sdk/lib-storage');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const { v4: uuidv4 } = require('uuid');
  const path = require('path');
  const logger = require('../utils/logger');
  
  const s3 = new S3Client({
    region: process.env.AWS_REGION,
    ...(process.env.NODE_ENV === 'development' && {
      endpoint: process.env.S3_ENDPOINT || 'http://localhost:4566', // LocalStack
      forcePathStyle: true,
    }),
  });
  
  const BUCKET = process.env.S3_BUCKET_NAME;
  
  /**
   * Upload a readable stream to S3.
   * Returns the S3 key.
   */
  async function uploadStream({ stream, originalName, mimeType, userId }) {
    const ext = path.extname(originalName);
    const key = `uploads/${userId}/${uuidv4()}${ext}`;
  
    const upload = new Upload({
      client: s3,
      params: {
        Bucket: BUCKET,
        Key: key,
        Body: stream,
        ContentType: mimeType,
        Metadata: { originalName, userId },
      },
      queueSize: 4,
      partSize: 5 * 1024 * 1024, // 5 MB parts
    });
  
    upload.on('httpUploadProgress', ({ loaded, total }) => {
      logger.debug({ key, loaded, total }, 's3 upload progress');
    });
  
    await upload.done();
    logger.info({ key }, 'File uploaded to S3');
    return key;
  }
  
  /**
   * Upload a Buffer to S3 (for processed artifacts like thumbnails).
   */
  async function uploadBuffer({ buffer, key, mimeType }) {
    const upload = new Upload({
      client: s3,
      params: { Bucket: BUCKET, Key: key, Body: buffer, ContentType: mimeType },
    });
    await upload.done();
    logger.info({ key }, 'Artifact uploaded to S3');
    return key;
  }
  
  /**
   * Generate a presigned GET URL for temporary access.
   */
  async function getPresignedUrl(key, expiresIn = parseInt(process.env.S3_PRESIGNED_URL_EXPIRY || '3600')) {
    const command = new GetObjectCommand({ Bucket: BUCKET, Key: key });
    return getSignedUrl(s3, command, { expiresIn });
  }
  
  /**
   * Download an object as a Buffer (for worker processing).
   */
  async function downloadBuffer(key) {
    const { Body } = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const chunks = [];
    for await (const chunk of Body) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  
  /**
   * Delete an object.
   */
  async function deleteObject(key) {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
    logger.info({ key }, 'S3 object deleted');
  }
  
  /**
   * Check if an object exists.
   */
  async function objectExists(key) {
    try {
      await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
      return true;
    } catch {
      return false;
    }
  }
  
  module.exports = { uploadStream, uploadBuffer, getPresignedUrl, downloadBuffer, deleteObject, objectExists };