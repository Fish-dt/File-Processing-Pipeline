require('dotenv').config();
const express      = require('express');
const http         = require('http');
const cors         = require('cors');
const helmet       = require('helmet');
const morgan       = require('morgan');
const rateLimit    = require('express-rate-limit');
const { WebSocketServer } = require('ws');
const jwt          = require('jsonwebtoken');

const { requireAuth }    = require('./middleware/auth');
const { upload, handleUpload, listJobs, getJob } = require('./controllers/upload');
const { registerWsClient } = require('./services/notifier');
const { getQueueDepth }  = require('./services/sqs');
const db                 = require('./db');
const logger             = require('./utils/logger');

const app    = express();
const server = http.createServer(app);

app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(morgan('combined', { stream: { write: msg => logger.info(msg.trim()) } }));

app.use(rateLimit({
  windowMs: 60_000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
}));

// Health / readiness
app.get('/health', async (_, res) => {
  try {
    await db.query('SELECT 1');
    const queue = await getQueueDepth();
    res.json({ status: 'ok', queue });
  } catch (err) {
    res.status(503).json({ status: 'degraded', error: err.message });
  }
});

app.post(
  '/api/upload',
  requireAuth,
  upload.array('files', 10),
  handleUpload
);

app.get('/api/jobs',     requireAuth, listJobs);
app.get('/api/jobs/:id', requireAuth, getJob);

app.get('/api/admin/queue', requireAuth, async (_, res) => {
  const depth = await getQueueDepth();
  res.json(depth);
});

app.use((err, req, res, _next) => {
  logger.error({ err, path: req.path }, 'Unhandled error');
  const status = err.status || 500;
  res.status(status).json({ error: err.message || 'Internal server error' });
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', async (ws, req) => {
  // Authenticate via ?token=<jwt> or Authorization header from upgrade request
  const url    = new URL(req.url, `http://localhost`);
  const token  = url.searchParams.get('token');

  if (!token) { ws.close(1008, 'Missing token'); return; }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET || 'dev-secret-change-me');
    const userId  = payload.sub;

    registerWsClient(userId, ws);

    ws.send(JSON.stringify({ type: 'connected', userId }));
    logger.info({ userId }, 'WS connected');

    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      } catch { /* ignore */ }
    });

  } catch {
    ws.close(1008, 'Invalid token');
  }
});

// Dev shortcut: ws?token=dev:<userId>
const _origUpgrade = wss.handleUpgrade.bind(wss);
// (In production this would validate via the same JWT flow above)

const PORT = parseInt(process.env.PORT || '3000');
server.listen(PORT, () => {
  logger.info({ port: PORT }, 'Server listening');
});

module.exports = { app, server }; // exported for tests