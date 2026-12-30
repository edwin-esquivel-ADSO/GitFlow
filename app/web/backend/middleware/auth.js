const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const envSecret = (process.env.JWT_SECRET || '').trim();
if (!envSecret && process.env.NODE_ENV === 'production') {
  console.error('[Security WARNING] JWT_SECRET is not set in production environment! Configure JWT_SECRET in Vercel immediately.');
}
const JWT_SECRET =
  envSecret ||
  (process.env.NODE_ENV === 'test'
    ? crypto.randomBytes(32).toString('hex')
    : 'gitflow_super_secret_jwt_key_2026_secure_random_hash');

const JWT_ISSUER = 'gitflow';
const JWT_AUDIENCE = 'gitflow-web';

/**
 * Signs a minimal HS256 JWT token with issuer & audience metadata.
 */
function signToken(payload, expiresIn = '7d') {
  return jwt.sign(payload, JWT_SECRET, {
    algorithm: 'HS256',
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn
  });
}

/**
 * Verifies an HS256 JWT token with algorithm pinning.
 * (Omits strict issuer/audience enforcement during transition so already-issued active sessions stay valid.)
 */
function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET, {
    algorithms: ['HS256']
  });
}

function extractBearerToken(req) {
  const authHeader = req && req.headers && req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    return token || null;
  }
  return null;
}

/**
 * Middleware to verify JWT tokens strictly from Authorization Bearer header.
 * No longer accepts tokens in URL query strings (prevents log/Referer leaks).
 */
function authenticateToken(req, res, next) {
  const token = extractBearerToken(req);

  if (!token) {
    return res.status(401).json({
      error: 'Acceso no autorizado: Token JWT no proporcionado.'
    });
  }

  try {
    const user = verifyToken(token);
    req.user = user;
    next();
  } catch (err) {
    return res.status(403).json({
      error: 'Token inválido o expirado. Por favor inicia sesión nuevamente.'
    });
  }
}

/**
 * Optional authentication: if Bearer token is valid, populates req.user, otherwise proceeds anonymously.
 */
function optionalToken(req, res, next) {
  const token = extractBearerToken(req);
  if (!token) return next();

  try {
    const user = verifyToken(token);
    if (user) req.user = user;
  } catch (_) {
    // Invalid token ignored for optional auth
  }
  next();
}

module.exports = {
  authenticateToken,
  optionalToken,
  signToken,
  verifyToken,
  JWT_SECRET
};
