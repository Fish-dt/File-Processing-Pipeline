// src/__tests__/helpers/workerHelper.js
/**
 * Exports processMessage as a testable function
 * by extracting the logic from the worker entry point.
 */

const db        = require('../../db');
const sqs       = require('../../services/sqs');
const notifier  = require('../../services/notifier');
const { processFile } = require('../../services/processor');
const logger    = require('../../utils/logger');

const MAX_RETRIES = 3;

async function processMessage(message) {
  let payload;
  try {
    payload = JSON.parse(message.Body);
  } catch {
    await sqs.deleteMessage(message.ReceiptHandle);
    return;
  }

  const { jobId, userId, s3Key, mimeType, originalName } = payload;
  const receiveCount = parseInt(message.Attributes?.ApproximateReceiveCount || '1');

  const { rows } = await db.query(
    `SELECT j.*, u.email AS user_email, u.name AS user_name
     FROM jobs j JOIN users u ON u.id = j.user_id WHERE j.id = $1`,
    [jobId]
  );

  if (!rows.length) {
    await sqs.deleteMessage(message.ReceiptHandle);
    return;
  }

  const job = rows[0];
  if (job.status === 'completed') {
    await sqs.deleteMessage(message.ReceiptHandle);
    return;
  }

  await db.query(`UPDATE jobs SET status = 'processing', retry_count = $2 WHERE id = $1`, [jobId, receiveCount - 1]);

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
      await client.query(`UPDATE jobs SET status = 'completed', completed_at = NOW() WHERE id = $1`, [jobId]);
    });

    await sqs.deleteMessage(message.ReceiptHandle);
    clearInterval(heartbeat);

    await notifier.notify({
      userId, jobId, status: 'completed', originalName,
      userEmail: job.user_email, userName: job.user_name, results,
    });

  } catch (err) {
    clearInterval(heartbeat);

    if (receiveCount >= MAX_RETRIES) {
      await sqs.sendToDLQ(payload, err.message);
      await sqs.deleteMessage(message.ReceiptHandle);
      await db.query(
        `UPDATE jobs SET status = 'failed', error_message = $2, completed_at = NOW() WHERE id = $1`,
        [jobId, err.message]
      );
      await notifier.notify({
        userId, jobId, status: 'failed', originalName,
        userEmail: job.user_email, userName: job.user_name, error: err.message,
      });
    }
  }
}

module.exports = { processMessage };