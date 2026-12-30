const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const db = require('../db');
const { authenticateToken, signToken } = require('../middleware/auth');
const { sendSecurityWelcomeEmail } = require('../utils/mailer');

const router = express.Router();

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || 'Iv23liLMopydieglMr39';
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;
const FRONTEND_URL = (process.env.FRONTEND_URL || process.env.URL_FRONTEND || 'https://git-flow-nu.vercel.app').replace(/\/+$/, '');
const GITHUB_USERNAME_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const OAUTH_STATE_COOKIE = 'gf_oauth_state';
let welcomeColEnsured = false;

async function ensureWelcomeColumn() {
  if (welcomeColEnsured) return;
  try {
    await db.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_email_sent BOOLEAN DEFAULT FALSE');
  } catch (_) {
    // Ignore in mock fallback mode
  } finally {
    welcomeColEnsured = true;
  }
}

function getSafeBaseUrl(req) {
  const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1' || process.env.VERCEL_ENV === 'production';
  const host = (req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim().toLowerCase();
  const allowedLocalHosts = new Set(['localhost:5000', 'localhost:5173', 'localhost:3000', '127.0.0.1:5000', '127.0.0.1:5173', '127.0.0.1:3000']);
  if (!isProd && allowedLocalHosts.has(host)) {
    return `http://${host}`;
  }
  return FRONTEND_URL;
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

/**
 * 1. GET /api/auth/github
 * Initiates GitHub OAuth authorization flow with cryptographic CSRF state cookie
 */
router.get('/github', (req, res) => {
  if (!GITHUB_CLIENT_ID || GITHUB_CLIENT_ID === 'your_github_client_id_here') {
    return res.redirect(`${FRONTEND_URL}/login?notice=github_oauth_unconfigured`);
  }

  const baseUrl = getSafeBaseUrl(req);
  const redirectUri = `${baseUrl}/api/auth/github/callback`;
  const state = crypto.randomBytes(32).toString('hex');
  const isHttps = baseUrl.startsWith('https://');

  res.setHeader(
    'Set-Cookie',
    `${OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax${isHttps ? '; Secure' : ''}`
  );

  const scope = 'read:user user:email';
  const githubAuthUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(GITHUB_CLIENT_ID)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scope)}&state=${encodeURIComponent(state)}`;

  res.redirect(githubAuthUrl);
});

/**
 * 2. GET /api/auth/github/callback
 * Verifies CSRF state, exchanges code for token, verifies email, upserts by immutable numeric github_id
 */
router.get('/github/callback', async (req, res) => {
  const { code, state } = req.query;
  const cookies = parseCookies(req.headers.cookie);
  const storedState = cookies[OAUTH_STATE_COOKIE] || '';
  const baseUrl = getSafeBaseUrl(req);
  const isHttps = baseUrl.startsWith('https://');

  // Always clear OAuth state cookie immediately
  res.setHeader(
    'Set-Cookie',
    `${OAUTH_STATE_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${isHttps ? '; Secure' : ''}`
  );

  if (!code) {
    return res.redirect(`${FRONTEND_URL}/login?error=missing_code`);
  }

  // Verify CSRF state using constant-time comparison
  if (!state || !storedState || typeof state !== 'string') {
    return res.redirect(`${FRONTEND_URL}/login?error=invalid_oauth_state`);
  }
  const stateBuf = Buffer.from(state);
  const storedBuf = Buffer.from(storedState);
  if (stateBuf.length !== storedBuf.length || !crypto.timingSafeEqual(stateBuf, storedBuf)) {
    return res.redirect(`${FRONTEND_URL}/login?error=invalid_oauth_state`);
  }

  if (!GITHUB_CLIENT_SECRET) {
    console.error('[OAuth Error] GITHUB_CLIENT_SECRET is missing in environment variables');
    return res.redirect(`${FRONTEND_URL}/login?error=missing_github_client_secret`);
  }

  try {
    const redirectUri = `${baseUrl}/api/auth/github/callback`;

    // A) Exchange temporary code for GitHub access token
    const tokenResponse = await axios.post(
      'https://github.com/login/oauth/access_token',
      {
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri
      },
      {
        headers: { Accept: 'application/json' },
        timeout: 8000
      }
    );

    const accessToken = tokenResponse.data?.access_token;
    if (!accessToken) {
      console.error('[OAuth Error] GitHub token exchange did not return access_token');
      return res.redirect(`${FRONTEND_URL}/login?error=oauth_token_exchange_failed`);
    }

    // B) Fetch User Profile from GitHub API
    const userProfileResponse = await axios.get('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'GitFlow-Platform'
      },
      timeout: 8000
    });

    const ghUser = userProfileResponse.data;
    const githubId = String(ghUser.id);
    const username = String(ghUser.login || '').trim();
    const name = String(ghUser.name || ghUser.login || '').trim();
    const avatarUrl = ghUser.avatar_url;

    // Only accept verified emails from GitHub /user/emails
    let email = null;
    try {
      const emailsResponse = await axios.get('https://api.github.com/user/emails', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'GitFlow-Platform'
        },
        timeout: 8000
      });
      if (Array.isArray(emailsResponse.data)) {
        const verifiedPrimary = emailsResponse.data.find(e => e.primary && e.verified && e.email);
        const anyVerified = emailsResponse.data.find(e => e.verified && e.email);
        const chosen = verifiedPrimary || anyVerified;
        if (chosen) email = String(chosen.email).trim().toLowerCase();
      }
    } catch (e) {
      console.warn('[OAuth] Could not fetch verified emails:', e.message);
    }

    await ensureWelcomeColumn();

    // C) Match strictly by immutable numeric github_id first; fallback only to legacy synthetic gh_/demo_ row matching lowercase username
    const checkResult = await db.query(
      `SELECT id, github_id, username, name, avatar_url, custom_avatar, email, welcome_email_sent
       FROM users
       WHERE github_id = $1
          OR (LOWER(username) = LOWER($2) AND (github_id LIKE 'gh_%' OR github_id LIKE 'demo_%'))
       ORDER BY (github_id = $1) DESC, id ASC
       LIMIT 1`,
      [githubId, username]
    );

    let user;
    let shouldSendWelcome = false;

    if (checkResult.rows.length > 0) {
      const existingUser = checkResult.rows[0];
      shouldSendWelcome = Boolean(email && !existingUser.welcome_email_sent);
      const updateResult = await db.query(
        `UPDATE users
         SET github_id = CASE WHEN github_id LIKE 'gh_%' OR github_id LIKE 'demo_%' THEN $2 ELSE github_id END,
             username = $3,
             name = COALESCE(NULLIF(TRIM(name), ''), $4),
             avatar_url = $5,
             email = COALESCE($6, email),
             welcome_email_sent = CASE WHEN $7 THEN TRUE ELSE welcome_email_sent END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING id, github_id, username, name, avatar_url, custom_avatar, email, welcome_email_sent`,
        [existingUser.id, githubId, username, name, avatarUrl, email, shouldSendWelcome]
      );
      user = updateResult.rows[0];
    } else {
      shouldSendWelcome = Boolean(email);
      const insertResult = await db.query(
        `INSERT INTO users (github_id, username, name, avatar_url, email, welcome_email_sent)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (github_id) DO UPDATE
         SET username = EXCLUDED.username,
             avatar_url = EXCLUDED.avatar_url,
             email = COALESCE(EXCLUDED.email, users.email),
             welcome_email_sent = CASE WHEN EXCLUDED.welcome_email_sent THEN TRUE ELSE users.welcome_email_sent END,
             updated_at = CURRENT_TIMESTAMP
         RETURNING id, github_id, username, name, avatar_url, custom_avatar, email, welcome_email_sent`,
        [githubId, username, name, avatarUrl, email, shouldSendWelcome]
      );
      user = insertResult.rows[0];
    }

    if (shouldSendWelcome && email) {
      sendSecurityWelcomeEmail({ email, username, name }).catch(e => console.warn('[OAuth Mailer Warn]:', e.message));
    }

    // D) Sign minimal HS256 JWT (no email/avatar PII inside token payload)
    const payload = {
      id: user.id,
      username: user.username,
      auth: 'oauth'
    };

    const token = signToken(payload, '7d');

    // E) Redirect back to Frontend with JWT
    res.redirect(`${FRONTEND_URL}/login?token=${encodeURIComponent(token)}`);
  } catch (error) {
    console.error('[OAuth Exception]:', error.message);
    res.redirect(`${FRONTEND_URL}/login?error=authentication_failed`);
  }
});

/**
 * 3. GET /api/auth/me
 * Validates active session and returns current authenticated user details
 */
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, github_id, username, name, avatar_url, custom_avatar, email, bio, created_at FROM users WHERE id = $1',
      [req.user.id]
    );
    if (result.rows.length > 0) {
      const dbUser = result.rows[0];
      return res.json({
        success: true,
        user: {
          id: dbUser.id,
          github_id: dbUser.github_id,
          username: dbUser.username,
          name: dbUser.name,
          avatar_url: dbUser.custom_avatar || dbUser.avatar_url,
          email: dbUser.email,
          bio: dbUser.bio,
          created_at: dbUser.created_at
        }
      });
    }
    return res.status(404).json({ error: 'Usuario no encontrado.' });
  } catch (err) {
    console.error('[Auth /me Error]:', err.message);
    return res.status(500).json({ error: 'Error al validar sesión.' });
  }
});

/**
 * 4. POST /api/auth/logout
 * Clears transient auth cookies cleanly
 */
router.post('/logout', (req, res) => {
  res.setHeader(
    'Set-Cookie',
    `${OAUTH_STATE_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`
  );
  res.json({ success: true });
});

/**
 * 5. POST /api/auth/demo-login
 * Hardened onboarding for NEW accounts only (never allows passwordless takeover of existing users).
 * Existing teammates must authenticate via GitHub OAuth.
 */
router.post('/demo-login', async (req, res) => {
  if (process.env.ENABLE_DEMO_LOGIN === 'false') {
    return res.status(403).json({
      error: 'El registro manual está deshabilitado. Inicia sesión con GitHub OAuth.'
    });
  }

  try {
    const rawUsername = String(req.body?.username || '').trim();
    const customName = req.body?.name ? String(req.body.name).trim().slice(0, 120) : '';
    const cleanEmail = String(req.body?.email || '').trim().toLowerCase();

    if (!rawUsername || !GITHUB_USERNAME_REGEX.test(rawUsername)) {
      return res.status(400).json({
        error: 'Ingresa un nombre de usuario de GitHub válido (letras, números y guiones).'
      });
    }

    if (!cleanEmail || cleanEmail.length > 254 || !EMAIL_REGEX.test(cleanEmail)) {
      return res.status(400).json({
        error: 'Debes proporcionar un correo electrónico válido.'
      });
    }

    // Fail closed: require live GitHub 200 verification (never create synthetic accounts on 429/5xx)
    let ghUser = null;
    try {
      const ghHeaders = { 'User-Agent': 'GitFlow-Platform' };
      if (process.env.GITHUB_TOKEN) {
        ghHeaders.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
      }
      const ghRes = await axios.get(`https://api.github.com/users/${encodeURIComponent(rawUsername)}`, {
        headers: ghHeaders,
        timeout: 5000
      });
      if (ghRes.status === 200 && ghRes.data?.id) {
        ghUser = ghRes.data;
      }
    } catch (e) {
      if (e.response && e.response.status === 404) {
        return res.status(404).json({
          error: 'No se pudo verificar esa cuenta de GitHub.'
        });
      }
      return res.status(503).json({
        error: 'No fue posible validar tu perfil con GitHub en este momento. Inicia sesión con GitHub OAuth.'
      });
    }

    if (!ghUser) {
      return res.status(503).json({
        error: 'No fue posible validar tu perfil con GitHub en este momento. Inicia sesión con GitHub OAuth.'
      });
    }

    const ghNumericId = String(ghUser.id);
    const ghLogin = String(ghUser.login || rawUsername).trim();
    const resolvedName = customName || ghUser.name || ghLogin;
    const resolvedAvatar = ghUser.avatar_url || `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(ghLogin)}`;
    const resolvedBio = ghUser.bio || 'Desarrollador en GitFlow';

    await ensureWelcomeColumn();

    // SECURITY: NEVER issue a JWT or overwrite email/name for an existing account without OAuth proof!
    const existingRes = await db.query(
      `SELECT id FROM users
       WHERE LOWER(username) = LOWER($1) OR github_id = $2
       LIMIT 1`,
      [ghLogin, ghNumericId]
    );

    if (existingRes.rows.length > 0) {
      return res.status(409).json({
        error: 'Esta cuenta ya existe en GitFlow. Por seguridad, inicia sesión con GitHub OAuth para proteger tu perfil y tus salas.',
        requiresOAuth: true
      });
    }

    const insertRes = await db.query(
      `INSERT INTO users (github_id, username, name, avatar_url, email, bio, welcome_email_sent)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       RETURNING id, github_id, username, name, avatar_url, custom_avatar, email, bio`,
      [ghNumericId, ghLogin, resolvedName, resolvedAvatar, cleanEmail, resolvedBio]
    );
    const user = insertRes.rows[0];

    sendSecurityWelcomeEmail({
      email: cleanEmail,
      username: ghLogin,
      name: user.name
    }).catch(err => console.error('[Auth Mailer Warning]:', err.message));

    const token = signToken({ id: user.id, username: user.username, auth: 'demo' }, '7d');

    res.json({
      success: true,
      token,
      user: {
        id: user.id,
        github_id: user.github_id,
        username: user.username,
        name: user.name,
        avatar_url: user.custom_avatar || user.avatar_url,
        email: user.email
      },
      message: `Cuenta creada para @${user.username}. Te enviamos las políticas de seguridad por correo.`
    });
  } catch (err) {
    console.error('[Demo Login Error]:', err.message);
    res.status(500).json({ error: 'Error al autenticar.' });
  }
});

module.exports = router;
