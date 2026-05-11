const nodemailer = require('nodemailer');
const db = require('../db');
const logger = require('../utils/logger');

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT || '587'),
  secure: false,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});

// Maps userId → Set of live ws connections. Populated by the WS server in server.js.
const wsClients = new Map(); // userId → Set<WebSocket>

function registerWsClient(userId, ws) {
  if (!wsClients.has(userId)) wsClients.set(userId, new Set());
  wsClients.get(userId).add(ws);
  ws.on('close', () => {
    wsClients.get(userId)?.delete(ws);
  });
  logger.debug({ userId }, 'WS client registered');
}

function pushToUser(userId, event) {
  const clients = wsClients.get(userId);
  if (!clients?.size) return false;
  const payload = JSON.stringify(event);
  clients.forEach(ws => {
    if (ws.readyState === 1 /* OPEN */) ws.send(payload);
  });
  return true;
}

/**
 * Notify a user about a job status change via email and/or WebSocket.
 *
 * @param {{ userId, jobId, status, originalName, userEmail, userName, results, error }} opts
 */
async function notify({ userId, jobId, status, originalName, userEmail, userName, results, error }) {
  const pushed = pushToUser(userId, {
    type: 'job_update',
    jobId,
    status,
    originalName,
    results: results || null,
    error: error || null,
    timestamp: new Date().toISOString(),
  });

  let emailSent = false;
  if (status === 'completed' || status === 'failed') {
    const subject = status === 'completed'
      ? `✅ Your file "${originalName}" has been processed`
      : `❌ Processing failed for "${originalName}"`;

    const html = status === 'completed'
      ? buildCompletedEmail(userName, originalName, results)
      : buildFailedEmail(userName, originalName, error);

    try {
      await transporter.sendMail({
        from: `"File Pipeline" <${process.env.EMAIL_FROM}>`,
        to: userEmail,
        subject,
        html,
      });
      emailSent = true;
    } catch (err) {
      logger.warn({ err, userId }, 'Failed to send notification email');
    }
  }

  await db.query(
    `INSERT INTO notifications (user_id, job_id, channel, subject, body, delivered)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [userId, jobId, pushed && emailSent ? 'both' : pushed ? 'websocket' : 'email',
     `Job ${status}: ${originalName}`, JSON.stringify({ results, error }), emailSent || pushed]
  );
}

function buildCompletedEmail(name, fileName, results) {
  const resultsList = results
    ? results.map(r => `<li>${r.result_type}: ${r.s3_key || JSON.stringify(r.payload)}</li>`).join('')
    : '';
  return `
    <div style="font-family:sans-serif;max-width:600px;margin:0 auto">
      <h2 style="color:#1a7a4a">Processing Complete</h2>
      <p>Hi ${name},</p>
      <p>Your file <strong>${fileName}</strong> has been successfully processed.</p>
      ${resultsList ? `<ul>${resultsList}</ul>` : ''}
      <p>You can view the results in your dashboard.</p>
      <p style="color:#888;font-size:12px">File Processing Pipeline</p>
    </div>`;
}

function buildFailedEmail(name, fileName, error) {
  return `
    <div style="font-family:sans-serif;max-width:600px;margin:0 auto">
      <h2 style="color:#c0392b">Processing Failed</h2>
      <p>Hi ${name},</p>
      <p>Unfortunately we couldn't process <strong>${fileName}</strong>.</p>
      ${error ? `<p><em>Reason: ${error}</em></p>` : ''}
      <p>Please try uploading the file again, or contact support.</p>
      <p style="color:#888;font-size:12px">File Processing Pipeline</p>
    </div>`;
}

module.exports = { notify, registerWsClient, pushToUser };