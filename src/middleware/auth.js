const jwt = require('jsonwebtoken');
const db  = require('../db');

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

/**
 * Validate Bearer JWT and attach req.user = { id, email, name }.
 *
 * For local dev without a full auth system, you can pass:
 *   Authorization: Bearer dev:00000000-0000-0000-0000-000000000001
 * to bypass JWT verification (dev mode only).
 */
async function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing Authorization header' });
  }

  const token = header.slice(7);

  // Dev shortcut: Bearer dev:<userId>
  if (process.env.NODE_ENV !== 'production' && token.startsWith('dev:')) {
    const userId = token.slice(4);
    const { rows } = await db.query('SELECT id, email, name FROM users WHERE id = $1', [userId]);
    if (!rows.length) return res.status(401).json({ error: 'Dev user not found' });
    req.user = rows[0];
    return next();
  }

  try {
    const payload = jwt.verify(token, SECRET);
    const { rows } = await db.query('SELECT id, email, name FROM users WHERE id = $1', [payload.sub]);
    if (!rows.length) return res.status(401).json({ error: 'User not found' });
    req.user = rows[0];
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

/**
 * Issue a JWT for a userId. Call this from a real auth flow.
 */
function signToken(userId) {
  return jwt.sign({ sub: userId }, SECRET, { expiresIn: '7d' });
}

module.exports = { requireAuth, signToken };