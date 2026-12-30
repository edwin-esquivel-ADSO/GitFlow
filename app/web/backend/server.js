const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const authRoutes = require('./routes/auth');
const webhookRoutes = require('./routes/webhooks');
const apiRoutes = require('./routes/api');
const uploadRoutes = require('./routes/upload');
const { verifyToken } = require('./middleware/auth');
const { getRoomAccess } = require('./utils/roomAccess');
const { maybeFlushDueRoomDigests } = require('./services/activityDigest');

const app = express();
const server = http.createServer(app);

// Trust proxy for secure headers behind Vercel / reverse proxies
app.set('trust proxy', 1);

const PORT = process.env.PORT || process.env.PUERTO || 5000;
const IS_PROD =
  process.env.NODE_ENV === 'production' ||
  process.env.VERCEL === '1' ||
  process.env.VERCEL_ENV === 'production';
const FRONTEND_URL = (
  process.env.FRONTEND_URL ||
  process.env.URL_FRONTEND ||
  (IS_PROD ? 'https://git-flow-nu.vercel.app' : 'http://localhost:5173')
).replace(/\/+$/, '');

// -----------------------------------------------------------------------------
// OWASP SECURITY HEADERS & DEFENSES
// -----------------------------------------------------------------------------
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (IS_PROD) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Bounded rate limiting middleware (OWASP A04 & A07)
const rateLimitMap = new Map();
function rateLimiter(limit = 60, windowMs = 60000, bucketName = '') {
  return (req, res, next) => {
    if (process.env.NODE_ENV === 'test') return next();

    const now = Date.now();
    // Prune expired entries occasionally to prevent unbounded growth
    if (rateLimitMap.size > 1000) {
      for (const [k, v] of rateLimitMap.entries()) {
        if (now > v.resetTime) rateLimitMap.delete(k);
      }
    }

    const ip = req.ip || req.connection?.remoteAddress || '127.0.0.1';
    const normalizedBase = bucketName || (req.baseUrl || req.path || '').replace(/^\/api/, '') || '/';
    const key = `${ip}_${normalizedBase}`;
    const clientData = rateLimitMap.get(key) || { count: 0, resetTime: now + windowMs };

    if (now > clientData.resetTime) {
      clientData.count = 1;
      clientData.resetTime = now + windowMs;
    } else {
      clientData.count += 1;
    }

    rateLimitMap.set(key, clientData);

    if (clientData.count > limit) {
      return res.status(429).json({
        error: 'Demasiadas solicitudes. Por favor intenta más tarde.'
      });
    }
    next();
  };
}

// -----------------------------------------------------------------------------
// STRICT CORS CONFIGURATION (Project-scoped allowlist)
// -----------------------------------------------------------------------------
const extraOrigins = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const allowedOrigins = Array.from(
  new Set([
    FRONTEND_URL,
    'https://git-flow-nu.vercel.app',
    ...extraOrigins,
    ...(!IS_PROD
      ? [
          'http://localhost:5173',
          'http://localhost:3000',
          'http://127.0.0.1:5173',
          'http://127.0.0.1:3000'
        ]
      : [])
  ])
);

const projectPreviewRegex = /^https:\/\/git-flow(?:-[a-z0-9-]+)?\.vercel\.app$/i;

function isOriginAllowed(origin) {
  if (!origin) return true; // Non-browser / webhooks / curl
  if (allowedOrigins.includes(origin)) return true;
  if (projectPreviewRegex.test(origin)) return true;
  return false;
}

const corsOptions = {
  origin: function (origin, callback) {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-GitHub-Event', 'X-Hub-Signature-256']
};

app.use(cors(corsOptions));
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      // Preserve raw body for HMAC-SHA256 webhook signature verification
      if (buf && buf.length > 0) {
        req.rawBody = buf;
      }
    }
  })
);
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// -----------------------------------------------------------------------------
// AUTHENTICATED SOCKET.IO REALTIME SERVER
// -----------------------------------------------------------------------------
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => callback(null, isOriginAllowed(origin)),
    methods: ['GET', 'POST'],
    credentials: true
  },
  pingTimeout: 60000,
  pingInterval: 25000
});

// Authenticate every Socket.IO handshake using JWT
io.use((socket, next) => {
  try {
    const authToken =
      socket.handshake.auth?.token ||
      (typeof socket.handshake.headers?.authorization === 'string' &&
      socket.handshake.headers.authorization.startsWith('Bearer ')
        ? socket.handshake.headers.authorization.slice(7).trim()
        : null);

    if (!authToken) {
      return next(new Error('Unauthorized: JWT required'));
    }
    const decoded = verifyToken(authToken);
    if (!decoded || !decoded.id) {
      return next(new Error('Unauthorized: Invalid JWT payload'));
    }
    socket.data.user = {
      id: Number(decoded.id),
      username: String(decoded.username || '').trim()
    };
    return next();
  } catch (_) {
    return next(new Error('Unauthorized: Invalid or expired JWT'));
  }
});

// Attach socket.io instance to express app so routes can broadcast
app.set('socketio', io);

// Track active connected users per verified socket session
const activeUsers = new Map(); // socket.id -> { user, projectId }

io.on('connection', (socket) => {
  const authedUser = socket.data.user;

  // 1. Join Project Room (strictly checks membership in PostgreSQL)
  socket.on('join_project', async ({ projectId } = {}) => {
    const parsedId = parseInt(projectId, 10);
    if (!Number.isInteger(parsedId) || parsedId <= 0) return;

    try {
      const access = await getRoomAccess(parsedId, authedUser);
      if (!access.hasAccess) {
        socket.emit('room_access_denied', { projectId: parsedId });
        return;
      }

      const room = `project_${parsedId}`;
      socket.join(room);
      activeUsers.set(socket.id, { user: authedUser, projectId: parsedId });

      const roomUsers = Array.from(activeUsers.values())
        .filter(entry => entry.projectId === parsedId && entry.user)
        .map(entry => entry.user);

      io.to(room).emit('room_users', roomUsers);
    } catch (err) {
      console.warn('[Socket.io join_project Error]:', err.message);
    }
  });

  // 2. Typing indicator (only allowed inside joined room, identity from JWT)
  socket.on('typing_context', ({ projectId, section, isTyping } = {}) => {
    const parsedId = parseInt(projectId, 10);
    const room = `project_${parsedId}`;
    if (!Number.isInteger(parsedId) || !socket.rooms.has(room)) return;

    socket.to(room).emit('user_typing_context', {
      username: authedUser.username,
      section: section || 'Contexto General',
      isTyping: Boolean(isTyping),
      timestamp: new Date()
    });
  });

  // 3. Collaborative live text draft stream (verified room membership + identity)
  socket.on('context_draft_change', ({ projectId, markdown } = {}) => {
    const parsedId = parseInt(projectId, 10);
    const room = `project_${parsedId}`;
    if (!Number.isInteger(parsedId) || !socket.rooms.has(room)) return;

    socket.to(room).emit('live_context_stream', {
      markdown: typeof markdown === 'string' ? markdown.slice(0, 200000) : '',
      lastEditor: authedUser.username,
      timestamp: new Date()
    });
  });

  // 4. Task moved on Kanban board (verified room membership)
  socket.on('task_moved', ({ projectId, task } = {}) => {
    const parsedId = parseInt(projectId, 10);
    const room = `project_${parsedId}`;
    if (!Number.isInteger(parsedId) || !socket.rooms.has(room)) return;

    socket.to(room).emit('task_status_changed', task);
  });

  // 5. Disconnect
  socket.on('disconnect', () => {
    const session = activeUsers.get(socket.id);
    if (session) {
      const { projectId } = session;
      activeUsers.delete(socket.id);
      const room = `project_${projectId}`;

      const roomUsers = Array.from(activeUsers.values())
        .filter(entry => entry.projectId === projectId && entry.user)
        .map(entry => entry.user);

      io.to(room).emit('room_users', roomUsers);
    }
  });
});

// -----------------------------------------------------------------------------
// ROUTE REGISTRATION (Dual mount with and without /api for serverless compatibility)
// -----------------------------------------------------------------------------
app.use('/api/auth', rateLimiter(25, 60000, 'auth'), authRoutes);
app.use('/auth', rateLimiter(25, 60000, 'auth'), authRoutes);

app.use('/api/upload', rateLimiter(30, 60000, 'upload'), uploadRoutes);
app.use('/upload', rateLimiter(30, 60000, 'upload'), uploadRoutes);

app.use('/api/webhook', rateLimiter(120, 60000, 'webhook'), webhookRoutes);
app.use('/webhook', rateLimiter(120, 60000, 'webhook'), webhookRoutes);

app.use('/api', rateLimiter(180, 60000, 'api'), apiRoutes);
app.use('/', rateLimiter(180, 60000, 'api'), apiRoutes);

// Health check endpoint
app.get(['/api/health', '/health'], (req, res) => {
  maybeFlushDueRoomDigests();
  res.status(200).json({
    status: 'ONLINE',
    service: 'GitFlow Telemetry & Agile Hub',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    activeSockets: io.engine.clientsCount
  });
});

// 404 handler for unknown API routes
app.use((req, res) => {
  res.status(404).json({ error: `Ruta no encontrada: ${req.method} ${req.originalUrl}` });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('[Global Server Error]:', err.stack || err.message);
  res.status(500).json({
    error: 'Error interno del servidor en GitFlow.',
    ...(IS_PROD ? {} : { details: err.message })
  });
});

if (process.env.VERCEL !== '1' && !process.env.VERCEL) {
  setInterval(() => {
    maybeFlushDueRoomDigests();
  }, 15 * 60 * 1000).unref?.();

  server.listen(PORT, () => {
    console.log(`\n=============================================================`);
    console.log(`  GitFlow Backend Engine running on port ${PORT}`);
    console.log(`  REST API: http://localhost:${PORT}/api`);
    console.log(`  WebSocket (Socket.io): ws://localhost:${PORT}`);
    console.log(`  Target Frontend URL: ${FRONTEND_URL}`);
    console.log(`=============================================================\n`);
  });
}

module.exports = { app, server, io };
