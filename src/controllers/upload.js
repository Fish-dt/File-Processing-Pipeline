const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const s3 = require('../services/s3');
const sqs = require('../services/sqs');
const logger = require('../utils/logger');

const MAX_SIZE = parseInt(process.env.MAX_FILE_SIZE_MB || '100') * 1024 * 1024;
const ALLOWED_TYPES = (process.env.ALLOWED_MIME_TYPES || 'image/jpeg,image/png,application/pdf')
  .split(',').map(t => t.trim());

// Store in memory for small files; swap to disk for production at scale
const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: { fileSize: MAX_SIZE },
  fileFilter(_, file, cb) {
    if (ALLOWED_TYPES.includes(file.mimetype)) return cb(null, true);
    cb(new Error(`Unsupported file type: ${file.mimetype}`));
  },
});

/**
 * POST /api/upload
 * Accepts one or more files, writes to S3, creates a job row, and enqueues for processing.
 */
async function handleUpload(req, res, next) {
  try {
    const userId = req.user.id; // set by auth middleware
    const files  = req.files;

    if (!files?.length) {
      return res.status(400).json({ error: 'No files provided' });
    }

    const created = [];

    for (const file of files) {
      const jobId = uuidv4();
      const s3Key = `uploads/${userId}/${jobId}/${file.originalname}`;

      await s3.uploadBuffer({
        buffer: file.buffer,
        key: s3Key,
        mimeType: file.mimetype,
      });

      await db.query(
        `INSERT INTO jobs (id, user_id, original_name, mime_type, file_size, s3_key, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued')`,
        [jobId, userId, file.originalname, file.mimetype, file.size, s3Key]
      );

      const messageId = await sqs.enqueueJob({
        jobId,
        userId,
        s3Key,
        mimeType: file.mimetype,
        originalName: file.originalname,
      });

      await db.query(
        'UPDATE jobs SET sqs_message_id = $1 WHERE id = $2',
        [messageId, jobId]
      );

      logger.info({ jobId, userId, file: file.originalname }, 'Job created and queued');
      created.push({ jobId, originalName: file.originalname, status: 'queued' });
    }

    return res.status(202).json({ jobs: created });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/jobs
 * List jobs for the authenticated user with optional status filter and pagination.
 */
async function listJobs(req, res, next) {
  try {
    const userId = req.user.id;
    const { status, limit = 20, offset = 0 } = req.query;

    const conditions = ['j.user_id = $1'];
    const params = [userId];

    if (status) {
      conditions.push(`j.status = $${params.length + 1}`);
      params.push(status);
    }

    const { rows } = await db.query(
      `SELECT j.id, j.original_name, j.mime_type, j.file_size, j.status,
              j.error_message, j.retry_count, j.created_at, j.completed_at,
              COALESCE(json_agg(jr) FILTER (WHERE jr.id IS NOT NULL), '[]') AS results
       FROM jobs j
       LEFT JOIN job_results jr ON jr.job_id = j.id
       WHERE ${conditions.join(' AND ')}
       GROUP BY j.id
       ORDER BY j.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );

    const { rows: [{ total }] } = await db.query(
      `SELECT COUNT(*) AS total FROM jobs WHERE user_id = $1 ${status ? 'AND status = $2' : ''}`,
      status ? [userId, status] : [userId]
    );

    return res.json({ jobs: rows, total: parseInt(total), limit: parseInt(limit), offset: parseInt(offset) });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/jobs/:id
 * Get a single job with presigned download URLs for its results.
 */
async function getJob(req, res, next) {
  try {
    const { id } = req.params;
    const userId  = req.user.id;

    const { rows } = await db.query(
      `SELECT j.*, json_agg(jr) FILTER (WHERE jr.id IS NOT NULL) AS results
       FROM jobs j
       LEFT JOIN job_results jr ON jr.job_id = j.id
       WHERE j.id = $1 AND j.user_id = $2
       GROUP BY j.id`,
      [id, userId]
    );

    if (!rows.length) return res.status(404).json({ error: 'Job not found' });

    const job = rows[0];

    if (job.results) {
      for (const r of job.results) {
        if (r.s3_key) r.downloadUrl = await s3.getPresignedUrl(r.s3_key);
      }
    }

    job.originalDownloadUrl = await s3.getPresignedUrl(job.s3_key);

    return res.json(job);
  } catch (err) {
    next(err);
  }
}

module.exports = { upload, handleUpload, listJobs, getJob };