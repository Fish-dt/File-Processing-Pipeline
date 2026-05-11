/**
 * Long-running worker process.
 * Run independently: `node src/workers/processor.js`
 *
 * Architecture:
 *   SQS long-poll → parse message → mark job processing
 *   → processFile() → save results → mark completed
 *   → notify user → delete SQS message
 *
 * On error:
 *   retry up to 3 times (tracked in DB), then DLQ + mark failed + notify
 */

require('dotenv').config();
const db        = require('../db');
const sqs       = require('../services/sqs');
const notifier  = require('../services/notifier');
const { processFile } = require('../services/processor');
const logger    = require('../utils/logger');

const MAX_RETRIES   = 3;
const CONCURRENCY   = parseInt(process.env.WORKER_CONCURRENCY || '5');
const POLL_INTERVAL = parseInt(process.env.WORKER_POLL_INTERVAL_MS || '1000');

let running = true;
let activeJobs = 0;

process.on('SIGTERM', () => { running = false; logger.info('Worker shutting down…'); });
process.on('SIGINT',  () => { running = false; logger.info('Worker shutting down…'); });

async function processMessage(message) {
  let payload;
  try {
    payload = JSON.parse(message.Body);
  } catch {
    logger.error({ body: message.Body }, 'Malformed SQS message body — discarding');
    await sqs.deleteMessage(message.ReceiptHandle);
    return;
  }

  const { jobId, userId, s3Key, mimeType, originalName } = payload;
  const receiveCount = parseInt(message.Attributes?.ApproximateReceiveCount || '1');

  logger.info({ jobId, mimeType, attempt: receiveCount }, 'Processing job');

  const { rows } = await db.query(
    `SELECT j.*, u.email AS user_email, u.name AS user_name
     FROM jobs j JOIN users u ON u.id = j.user_id
     WHERE j.id = $1`,
    [jobId]
  );

  if (!rows.length) {
    logger.warn({ jobId }, 'Job not found in DB — discarding message');
    await sqs.deleteMessage(message.ReceiptHandle);
    return;
  }

  const job = rows[0];

  // Already completed (duplicate delivery guard)
  if (job.status === 'completed') {
    logger.info({ jobId }, 'Job already completed — discarding duplicate');
    await sqs.deleteMessage(message.ReceiptHandle);
    return;
  }

  await db.query(`UPDATE jobs SET status = 'processing', retry_count = $2 WHERE id = $1`, [jobId, receiveCount - 1]);

  // Heartbeat: extend visibility every 60 s for long-running jobs
  const heartbeat = setInterval(() => sqs.extendVisibility(message.ReceiptHandle, 120).catch(() => {}), 60_000);

  try {
    const results = await processFile({ jobId, s3Key, mimeType });

    await db.transaction(async client => {
      for (const r of results) {
        await client.query(
          `INSERT INTO job_results (job_id, result_type, s3_key, payload) VALUES ($1, $2, $3, $4)`,
          [jobId, r.result_type, r.s3_key || null, r.payload ? JSON.stringify(r.payload) : null]
        );
      }
      await client.query(
        `UPDATE jobs SET status = 'completed', completed_at = NOW() WHERE id = $1`,
        [jobId]
      );
    });

    await sqs.deleteMessage(message.ReceiptHandle);
    clearInterval(heartbeat);

    logger.info({ jobId }, 'Job completed');

    await notifier.notify({
      userId, jobId, status: 'completed', originalName,
      userEmail: job.user_email, userName: job.user_name,
      results,
    });

  } catch (err) {
    clearInterval(heartbeat);
    logger.error({ err, jobId, attempt: receiveCount }, 'Job processing error');

    if (receiveCount >= MAX_RETRIES) {
      await sqs.sendToDLQ(payload, err.message);
      await sqs.deleteMessage(message.ReceiptHandle);
      await db.query(
        `UPDATE jobs SET status = 'failed', error_message = $2, completed_at = NOW() WHERE id = $1`,
        [jobId, err.message]
      );

      await notifier.notify({
        userId, jobId, status: 'failed', originalName,
        userEmail: job.user_email, userName: job.user_name,
        error: err.message,
      });
    }
    // visibility timeout expiry triggers SQS re-delivery for remaining retries
  }
}

async function poll() {
  while (running) {
    if (activeJobs >= CONCURRENCY) {
      await sleep(200);
      continue;
    }

    try {
      const messages = await sqs.receiveMessages(Math.min(CONCURRENCY - activeJobs, 10));

      for (const msg of messages) {
        activeJobs++;
        processMessage(msg).finally(() => { activeJobs--; });
      }

      if (!messages.length) await sleep(POLL_INTERVAL);
    } catch (err) {
      logger.error({ err }, 'Poll error');
      await sleep(5_000); // back off on poll errors
    }
  }

  while (activeJobs > 0) {
    logger.info({ activeJobs }, 'Waiting for active jobs to finish…');
    await sleep(1_000);
  }
  logger.info('Worker exited cleanly');
  process.exit(0);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

logger.info({ concurrency: CONCURRENCY }, 'Worker started');
poll();
