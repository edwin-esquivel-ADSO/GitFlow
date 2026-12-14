const express = require('express');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { authenticateToken, JWT_SECRET } = require('../middleware/auth');
const { sendSecurityWelcomeEmail } = require('../utils/mailer');

const router = express.Router();

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || 'Iv23liLMopydieglMr39';
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;
const FRONTEND_URL = process.env.FRONTEND_URL || process.env.URL_FRONTEND || 'https://git-flow-nu.vercel.app';

/**
 * 1. GET /api/auth/github
 * Initiates GitHub OAuth authorization flow by redirecting the user to GitHub
 */
router.get('/github', (req, res) => {
  if (!GITHUB_CLIENT_ID || GITHUB_CLIENT_ID === 'your_github_client_id_here') {
    return res.redirect(`${FRONTEND_URL}/login?notice=github_oauth_unconfigured`);
  }

  const host = (req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  const isLocal = host.includes('localhost') || host.includes('127.0.0.1');
  const baseUrl = isLocal 
    ? `http://${host}` 
    : (process.env.URL_FRONTEND || process.env.FRONTEND_URL || 'https://git-flow-nu.vercel.app').replace(/\/+$/, '');
  const redirectUri = `${baseUrl}/api/auth/github/callback`;
  const scope = 'read:user user:email';
  const githubAuthUrl = `https://github.com/login/oauth/authorize?client_id=${GITHUB_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scope)}`;

  res.redirect(githubAuthUrl);
});

/**
 * 2. GET /api/auth/github/callback
 * GitHub redirects here with a temporary authorization code
 */
router.get('/github/callback', async (req, res) => {
  const { code } = req.query;

  if (!code) {
    return res.redirect(`${FRONTEND_URL}/login?error=missing_code`);
  }

  if (!GITHUB_CLIENT_SECRET) {
    console.error('[OAuth Error] GITHUB_CLIENT_SECRET is missing in environment variables');
    return res.redirect(`${FRONTEND_URL}/login?error=missing_github_client_secret`);
  }

  try {
    // A) Exchange temporary code for GitHub access token
    const tokenResponse = await axios.post(
      'https://github.com/login/oauth/access_token',
      {
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code
      },
      {
        headers: {
          Accept: 'application/json'
        }
      }
    );

    const accessToken = tokenResponse.data.access_token;

    if (!accessToken) {
      console.error('[OAuth Error] No access token received from GitHub:', tokenResponse.data);
      return res.redirect(`${FRONTEND_URL}/login?error=oauth_token_exchange_failed`);
    }

    // B) Fetch User Profile from GitHub API
    const userProfileResponse = await axios.get('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'GitFlow-Platform'
      }
    });

    const ghUser = userProfileResponse.data;
    const githubId = String(ghUser.id);
    const username = String(ghUser.login || '').trim();
    const name = String(ghUser.name || ghUser.login || '').trim();
    const avatarUrl = ghUser.avatar_url;
    let email = ghUser.email ? String(ghUser.email).trim().toLowerCase() : null;

    // Optional: If email is private, fetch primary email
    if (!email) {
      try {
        const emailsResponse = await axios.get('https://api.github.com/user/emails', {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'User-Agent': 'GitFlow-Platform'
          }
        });
        const primary = emailsResponse.data.find(e => e.primary);
        if (primary && primary.email) email = String(primary.email).trim().toLowerCase();
      } catch (e) {
        console.warn('[OAuth] Could not fetch private email:', e.message);
      }
    }

    // C) Upsert user in Neon DB using Prepared Statements (preventing case-sensitive duplicates)
    await db.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_email_sent BOOLEAN DEFAULT FALSE').catch(() => {});

    const checkUserQuery = `
      SELECT id, github_id, username, name, avatar_url, custom_avatar, email, welcome_email_sent
      FROM users
      WHERE github_id = $1 OR LOWER(username) = LOWER($2)
      ORDER BY (github_id = $1) DESC, id ASC
      LIMIT 1
    `;
    const checkResult = await db.query(checkUserQuery, [githubId, username]);

    let user;
    let shouldSendWelcome = false;

    if (checkResult.rows.length > 0) {
      const existingUser = checkResult.rows[0];
      // Send welcome email only if user was created before with no welcome email ever sent
      shouldSendWelcome = Boolean(email && !existingUser.welcome_email_sent);
      // Update existing user with latest GitHub profile details and canonical numeric github_id
      const updateUserQuery = `
        UPDATE users 
        SET github_id = $2, username = $3, name = COALESCE(NULLIF(TRIM(name), ''), $4), avatar_url = $5, email = COALESCE($6, email),
            welcome_email_sent = CASE WHEN $7 THEN TRUE ELSE welcome_email_sent END,
            updated_at = CURRENT_TIMESTAMP 
        WHERE id = $1 
        RETURNING id, github_id, username, name, avatar_url, custom_avatar, email, welcome_email_sent
      `;
      const updateResult = await db.query(updateUserQuery, [existingUser.id, githubId, username, name, avatarUrl, email, shouldSendWelcome]);
      user = updateResult.rows[0];
    } else {
      shouldSendWelcome = Boolean(email);
      // Insert new user
      const insertUserQuery = `
        INSERT INTO users (github_id, username, name, avatar_url, email, welcome_email_sent) 
        VALUES ($1, $2, $3, $4, $5, $6) 
        ON CONFLICT (github_id) DO UPDATE
        SET username = EXCLUDED.username,
            avatar_url = EXCLUDED.avatar_url,
            email = COALESCE(EXCLUDED.email, users.email),
            welcome_email_sent = TRUE,
            updated_at = CURRENT_TIMESTAMP
        RETURNING id, github_id, username, name, avatar_url, custom_avatar, email, welcome_email_sent
      `;
      const insertResult = await db.query(insertUserQuery, [githubId, username, name, avatarUrl, email, shouldSendWelcome]);
      user = insertResult.rows[0];
    }

    if (shouldSendWelcome && email) {
      sendSecurityWelcomeEmail({ email, username, name }).catch(e => console.warn('[OAuth Mailer Warn]:', e.message));
    }

    // D) Sign application JWT
    const payload = {
      id: user.id,
      github_id: user.github_id,
      username: user.username,
      name: user.name,
      avatar_url: user.custom_avatar || user.avatar_url,
      email: user.email
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });

    // E) Redirect back to Frontend with JWT
    res.redirect(`${FRONTEND_URL}/login?token=${token}`);
  } catch (error) {
    console.error('[OAuth Exception]:', error.response ? error.response.data : error.message);
    res.redirect(`${FRONTEND_URL}/login?error=authentication_failed`);
  }
});

/**
 * 3. GET /api/auth/me
 * Retrieves current user profile from verified JWT token
 */
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const userQuery = 'SELECT id, github_id, username, name, avatar_url, custom_avatar, email, bio, created_at FROM users WHERE id = $1';
    const result = await db.query(userQuery, [req.user.id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Usuario no encontrado.' });
    }

    const row = result.rows[0];
    res.json({
      success: true,
      user: {
        ...row,
        avatar_url: row.custom_avatar || row.avatar_url
      }
    });
  } catch (error) {
    console.error('[Auth Profile Error]:', error.message);
    res.status(500).json({ error: 'Error al recuperar perfil de usuario.' });
  }
});

/**
 * 4. POST /api/auth/demo-login
 * Direct developer access with real GitHub username, optional full name, and required anti-fraud email.
 * Sends security and welcome notification with platform policies.
 */
router.post('/demo-login', async (req, res) => {
  try {
    const { username, name: customName, email: customEmail, avatar_url: customAvatar } = req.body;

    // Sanitize and validate username
    const cleanUsername = String(username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!cleanUsername) {
      return res.status(400).json({ error: 'Por favor ingresa un nombre de usuario de GitHub válido.' });
    }

    // Validate required email address for anti-fraud security and notifications
    const cleanEmail = String(customEmail || '').trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!cleanEmail || !emailRegex.test(cleanEmail)) {
      return res.status(400).json({ 
        error: 'Por favor ingresa un correo electrónico válido para verificación de seguridad y antifraude.' 
      });
    }

    // Fetch real GitHub public profile and verify account existence
    let ghNumericId = null;
    let ghLogin = cleanUsername;
    let ghAvatar = null;
    let ghName = null;
    let ghBio = null;
    try {
      const ghRes = await axios.get(`https://api.github.com/users/${cleanUsername}`, {
        headers: { 'User-Agent': 'GitFlow-Platform' },
        timeout: 4000
      });
      if (ghRes.data) {
        ghNumericId = ghRes.data.id ? String(ghRes.data.id) : null;
        ghLogin = ghRes.data.login || cleanUsername;
        ghAvatar = ghRes.data.avatar_url;
        ghName = ghRes.data.name;
        ghBio = ghRes.data.bio;
      }
    } catch (e) {
      // If GitHub explicitly responds 404 Not Found, reject fake or non-existent usernames
      if (e.response && e.response.status === 404) {
        return res.status(404).json({
          error: `El usuario de GitHub '@${cleanUsername}' no existe en GitHub. Por favor verifica que el nombre de usuario sea válido.`
        });
      }
      console.warn('[GitHub API Check]:', e.message);
    }

    const resolvedName = customName?.trim() || ghName || cleanUsername.split('-').map(s => s.charAt(0).toUpperCase() + s.slice(1)).join(' ');
    const resolvedAvatar = customAvatar || ghAvatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${cleanUsername}`;
    const resolvedBio = ghBio || 'Desarrollador en GitFlow';

    await db.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_email_sent BOOLEAN DEFAULT FALSE').catch(() => {});

    // Look for user in db (case-insensitive username OR real GitHub numeric ID)
    let userResult = await db.query(
      `SELECT * FROM users
       WHERE LOWER(username) = LOWER($1) OR ($2::text IS NOT NULL AND github_id = $2)
       ORDER BY ($2::text IS NOT NULL AND github_id = $2) DESC, id ASC
       LIMIT 1`,
      [cleanUsername, ghNumericId]
    );

    let user;
    let isNewUser = false;
    let shouldSendWelcome = false;

    if (userResult.rows.length === 0) {
      isNewUser = true;
      shouldSendWelcome = Boolean(cleanEmail);
      const insertQuery = `
        INSERT INTO users (github_id, username, name, avatar_url, email, bio, welcome_email_sent)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (github_id) DO UPDATE
        SET email = COALESCE(EXCLUDED.email, users.email),
            avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
            welcome_email_sent = TRUE,
            updated_at = CURRENT_TIMESTAMP
        RETURNING id, github_id, username, name, avatar_url, custom_avatar, email, bio, welcome_email_sent
      `;
      const insertRes = await db.query(insertQuery, [
        ghNumericId || ('gh_' + cleanUsername),
        ghLogin,
        resolvedName,
        resolvedAvatar,
        cleanEmail,
        resolvedBio,
        shouldSendWelcome
      ]);
      user = insertRes.rows[0];
    } else {
      user = userResult.rows[0];
      // Only send welcome email once per user (never on repeat logins)
      shouldSendWelcome = Boolean(cleanEmail && user.welcome_email_sent !== true);

      // Update with latest provided name, canonical numeric github_id if missing, and verified email
      const updateFields = [];
      const updateValues = [];
      let idx = 1;

      if (ghNumericId && (String(user.github_id || '').startsWith('gh_') || String(user.github_id || '').startsWith('demo_'))) {
        updateFields.push(`github_id = $${idx++}`);
        updateValues.push(ghNumericId);
      }
      if (customName && customName.trim() !== user.name) {
        updateFields.push(`name = $${idx++}`);
        updateValues.push(customName.trim());
      }
      if (cleanEmail !== (user.email || '').toLowerCase()) {
        updateFields.push(`email = $${idx++}`);
        updateValues.push(cleanEmail);
      }
      if (ghAvatar && !user.custom_avatar && user.avatar_url !== ghAvatar) {
        updateFields.push(`avatar_url = $${idx++}`);
        updateValues.push(ghAvatar);
      }
      if (shouldSendWelcome) {
        updateFields.push(`welcome_email_sent = $${idx++}`);
        updateValues.push(true);
      }

      if (updateFields.length > 0) {
        updateValues.push(user.id);
        const updateQuery = `UPDATE users SET ${updateFields.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $${idx} RETURNING id, github_id, username, name, avatar_url, custom_avatar, email, bio, welcome_email_sent`;
        const updateRes = await db.query(updateQuery, updateValues);
        if (updateRes.rows.length > 0) user = updateRes.rows[0];
      }
    }

    // Send security and welcome notification email ONLY for first-time account creation
    if (shouldSendWelcome) {
      sendSecurityWelcomeEmail({
        email: cleanEmail,
        username: cleanUsername,
        name: user.name
      }).catch(err => console.error('[Auth Mailer Warning]:', err.message));
    }

    const payload = {
      id: user.id,
      github_id: user.github_id,
      username: user.username,
      name: user.name,
      avatar_url: user.custom_avatar || user.avatar_url,
      email: user.email
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });

    res.json({
      success: true,
      token,
      user: payload,
      isNewUser
    });
  } catch (error) {
    console.error('[Developer Login Error]:', error.message);
    res.status(500).json({ error: 'Error en inicio de sesión de desarrollador.' });
  }
});

module.exports = router;
