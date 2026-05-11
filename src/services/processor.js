/**
 * Core processing logic called by the worker.
 * Each handler receives the raw S3 buffer and returns an array of result objects.
 */

const sharp = require('sharp');
const path  = require('path');
const s3    = require('../services/s3');
const logger = require('../utils/logger');

const THUMB_W = parseInt(process.env.THUMBNAIL_WIDTH  || '320');
const THUMB_H = parseInt(process.env.THUMBNAIL_HEIGHT || '240');

/**
 * Dispatch to the right processor based on MIME type.
 */
async function processFile({ jobId, s3Key, mimeType }) {
  logger.info({ jobId, mimeType }, 'Starting file processing');

  const buffer = await s3.downloadBuffer(s3Key);

  if (mimeType.startsWith('image/')) {
    return processImage({ jobId, s3Key, buffer, mimeType });
  }
  if (mimeType === 'application/pdf') {
    return processPdf({ jobId, s3Key, buffer });
  }

  throw new Error(`No processor available for ${mimeType}`);
}

// -- Image processor ----------------------------------------------------------

async function processImage({ jobId, s3Key, buffer, mimeType }) {
  const results = [];
  const baseName = path.basename(s3Key, path.extname(s3Key));
  const dir      = path.dirname(s3Key).replace('uploads/', 'processed/');

  // 1. Generate thumbnail
  const thumbKey = `${dir}/${baseName}_thumb.webp`;
  const thumbBuf = await sharp(buffer)
    .resize(THUMB_W, THUMB_H, { fit: 'cover', position: 'centre' })
    .webp({ quality: 80 })
    .toBuffer();

  await s3.uploadBuffer({ buffer: thumbBuf, key: thumbKey, mimeType: 'image/webp' });
  results.push({ result_type: 'thumbnail', s3_key: thumbKey, payload: { width: THUMB_W, height: THUMB_H } });

  // 2. Extract metadata
  const meta = await sharp(buffer).metadata();
  results.push({
    result_type: 'metadata',
    s3_key: null,
    payload: {
      width:       meta.width,
      height:      meta.height,
      format:      meta.format,
      channels:    meta.channels,
      hasAlpha:    meta.hasAlpha,
      colorspace:  meta.space,
      sizeMB:      +(buffer.length / 1024 / 1024).toFixed(2),
    },
  });

  // 3. Create a web-optimised version (JPEG ≤ 1920px)
  if (mimeType !== 'image/webp') {
    const webKey = `${dir}/${baseName}_web.webp`;
    const webBuf = await sharp(buffer)
      .resize(1920, 1920, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer();

    await s3.uploadBuffer({ buffer: webBuf, key: webKey, mimeType: 'image/webp' });
    results.push({ result_type: 'web_optimised', s3_key: webKey, payload: { maxDimension: 1920 } });
  }

  logger.info({ jobId, resultsCount: results.length }, 'Image processing done');
  return results;
}

// -- PDF processor ------------------------------------------------------------

async function processPdf({ jobId, s3Key, buffer }) {
  const results = [];

  // Extract basic PDF info without native binaries
  // In production swap this section for a pdf-lib / pdfjs-dist extraction
  const raw = buffer.toString('latin1');

  const pageMatch    = raw.match(/\/Type\s*\/Page[^s]/g);
  const authorMatch  = raw.match(/\/Author\s*\(([^)]+)\)/);
  const titleMatch   = raw.match(/\/Title\s*\(([^)]+)\)/);
  const creatorMatch = raw.match(/\/Creator\s*\(([^)]+)\)/);

  const metadata = {
    pageCount:  pageMatch ? pageMatch.length : null,
    author:     authorMatch  ? authorMatch[1]  : null,
    title:      titleMatch   ? titleMatch[1]   : null,
    creator:    creatorMatch ? creatorMatch[1] : null,
    sizeMB:     +(buffer.length / 1024 / 1024).toFixed(2),
  };

  results.push({ result_type: 'pdf_metadata', s3_key: null, payload: metadata });

  // Word count estimate (rough)
  const textContent = raw.replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ');
  const wordCount   = textContent.split(' ').filter(w => w.length > 3).length;
  results.push({ result_type: 'word_count_estimate', s3_key: null, payload: { estimate: wordCount } });

  logger.info({ jobId, resultsCount: results.length }, 'PDF processing done');
  return results;
}

module.exports = { processFile };
