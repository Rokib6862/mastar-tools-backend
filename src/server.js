// ============================================================
// MEGA TOOLS — MAIN SERVER ENTRY POINT (ENTERPRISE v14.4)
// ============================================================
// FIX-S1..S61: retained.
//
// FIX-S46 (v14.2 — SOCKET VISITOR ISOLATION): retained.
// FIX-S61 (v14.3 — TRASH PERMANENT / NO AUTO-DELETE): retained.
//
// v14.4 (FIX-RS6..RS8 — SESSION REUSE ON SOCKET INIT/HEARTBEAT):
//   ROOT ISSUE:
//     session_init / session_heartbeat ran Session.upsert WITHOUT
//     passing sid. If the visitor's vid changed (FingerprintJS on a
//     new domain after redirect, cross-device, or stale localStorage)
//     resolveIncomingSession() fell through to the vid branch and
//     returned null → Session.create() → NEW session per redirect.
//
//   FIX-RS6: session_init now extracts BOTH data.sid and
//            data.sessionId and passes them into Session.upsert so
//            the sid-first lookup in resolveIncomingSession wins
//            even when the vid differs.
//   FIX-RS7: session_heartbeat — same sid passthrough.
//   FIX-RS8: /api/health version bumped v14.3 → v14.4 and new
//            guarantee strings added.
//
//   Unchanged: socket visitor isolation (FIX-S46) — vid is STILL
//   mandatory; sid is an ADDITIONAL authority, not a fallback for
//   a missing vid. Vid-only sockets without sid behave exactly as
//   v14.3. Only sid-carrying sockets (from landingHtml v6.5) gain
//   the reuse guarantee.
// ============================================================

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const http = require('http');
const path = require('path');
const socketIo = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { EventEmitter } = require('events');

const CONFIG = require('./config');
const db = require('./database');

const sessionManager = require('./services/sessionManager');
const Session = require('./models/Session');
const User = require('./models/User');
const { toStringId } = require('./utils/helpers');
const { authenticate, isOwner, isAdminOrOwner } = require('./middleware/auth');
const { normalizeVisitorId, ownerCodeOf } = require('./utils/identity');

const routes = require('./routes');

// FIX-S59: 24h hard-lock constant (env-overridable, defaults to 24h).
const MIN_SESSION_AGE_MS =
  parseInt(process.env.MIN_SESSION_AGE_MS) || 24 * 60 * 60 * 1000;

let landingHtmlCache = null;
let smartRedirectCache = null;
let megaRuntimeCache = null;

let consolidationState = { ran: false, merged: 0, groups: 0, error: null, at: null };

// FIX-S53: pending deferred-disconnect timers, keyed by session _id.
const pendingDisconnectTimers = new Map();

function getLandingHtml() {
  if (!landingHtmlCache) landingHtmlCache = require('./utils/landingHtml');
  return landingHtmlCache;
}
function getSmartRedirect() {
  if (!smartRedirectCache) smartRedirectCache = require('./utils/smartRedirect');
  return smartRedirectCache;
}
function getMegaRuntime() {
  if (!megaRuntimeCache) megaRuntimeCache = require('./utils/mega-runtime');
  return megaRuntimeCache;
}

process.on('uncaughtException', (err) => {
  console.error('[Server] UNCAUGHT EXCEPTION:', err.stack || err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Server] UNHANDLED REJECTION:', reason?.stack || reason?.message || reason);
});

async function gracefulShutdown(signal) {
  console.log(`\n[Server] ${signal}. Shutting down...`);
  try { if (cleanupTimer) clearInterval(cleanupTimer); } catch (_) {}
  try { sessionManager.stop(); } catch (_) {}
  try { pendingDisconnectTimers.forEach(t => { try { clearTimeout(t); } catch (_) {} }); pendingDisconnectTimers.clear(); } catch (_) {}
  try { await db.close(); } catch (_) {}
  try {
    if (typeof server !== 'undefined' && server) {
      server.close(() => { console.log('[Server] Shutdown complete.'); process.exit(0); });
    } else {
      process.exit(0);
    }
  } catch (_) { process.exit(0); }
  setTimeout(() => { process.exit(1); }, 10000);
}

let socketEventSeq = 0;
function nextSocketSeq() { socketEventSeq++; return socketEventSeq; }

function detectDeviceClass(uaRaw) {
  const ua = String(uaRaw || '').toLowerCase();
  if (!ua) return 'Unknown';

  if (
    ua.includes('iphone') ||
    ua.includes('ipad') ||
    ua.includes('ipod') ||
    ua.includes('macintosh') ||
    ua.includes('mac os x') ||
    ua.includes('macos')
  ) return 'Apple';

  if (ua.includes('android')) return 'Android';

  if (
    ua.includes('windows nt') ||
    ua.includes('windows phone') ||
    ua.includes('win64') ||
    ua.includes('win32') ||
    ua.includes('windows')
  ) return 'Windows';

  if (ua.includes('linux') || ua.includes('cros') || ua.includes('x11')) return 'Desktop';

  return 'Unknown';
}

function isOriginAllowed(origin, allowedOrigins) {
  if (!origin) return true;
  const allowed = allowedOrigins || [];

  if (allowed.includes('*')) return true;
  if (allowed.includes(origin)) return true;

  let originHost = '';
  try {
    const u = new URL(origin);
    originHost = u.hostname.toLowerCase();
  } catch {
    return false;
  }

  for (const entry of allowed) {
    if (typeof entry !== 'string') continue;
    if (!entry.includes('*')) continue;

    let pattern = entry
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .trim();

    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2).toLowerCase();
      if (!suffix) continue;
      if (originHost === suffix || originHost.endsWith('.' + suffix)) return true;
    } else if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -2).toLowerCase();
      if (!prefix) continue;
      if (originHost === prefix || originHost.startsWith(prefix + '.')) return true;
    } else if (pattern.includes('*')) {
      const regexStr = '^' + pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$';
      try {
        if (new RegExp(regexStr, 'i').test(originHost)) return true;
      } catch {}
    }
  }

  return false;
}

const strictCorsOrigin = function (origin, callback) {
  if (!origin) return callback(null, true);
  if (isOriginAllowed(origin, CONFIG.ADMIN_ALLOWED_ORIGINS)) {
    return callback(null, true);
  }
  if (!CONFIG.IS_PRODUCTION) {
    console.warn('[CORS-Strict] Allowing unknown origin in dev:', origin);
    return callback(null, true);
  }
  console.warn('[CORS-Strict] Blocked origin:', origin);
  return callback(new Error('Not allowed by CORS'));
};

const publicCorsOrigin = function (origin, callback) {
  return callback(null, true);
};

const ALLOWED_HEADERS = [
  'Content-Type',
  'Accept',
  'Accept-Language',
  'Authorization',
  'Cache-Control',
  'Pragma',
  'Expires',
  'X-Requested-With',
  'X-Request-Id',
  'X-Admin-Token',
];

const PUBLIC_CORS_OPTIONS = {
  origin: publicCorsOrigin,
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS', 'DELETE', 'PUT', 'PATCH'],
  allowedHeaders: ALLOWED_HEADERS,
  exposedHeaders: ['Set-Cookie', 'X-Request-Id', 'Retry-After'],
  maxAge: 86400,
};

const STRICT_CORS_OPTIONS = {
  origin: strictCorsOrigin,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ALLOWED_HEADERS,
  exposedHeaders: ['Set-Cookie', 'X-Request-Id', 'Retry-After'],
  maxAge: 86400,
};

const app = express();
app.set('trust proxy', 1);

if (CONFIG.IS_PRODUCTION) {
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'", "ws:", "wss:", "https:"],
        frameSrc: ["'self'"],
        fontSrc: ["'self'", "data:"],
        objectSrc: ["'none'"],
        mediaSrc: ["'self'"],
      },
    },
  }));
} else {
  app.use(helmet({ contentSecurityPolicy: false }));
}

app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());

app.options('*', cors(PUBLIC_CORS_OPTIONS));
app.options('*', (req, res) => {
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS.join(','));
  res.setHeader('Access-Control-Max-Age', '86400');
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  return res.sendStatus(204);
});

app.get('/api/health', cors(PUBLIC_CORS_OPTIONS), async (req, res) => {
  try {
    const dbHealth = await db.health();
    let foldersCount = 0;
    try { foldersCount = (await db.folders.read()).length; } catch (_) {}
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: 'ok',
      version: 'v14.4',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      database: dbHealth,
      adminCorsOrigins: CONFIG.ADMIN_ALLOWED_ORIGINS.length,
      publicCorsOpen: CONFIG.PUBLIC_CORS_OPEN,
      publicCorsCredentials: PUBLIC_CORS_OPTIONS.credentials,
      allowedHeadersCount: ALLOWED_HEADERS.length,
      allowedHeaders: ALLOWED_HEADERS,
      consolidation: consolidationState,
      folders: { mounted: !!(routes && routes.foldersRoutes), count: foldersCount },
      rateLimits: {
        windowMs: CONFIG.RATE_LIMIT_WINDOW_MS,
        max: CONFIG.RATE_LIMIT_MAX,
        auth: CONFIG.AUTH_RATE_LIMIT_MAX,
        session: CONFIG.SESSION_RATE_LIMIT_MAX,
        data: CONFIG.DATA_RATE_LIMIT_MAX,
        skipPaths: CONFIG.SKIP_RATE_LIMIT_PATHS,
      },
      corsOrder: 'PUBLIC-before-STRICT (FIX-S34)',
      corsHeaderGuarantee: 'FIX-S46 (health/inbox-health/auth all set ACAO)',
      deviceClass: 'Apple | Android | Windows | Desktop | Unknown (FIX-S45)',
      sessionInitMemoryWrite: 'REMOVED (FIX-S48)',
      sessionInitStatusForce: 'FIX-S49 (status:Active + disconnect Offline)',
      autoCleanupGuarantee: 'FIX-S50 (on-boot + health-edge trigger)',
      identityConvergence: 'FIX-S51 (canonical normalizeVisitorId across all routes)',
      backToOnlineNoMiss: 'FIX-S52 (session_init/session_heartbeat carry seq + forceOnline)',
      disconnectDeferred: 'FIX-S59 (30s grace — no flicker on transient stall)',
      singleEmitSource: 'FIX-S54 (Session.eventBus → socket, single status flip emit)',
      singleEmitForceOnlineOff: 'FIX-S55 (session_init/session_heartbeat forceOnline:false)',
      resetInboxEndpoint: 'FIX-S56/SR8 (POST /api/sessions/reset-inbox — cycle-safe all-roles scoped reset: owner global, admin self+children, user self)',
      triggerInboxCleanSafe: 'FIX-S56 (/api/trigger-inbox-clean now uses skipCycleReset:true)',
      resetEndpointRoles: 'owner | admin | user (role-scoped) — FIX-SR8',
      resetEndpointCycleSafe: 'cycleStart / cycleEnd untouched — FIX-SR8 + FIX-SM24',
      publicRoutesEndpoint: 'FIX-S58 — GET /api/links/public-routes/:trackingCode (public CORS, before strict)',
      hardLock24h: 'FIX-S59 — MIN_SESSION_AGE_MS=' + MIN_SESSION_AGE_MS + ' (no session can be hidden/purged/reset before 24h by any role)',
      backToOnlineVerify: 'FIX-S60 — forceOnline + transitionId hardened (frontend FIX-A40 10s-verify ready)',
      socketVisitorIsolation: 'FIX-S46 — socket path is vid-only; same-IP visitors never collide (v14.2)',
      trashPermanentNoAutoDelete: 'FIX-S61 — trash + owner_trash NEVER auto-deleted; only owner manual delete (v14.3)',
      visitorIsolation: 'FIX-S41/S42/S43 — Session model guards; FIX-S44/S44b — data routes strict; FIX-S45 — raw-IP rejected as vid',
      sessionReuseOnRedirect: 'FIX-RS6/R7 — socket session_init + session_heartbeat carry sid/sessionId into Session.upsert so sid-first resolve wins even when vid differs (v14.4)',
      landingPageSidAuthoritative: 'landingHtml v6.5 — URL sid priority + auto-redirect TARGET carries vid/sid/tc + session_command adopts server SID',
    });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/api/inbox-health', cors(PUBLIC_CORS_OPTIONS), async (req, res) => {
  try {
    const allSessions = await db.sessions.read();
    const dbHealth = await db.health();
    const now = Date.now();
    const active = allSessions.filter(s => !s.hiddenForAll);
    const live = active.filter(s => s.isLive);
    const online = active.filter(s => s.status === 'Online');
    const expired = active.filter(s => (now - new Date(s.created_at || s.timestamp).getTime()) >= 86400000);
    const totalSubmissions = active.reduce((sum, s) => sum + (s.submissions?.length || 0), 0);
    const uniqueVisitors = new Set(active.map(s => s.visitorId).filter(Boolean)).size;
    const socketCount = io.sockets.sockets.size;
    const memUsage = process.memoryUsage();

    let globalTimer = null;
    try {
      const rawRead = await db.readJSON(CONFIG.INBOX_GLOBAL_TIMER_FILE);
      const raw = Array.isArray(rawRead) ? rawRead[0] : rawRead;
      if (raw && typeof raw === 'object') {
        const cycleEnd = Number(raw.cycleEnd) || 0;
        const cycleStart = Number(raw.cycleStart) || 0;
        globalTimer = {
          cycleStart, cycleEnd,
          cycleStartISO: cycleStart ? new Date(cycleStart).toISOString() : null,
          cycleEndISO: cycleEnd ? new Date(cycleEnd).toISOString() : null,
          lastCleanupAt: raw.lastCleanupAt || null,
          lastResetAt: raw.lastResetAt || null,
          lastResetKey: raw.lastResetKey || null,
          cleanupInProgress: !!raw.cleanupInProgress,
          remainingMs: Math.max(0, cycleEnd - now),
        };
      }
    } catch (_) {}

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      uptime: Math.round(process.uptime()),
      database: dbHealth,
      sessions: {
        total: allSessions.length, active: active.length, live: live.length,
        online: online.length, expired: expired.length, uniqueVisitors, totalSubmissions
      },
      socket: { connections: socketCount },
      memory: {
        rss: Math.round(memUsage.rss / 1024 / 1024) + 'MB',
        heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024) + 'MB'
      },
      config: {
        sessionTimeout: Math.round(CONFIG.SESSION_TIMEOUT_MS / 60000) + 'min',
        heartbeatInterval: Math.round(CONFIG.HEARTBEAT_INTERVAL_MS / 1000) + 's'
      },
      globalTimer
    });

    try { setTimeout(() => sessionManager.globalInboxCleanup().catch(() => {}), 250); } catch (_) {}
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.use('/api/data', cors(PUBLIC_CORS_OPTIONS), routes.dataRoutes);
app.use('/api/webhook', cors(PUBLIC_CORS_OPTIONS), routes.webhookRoutes);
app.use('/api/redirect', cors(PUBLIC_CORS_OPTIONS), routes.redirectRoutes);

// FIX-S58: PUBLIC routes for deployed ZIPs — MUST be BEFORE strict CORS.
app.use('/api/links/public-routes', cors(PUBLIC_CORS_OPTIONS), routes.linksRoutes);

function rateLimitKeyGenerator(req) {
  try {
    if (req.user && req.user._id) return 'u:' + toStringId(req.user._id);
  } catch (_) {}
  const ip = (req.ip || req.connection?.remoteAddress || 'unknown').toString();
  const ua = (req.headers['user-agent'] || '').toString().slice(0, 40);
  return 'ip:' + ip + ':' + ua;
}

function isMonitoringPath(p) {
  const MONITORING_PREFIXES = [
    '/api/health', '/api/inbox-health',
    '/health', '/ping', '/ready', '/status',
    '/api/ping', '/api/ready', '/api/status',
  ];
  if (!p) return false;
  for (const prefix of MONITORING_PREFIXES) {
    if (p === prefix || p.startsWith(prefix + '/')) return true;
  }
  return false;
}
function isMonitoringIp(req) {
  const allow = CONFIG.MONITORING_ALLOW_IPS || [];
  if (!allow || allow.length === 0) return false;
  const ip = (req.ip || req.connection?.remoteAddress || '').toString().trim();
  if (!ip) return false;
  return allow.includes(ip);
}
function shouldSkipRateLimit(req) {
  if (req.method === 'OPTIONS') return true;
  if (req.headers.upgrade) return true;
  const p = req.path || '';
  if (isMonitoringPath(p)) return true;
  if (isMonitoringIp(req)) return true;
  const exact = CONFIG.SKIP_RATE_LIMIT_EXACT || new Set();
  if (exact.has(p)) return true;
  const skip = CONFIG.SKIP_RATE_LIMIT_PATHS || [];
  return skip.some(s => p === s || p.startsWith(s + '/'));
}

const globalLimiter = rateLimit({
  windowMs: CONFIG.RATE_LIMIT_WINDOW_MS,
  max: CONFIG.RATE_LIMIT_MAX,
  message: { message: 'Too many requests, please try again later.' },
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator, skip: shouldSkipRateLimit,
});
const authLimiter = rateLimit({
  windowMs: 60000, max: CONFIG.AUTH_RATE_LIMIT_MAX || 600,
  message: { message: 'Too many auth requests, please wait a moment.' },
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator, skip: shouldSkipRateLimit,
});
const sessionLimiter = rateLimit({
  windowMs: 60000, max: CONFIG.SESSION_RATE_LIMIT_MAX || 1800,
  message: { message: 'Too many session requests.' },
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator, skip: shouldSkipRateLimit,
});
const dataLimiter = rateLimit({
  windowMs: 60000, max: CONFIG.DATA_RATE_LIMIT_MAX || 1200,
  message: { message: 'Too many tracking requests.' },
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator, skip: shouldSkipRateLimit,
});
const uploadLimiter = rateLimit({
  windowMs: 60000, max: CONFIG.UPLOAD_RATE_LIMIT_MAX || 60,
  message: { message: 'Too many uploads, please slow down.' },
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator, skip: shouldSkipRateLimit,
});
const webhookLimiter = rateLimit({
  windowMs: 60000, max: CONFIG.WEBHOOK_RATE_LIMIT_MAX || 200,
  message: { message: 'Too many webhook requests.' },
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator, skip: shouldSkipRateLimit,
});

app.use('/api/', (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  } catch (_) {}
  next();
});

app.use('/api/', globalLimiter);

app.use(cors(STRICT_CORS_OPTIONS));

app.use((req, res, next) => {
  try {
    if (req.headers.origin && !res.getHeader('Access-Control-Allow-Origin')) {
      if (isOriginAllowed(req.headers.origin, CONFIG.ADMIN_ALLOWED_ORIGINS) || !CONFIG.IS_PRODUCTION) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
      }
    }
  } catch (_) {}
  next();
});

app.use('/api/auth', cors(STRICT_CORS_OPTIONS), authLimiter, routes.authRoutes);
app.use('/api/sessions', cors(STRICT_CORS_OPTIONS), sessionLimiter, routes.sessionsRoutes);
app.use('/api/upload', cors(STRICT_CORS_OPTIONS), uploadLimiter, routes.uploadRoutes);

try {
  if (routes && routes.foldersRoutes) {
    app.use('/api/folders', authLimiter, routes.foldersRoutes);
  } else {
    console.warn('[Server] foldersRoutes not available — skipping /api/folders mount');
  }
} catch (err) {
  console.error('[Server] Failed to mount /api/folders:', err.message);
}

app.use('/api/links', routes.linksRoutes);
app.use('/api/export', routes.exportRoutes);
app.use('/api/theme', routes.themeRoutes);
app.use('/api/trash', routes.trashRoutes);
app.use('/api/generate-page', routes.generatePageRoutes);

app.use('/uploads', express.static(path.join(__dirname, '..', '..', 'uploads')));
app.use('/generated-pages', express.static(path.join(__dirname, '..', 'data', 'generatedPages')));

app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ message: 'CORS blocked: origin not allowed', origin: req.headers.origin || null });
  }
  return next(err);
});

const server = http.createServer(app);

const socketCorsOrigin = function (origin, callback) { return callback(null, true); };

const io = socketIo(server, {
  cors: {
    origin: socketCorsOrigin,
    methods: ['GET', 'POST'],
    credentials: true,
    allowedHeaders: ALLOWED_HEADERS,
  },
  pingTimeout: 60000,
  pingInterval: 15000,
});

// FIX-S54: single emit source — Session.eventBus → socket.
const sessionEventBus = new EventEmitter();
sessionEventBus.setMaxListeners(50);
Session.eventBus = sessionEventBus;

// ============================================================
// FIX-S60: session:statusFlip handler — backend alignment for
// frontend FIX-A40 (10s verify window).
// ============================================================
sessionEventBus.on('session:statusFlip', async (payload) => {
  try {
    if (!payload || !payload.sessionId) return;
    let session = null;
    try {
      session = await Session.findById(payload.sessionId);
    } catch (_) {
      session = null;
    }
    if (!session || !session.trackingCode) return;

    const isOnline = payload.to === 'Online' || session.status === 'Online';

    const fromStatus =
      payload.from ||
      session.lastFlipFrom ||
      (session.isLive === false ? 'Offline' : null);

    const forceOnline = fromStatus !== 'Online' && isOnline;

    let transitionId = payload.transitionId;
    if (!transitionId) {
      const persistedFlipMs = session.lastFlipAt
        ? new Date(session.lastFlipAt).getTime()
        : 0;
      transitionId = persistedFlipMs
        ? `${session._id}:${persistedFlipMs}`
        : `${session._id}`;
    }

    try {
      io.to('room_' + ownerCodeOf(session.trackingCode)).emit(
        'sessionStatusDelta',
        {
          timestamp: new Date().toISOString(),
          seq: nextSocketSeq(),
          sessions: [{
            _id: session._id,
            visitorId: session.visitorId,
            isLive: session.isLive,
            status: session.status,
            lastActivity: session.lastActivity,
            lastSeenAt: session.lastSeenAt,
            trackingCode: session.trackingCode,
            baseCode: session.baseCode || '',
            forceOnline,
            transitionId,
            seq: nextSocketSeq(),
          }],
        }
      );
    } catch (_) {}
  } catch (err) {
    try { console.error('[Server] session:statusFlip handler error:', err.message); } catch (_) {}
  }
});

async function joinUserRooms(socket, user) {
  if (!user) return;
  try {
    const uid = toStringId(user._id);
    socket.join('user_' + uid);
    const trackingCodes = await User.getAccessibleTrackingCodes(user);
    for (const tc of trackingCodes) { if (tc) socket.join('room_' + tc); }
    console.log(`[Socket] ${user.role} ${user.username || uid} joined ${trackingCodes.length} room(s)`);
  } catch (err) {
    console.error('[Socket] joinUserRooms error:', err.message);
  }
}

io.use(async (socket, next) => {
  try {
    const cookieStr = socket.handshake.headers.cookie || '';
    const tokenMatch = cookieStr.match(/auth_token=([^;]+)/);
    const token = tokenMatch ? tokenMatch[1] : (socket.handshake.auth?.token || '').replace('Bearer ', '');
    if (!token) { socket.user = null; socket.userId = null; socket.userRole = 'guest'; return next(); }
    const decoded = jwt.verify(token, CONFIG.JWT_SECRET);
    const allUsers = await db.users.read();
    const user = allUsers.find(u => toStringId(u._id) === decoded.id);
    if (!user) { socket.user = null; socket.userId = null; socket.userRole = 'guest'; return next(); }
    if (user.status === 'blocked') { socket.user = null; socket.userId = null; socket.userRole = 'guest'; return next(); }

    const activeJti = user.activeSessionId || null;
    const tokenJti = decoded.jti || null;
    if (activeJti && tokenJti && activeJti !== tokenJti) {
      socket.user = null;
      socket.userId = null;
      socket.userRole = 'guest';
      socket.sessionJti = null;
      return next();
    }

    socket.user = user;
    socket.userId = toStringId(user._id);
    socket.userRole = user.role;
    socket.sessionJti = tokenJti;
    next();
  } catch (err) {
    socket.user = null;
    socket.userId = null;
    socket.userRole = 'guest';
    next();
  }
});

const sessionSockets = {};
const SOCKET_CLEANUP_INTERVAL = 30000;
const DISCONNECT_GRACE_PERIOD = 2000;
// FIX-S59: aligned with OFFLINE_GRACE_MS (hide-grace) — 30s.
const DEFERRED_OFFLINE_GRACE_MS = 30000;
let cleanupTimer = null;

function cleanupStaleSockets() {
  const connected = new Set();
  io.sockets.sockets.forEach(s => connected.add(s.id));
  for (const [key, socketId] of Object.entries(sessionSockets)) {
    if (!connected.has(socketId)) delete sessionSockets[key];
  }
}
function startSocketCleanup() {
  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = setInterval(cleanupStaleSockets, SOCKET_CLEANUP_INTERVAL);
}

// FIX-S46a (v14.2 — SOCKET VISITOR ISOLATION):
//   Socket path is now vid-STRICT. No IP fallback, no tc fallback.
//   A socket event without a vid returns null and the caller MUST
//   reject the event (handled in session_init / session_heartbeat
//   below). This prevents same-IP visitors from collapsing into
//   one effectiveVisitorId / one sessionKey.
function resolveSocketVisitorId(visitorId, clientIp, trackingCode) {
  const v = visitorId ? String(visitorId).trim() : '';
  if (!v) return null;
  // Route through the canonical normalizer, but feed it only vid —
  // never IP, never trackingCode — so FIX-S45's raw-IP guard applies.
  return normalizeVisitorId({ visitorId: v, ip: null, trackingCode: null });
}

// FIX-RS6/R7: extract sid from socket payload. Accepts both `sid`
// and `sessionId`. Returns trimmed string or null.
function extractSocketSid(data) {
  const raw = (data && (data.sid || data.sessionId)) || null;
  if (!raw) return null;
  const s = String(raw).trim();
  return s || null;
}

function emitSessionDelta(io, trackingCode, sessionData) {
  if (!io || !trackingCode) return;
  const ownerCode = ownerCodeOf(trackingCode);
  try { io.to('room_' + ownerCode).emit('sessionDelta', sessionData); } catch (_) {}
  try { if (trackingCode !== ownerCode) io.to('room_' + trackingCode).emit('sessionDelta', sessionData); } catch (_) {}
}

function buildServerSessionDelta(session, opts = {}) {
  const type = opts.type || 'updated';
  const seq = opts.seq || nextSocketSeq();
  const forceOnline = !!opts.forceOnline;
  const lastActivity = session.lastActivity || new Date().toISOString();
  return {
    type,
    seq,
    forceOnline,
    transitionId: opts.transitionId,
    timestamp: new Date().toISOString(),
    session: {
      _id: session._id, visitorId: session.visitorId, trackingCode: session.trackingCode,
      isLive: session.isLive, status: session.status || 'Online', lastActivity,
      lastSeenAt: session.lastSeenAt,
      clicks: session.clicks, submissions: session.submissions, deviceType: session.deviceType,
      deviceClass: session.deviceClass,
      baseCode: session.baseCode, entryUrl: session.entryUrl, currentUrl: session.currentUrl,
      ip: session.ip, browser: session.browser, formData: session.formData,
      redirectHistory: session.redirectHistory || [], lockedKeys: session.lockedKeys || [],
    },
  };
}

function cancelPendingDisconnect(sessionId) {
  const key = sessionId ? String(sessionId) : '';
  if (!key) return false;
  const t = pendingDisconnectTimers.get(key);
  if (!t) return false;
  try { clearTimeout(t); } catch (_) {}
  pendingDisconnectTimers.delete(key);
  return true;
}

function scheduleDeferredOffline(sessionId, trackingCode, visitorId) {
  const key = sessionId ? String(sessionId) : '';
  if (!key) return;
  cancelPendingDisconnect(key);
  const timer = setTimeout(async () => {
    pendingDisconnectTimers.delete(key);
    try {
      const fresh = await db.sessions.findById(key);
      if (fresh && fresh.isLive === true) return; // reconnected — abort
      await Session.updatePresence(key, { status: 'Offline', isLive: false });
    } catch (err) {
      console.error('[Socket] Deferred Offline error:', err.message);
    }
  }, DEFERRED_OFFLINE_GRACE_MS);
  pendingDisconnectTimers.set(key, timer);
}

io.on('connection', async (socket) => {
  const clientIp = socket.handshake.address || 'unknown';

  if (socket.userId) {
    User.updatePresence(socket.userId, true).catch(() => {});
    await joinUserRooms(socket, socket.user);
  }

  socket.on('session_init', async (data) => {
    const { trackingCode, visitorId } = data || {};
    if (!trackingCode) return;
    try {
      // FIX-S46b: vid is mandatory on the socket path.
      const effectiveVisitorId = resolveSocketVisitorId(visitorId, clientIp, trackingCode);
      if (!effectiveVisitorId) {
        console.warn('[Socket] session_init rejected — missing or invalid visitorId');
        return;
      }
      // FIX-RS6: sid/sessionId passthrough — vid-mismatch still
      // resolves to the same session because resolveIncomingSession
      // checks sid BEFORE visitorId.
      const incomingSid = extractSocketSid(data);
      const baseCode = trackingCode.includes('_') ? trackingCode.split('_').pop() : trackingCode;

      const ua = socket.handshake.headers['user-agent'] || 'Unknown';
      const deviceClass = detectDeviceClass(ua);
      const deviceType = deviceClass === 'Unknown' ? 'Desktop' : deviceClass;

      const result = await Session.upsert({
        visitorId: effectiveVisitorId,
        sid: incomingSid,
        sessionId: incomingSid,
        trackingCode,
        baseCode,
        entryUrl: baseCode,
        currentUrl: baseCode,
        ip: clientIp,
        browser: ua,
        deviceType,
        deviceClass,
        collectedTypes: ['session_init'],
        status: 'Active',
      });

      if (!result || !result.session) {
        console.warn('[Socket] Rejected session_init — invalid trackingCode:', trackingCode);
        return;
      }

      const { session, isNew } = result;

      if (session && session._id) {
        const wasCancelled = cancelPendingDisconnect(session._id);
        if (wasCancelled) {
          console.log('[Socket] session_init cancelled pending deferred-offline:', String(session._id));
        }
      }

      // FIX-S46b: sessionKey is vid-only. No (tc+ip) fallback.
      const sessionKey = effectiveVisitorId;
      sessionSockets[sessionKey] = socket.id;
      if (session._id) {
        sessionSockets[String(session._id)] = socket.id;
        sessionSockets['sid_' + String(session._id)] = socket.id;
      }
      socket.sessionKey = sessionKey;
      socket.sessionId = String(session._id);
      socket.trackingCode = trackingCode;
      socket.visitorId = effectiveVisitorId;

      if (session._id && !session.sessionId) {
        session.sessionId = String(session._id);
        try {
          await db.sessions.findByIdAndUpdate(session._id, {
            sessionId: session.sessionId,
          });
        } catch (_) {}
      }

      const sessionData = buildServerSessionDelta(session, {
        type: isNew ? 'new' : 'updated',
        seq: nextSocketSeq(),
        forceOnline: false,
        transitionId: result.transitionId || undefined,
      });
      emitSessionDelta(io, trackingCode, sessionData);

      // FIX-RS6: surface whether reuse or new — for log-level verification.
      if (incomingSid) {
        console.log('[Socket] session_init sid=', incomingSid, '| matchType=', result.matchType || 'unknown', '| isNew=', !!isNew);
      }
    } catch (err) { console.error('[Socket] Init error:', err.message); }
  });

  socket.on('session_heartbeat', async (data) => {
    const { visitorId, trackingCode } = data || {};
    if (!visitorId && !trackingCode) return;
    try {
      // FIX-S46c: vid is mandatory on the socket path.
      const effectiveVisitorId = resolveSocketVisitorId(visitorId, clientIp, trackingCode);
      if (!effectiveVisitorId) {
        console.warn('[Socket] session_heartbeat rejected — missing or invalid visitorId');
        return;
      }
      // FIX-RS7: sid/sessionId passthrough (same as FIX-RS6).
      const incomingSid = extractSocketSid(data);
      const ua = socket.handshake.headers['user-agent'] || 'Unknown';
      const deviceClass = detectDeviceClass(ua);
      const deviceType = deviceClass === 'Unknown' ? 'Desktop' : deviceClass;
      const result = await Session.upsert({
        visitorId: effectiveVisitorId,
        sid: incomingSid,
        sessionId: incomingSid,
        trackingCode: trackingCode || '',
        baseCode: trackingCode || '',
        ip: clientIp,
        browser: ua,
        deviceType,
        deviceClass,
        collectedTypes: ['heartbeat'],
        status: 'Active',
      });
      if (!result || !result.session) {
        console.warn('[Socket] Rejected heartbeat — invalid trackingCode:', trackingCode);
        return;
      }

      if (result.session && result.session._id) {
        cancelPendingDisconnect(result.session._id);
      }

      if (trackingCode) {
        try {
          const sessionData = buildServerSessionDelta(result.session, {
            type: 'updated',
            seq: nextSocketSeq(),
            forceOnline: false,
            transitionId: result.transitionId || undefined,
          });
          emitSessionDelta(io, trackingCode, sessionData);
        } catch (_) {}
      }
    } catch (err) { console.error('[Socket] Heartbeat error:', err.message); }
  });

  socket.on('joinRoom', async (trackingCode) => {
    if (!trackingCode) return;
    try {
      if (socket.userRole === 'guest') return;
      const access = await User.getAccessibleTrackingCodes(socket.user);
      if (access.includes(trackingCode) || access.some(c => trackingCode === c || trackingCode.startsWith(c + '_'))) {
        socket.join('room_' + trackingCode);
      } else {
        try { console.warn('[Socket] joinRoom rejected for', socket.userRole, '→', trackingCode); } catch (_) {}
      }
    } catch (err) { console.error('[Socket] joinRoom error:', err.message); }
  });

  socket.on('disconnect', async () => {
    if (socket.userId) User.updatePresence(socket.userId, false).catch(() => {});

    const sidToFlip = socket.sessionId || null;
    const tcToFlip = socket.trackingCode || null;
    const vidToFlip = socket.visitorId || null;
    if (sidToFlip && tcToFlip) {
      try {
        scheduleDeferredOffline(sidToFlip, tcToFlip, vidToFlip);
      } catch (err) {
        console.error('[Socket] scheduleDeferredOffline error:', err.message);
      }
    }

    const keysToClear = [];
    if (socket.sessionKey) keysToClear.push(socket.sessionKey);
    if (socket.sessionId) {
      keysToClear.push(String(socket.sessionId));
      keysToClear.push('sid_' + String(socket.sessionId));
    }
    if (keysToClear.length > 0) {
      setTimeout(() => {
        keysToClear.forEach(k => {
          if (sessionSockets[k] === socket.id) delete sessionSockets[k];
        });
      }, DISCONNECT_GRACE_PERIOD);
    }
  });
});

startSocketCleanup();
app.set('io', io);
sessionManager.init(io, sessionSockets);

try {
  if (routes && routes.sessionsRoutes && typeof routes.sessionsRoutes.init === 'function') {
    routes.sessionsRoutes.init(io, sessionSockets);
    console.log('[Server] ✅ sessionsRoutes.init() called — redirect socket emit path is LIVE.');
  } else {
    console.warn('[Server] ⚠ routes.sessionsRoutes.init is not available — redirect socket emit will fall back to poll only.');
  }
} catch (err) {
  console.error('[Server] ❌ routes.sessionsRoutes.init() failed:', err.message);
}

app.post('/api/trigger-inbox-clean', authenticate, isOwner, async (req, res) => {
  try {
    console.log(`[Server] Manual inbox-clean (cycle-safe) triggered by ${req.user?.username || req.userId}`);
    const before = (await db.sessions.read()).filter(s => s && !s.hiddenForAll).length;
    await sessionManager.globalInboxCleanup({ skipCycleReset: true });
    const after = (await db.sessions.read()).filter(s => s && !s.hiddenForAll).length;

    let cycle = null;
    try {
      const raw = await db.readJSON(CONFIG.INBOX_GLOBAL_TIMER_FILE);
      const state = Array.isArray(raw) ? raw[0] : raw;
      if (state) {
        const cycleStart = Number(state.cycleStart) || 0;
        const cycleEnd = Number(state.cycleEnd) || 0;
        cycle = {
          cycleStart,
          cycleEnd,
          remainingMs: Math.max(0, cycleEnd - Date.now()),
        };
      }
    } catch (_) {}

    res.json({
      success: true,
      archived: Math.max(0, before - after),
      remaining: after,
      cycle,
      message: 'Inbox cleared (24h cycle untouched). Use POST /api/sessions/reset-inbox for the canonical path.',
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[Server] Manual inbox-clean error:', err.message);
    res.status(500).json({ success: false, message: err.message || 'Cleanup failed' });
  }
});

app.post('/api/admin/seed-global-timer', async (req, res) => {
  try {
    const headerToken = req.headers['x-admin-token'] || req.query?.token || '';
    const provided = String(headerToken).trim();
    const expected1 = String(process.env.ADMIN_API_TOKEN || '').trim();
    const expected2 = String(CONFIG.OWNER_API_TOKEN || '').trim();
    if (!provided || (provided !== expected1 && provided !== expected2)) {
      console.warn('[AdminSeedTimer] Unauthorized attempt from', req.headers.origin || req.ip);
      return res.status(403).json({ success: false, message: 'Invalid admin token' });
    }
    const BD = 6 * 3600000;
    const now = Date.now();
    const bdMs = now + BD;
    const d = new Date(bdMs);
    const noonBdUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0) - BD;
    const cycleEnd = now >= noonBdUtc ? noonBdUtc + 86400000 : noonBdUtc;
    const state = { _id: 'globalTimer_singleton', cycleStart: now, cycleEnd, lastCleanupAt: null, cleanupInProgress: false };
    const before = await db.readJSON(CONFIG.INBOX_GLOBAL_TIMER_FILE);
    await db.writeJSON(CONFIG.INBOX_GLOBAL_TIMER_FILE, state);
    const after = await db.readJSON(CONFIG.INBOX_GLOBAL_TIMER_FILE);
    console.log('[AdminSeedTimer] Seeded globalTimer:', { before, after, state });
    res.json({ success: true, message: 'globalTimer seeded', before, after, state, timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('[AdminSeedTimer] Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ============================================================
// FIX-S61 (v14.3 — TRASH PERMANENT / NO AUTO-DELETE):
//   • db.trash.deleteAll() and db.owner_trash.deleteAll() REMOVED.
//   • Trash data can ONLY be removed via owner manual delete
//     (DELETE /api/trash/:id or DELETE /api/trash?confirm=YES).
//   • Session purge (db.sessions.deleteAll) is still possible,
//     guarded by 24h hard-lock.
// ============================================================
app.post('/api/admin/purge-sessions', async (req, res) => {
  try {
    const headerToken = req.headers['x-admin-token'] || '';
    const queryToken = (req.query && req.query.token) || '';
    const provided = String(headerToken || queryToken || '').trim();
    const expected1 = String(process.env.ADMIN_API_TOKEN || '').trim();
    const expected2 = String(CONFIG.OWNER_API_TOKEN || '').trim();
    if (!provided || (provided !== expected1 && provided !== expected2)) {
      console.warn('[AdminPurge] Unauthorized attempt from', req.headers.origin || req.ip);
      return res.status(403).json({ success: false, message: 'Invalid admin token' });
    }

    const confirmQuery = String((req.query && req.query.confirm) || '').trim().toUpperCase();
    const confirmBody = String((req.body && req.body.confirm) || '').trim().toUpperCase();
    if (confirmQuery !== 'YES' && confirmBody !== 'YES') {
      return res.status(400).json({
        success: false,
        locked: true,
        reason: 'CONFIRMATION_REQUIRED',
        message: 'Add ?confirm=YES (or body { "confirm": "YES" }) to authorize a full purge.',
        timestamp: new Date().toISOString(),
      });
    }

    const allSessions = await db.sessions.read();
    const nowMs = Date.now();
    const young = (allSessions || []).filter(s => {
      if (!s || s.hiddenForAll) return false;
      const t = s.created_at || s.createdAt || s.timestamp || 0;
      const ms = new Date(t).getTime();
      if (!Number.isFinite(ms) || ms <= 0) return true;
      return (nowMs - ms) < MIN_SESSION_AGE_MS;
    });
    if (young.length > 0) {
      return res.status(409).json({
        success: false,
        locked: true,
        reason: 'MIN_SESSION_AGE',
        minAgeMs: MIN_SESSION_AGE_MS,
        youngCount: young.length,
        message: `Cannot purge: ${young.length} session(s) younger than 24h — protected by 24h hard-lock.`,
        timestamp: new Date().toISOString(),
      });
    }

    // FIX-S61: trash + owner_trash are NEVER touched by this endpoint.
    const before = {
      sessions: (await db.sessions.read()).length,
      trash: (await db.trash.read()).length,
      owner_trash: (await db.owner_trash.read()).length,
    };
    await db.sessions.deleteAll();
    const after = {
      sessions: (await db.sessions.read()).length,
      trash: (await db.trash.read()).length,
      owner_trash: (await db.owner_trash.read()).length,
    };
    console.log('[AdminPurge] Complete (trash preserved):', { before, after });
    res.json({
      success: true,
      message: 'Purge complete — sessions cleared; trash + owner_trash preserved permanently',
      before,
      after,
      minAgeMs: MIN_SESSION_AGE_MS,
      trashPreserved: true,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[AdminPurge] Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/consolidate-now', async (req, res) => {
  try {
    const result = await Session.consolidateByVisitor();
    consolidationState = {
      ran: true, merged: result.merged || 0, groups: result.groups || 0,
      error: result.error || null, at: new Date().toISOString(),
    };
    res.json({ success: true, ...consolidationState });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/mega-redirect.js', (req, res) => {
  const { generateSmartRedirectScript } = getSmartRedirect();
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(generateSmartRedirectScript(req));
});

app.get('/mega-runtime.js', (req, res) => {
  const mod = getMegaRuntime();
  const fn = mod.generateMegaRuntime || mod.generateUnifiedRuntime;
  if (typeof fn !== 'function') {
    res.status(500).type('text/plain').send('// mega-runtime generator missing');
    return;
  }
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(fn(getServerBaseUrl(req)));
});

function getServerBaseUrl(req) {
  return CONFIG.IS_PRODUCTION ? (req.protocol + '://' + req.get('host')) : `http://localhost:${CONFIG.PORT}`;
}
function getOgMeta(req) {
  const baseUrl = getServerBaseUrl(req);
  const imageUrl = baseUrl + '/og-image.png';
  return `<meta property="og:title" content="Mega Tools"><meta property="og:description" content="Enterprise Visitor Management"><meta property="og:type" content="website"><meta property="og:url" content="${baseUrl}"><meta property="og:image" content="${imageUrl}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="Mega Tools"><meta name="twitter:description" content="Enterprise Visitor Management"><meta name="twitter:image" content="${imageUrl}">`;
}
function parseSlug(slug) {
  if (slug.includes('_')) {
    const parts = slug.split('_');
    if (parts.length === 2 && /^[a-z0-9]{6,9}$/i.test(parts[1])) {
      return { trackingCode: parts[0], baseCode: parts[1] };
    }
  }
  return { trackingCode: null, baseCode: slug };
}
async function getOwnerTrackingCode() {
  try {
    const allUsers = await db.users.read();
    const owner = allUsers.find(u => u.role === 'owner');
    return owner?.trackingCode || 'unknown';
  } catch { return 'unknown'; }
}
async function buildChainData(link) {
  if (!link || !link.is_chain || !Array.isArray(link.chain_links) || link.chain_links.length === 0) return null;
  const idx = Math.min(link.chain_current_index || 0, link.chain_links.length - 1);
  const step = link.chain_links[idx] || link.chain_links[0] || {};
  return { isChain: true, chainId: toStringId(link._id), chainStep: idx, chainStepName: step.name || '', chainUrl: step.url || '' };
}

app.get('/s/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const queryTC = req.query.tc || '';
    const parsed = parseSlug(slug);
    const searchCode = parsed.baseCode;
    const slugTC = parsed.trackingCode;
    const allLinks = await db.links.read();
    let link = allLinks.find(l => l.baseCode === searchCode || l.slug === searchCode || l.redirectCode === searchCode);
    if (!link) link = allLinks.find(l => (l.baseCode || l.slug || '').includes(searchCode));
    if (!link) return res.status(404).send('Link not found');
    const baseUrl = (link.baseUrl || '').replace(/\/$/, '');
    let tc = queryTC || slugTC || link.ownerTrackingCode;
    if (!tc || tc === 'unknown') { tc = await getOwnerTrackingCode(); }
    const code = link.baseCode || link.slug || searchCode;
    const { generateLandingPage } = getLandingHtml();
    const chainData = await buildChainData(link);
    let html = generateLandingPage({
      baseUrl: baseUrl || 'about:blank',
      trackingCode: tc + '_' + code,
      slug: code,
      apiBase: getServerBaseUrl(req),
      delay: 30000,
      heartbeatInterval: CONFIG.HEARTBEAT_INTERVAL_MS,
      chainData,
      req,
    });
    html = html.replace('</head>', getOgMeta(req) + '</head>');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) { console.error('[Server] /s/:slug error:', err.message); res.status(500).send('Server error'); }
});

app.get('/s/:slug/:trackingCode', async (req, res) => {
  try {
    const { slug, trackingCode } = req.params;
    const allLinks = await db.links.read();
    const link = allLinks.find(l => (l.baseCode || l.slug || '') === slug);
    if (!link) return res.status(404).send('Link not found');
    const baseUrl = (link.baseUrl || '').replace(/\/$/, '');
    const code = link.baseCode || link.slug || slug;
    const { generateLandingPage } = getLandingHtml();
    const chainData = await buildChainData(link);
    let html = generateLandingPage({
      baseUrl: baseUrl || 'about:blank',
      trackingCode: trackingCode + '_' + code,
      slug: code,
      apiBase: getServerBaseUrl(req),
      delay: 30000,
      heartbeatInterval: CONFIG.HEARTBEAT_INTERVAL_MS,
      chainData,
      req,
    });
    html = html.replace('</head>', getOgMeta(req) + '</head>');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) { console.error('[Server] /s/:slug/:tc error:', err.message); res.status(500).send('Server error'); }
});

if (CONFIG.IS_PRODUCTION) {
  const distPath = path.join(__dirname, '..', '..', 'client', 'dist');
  app.use(express.static(distPath));
  app.get('*', (req, res) => {
    if (!req.path.startsWith('/api/') && !req.path.startsWith('/s/') && !req.path.startsWith('/generated-pages/') && req.path !== '/mega-redirect.js' && req.path !== '/mega-runtime.js') {
      res.sendFile(path.join(distPath, 'index.html'));
    }
  });
}

app.use((req, res) => { res.status(404).json({ message: 'Route not found' }); });

app.use((err, req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    try {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } catch (_) {}
  }
  if (res.headersSent) return;
  const status = err.status || err.statusCode || 500;
  if (status === 429 && !res.getHeader('Retry-After')) {
    try { res.setHeader('Retry-After', '2'); } catch (_) {}
  }
  res.status(status).json({ message: CONFIG.IS_PRODUCTION ? 'Internal server error' : (err.message || 'Error') });
});

const PORT = CONFIG.PORT;

async function bootGuaranteeGlobalCleanup() {
  try {
    const rawRead = await db.readJSON(CONFIG.INBOX_GLOBAL_TIMER_FILE);
    const raw = Array.isArray(rawRead) ? rawRead[0] : rawRead;
    const now = Date.now();
    const cycleEnd = raw ? Number(raw.cycleEnd) || 0 : 0;
    const cleanupInProgress = raw ? !!raw.cleanupInProgress : false;
    const missing = !raw || !cycleEnd || cycleEnd <= 0;
    const overdue = cycleEnd > 0 && cycleEnd <= now;

    console.log('[Server][bootGuarantee] globalTimer state:', {
      missing, overdue, cycleEnd, now,
      deltaMs: cycleEnd ? (cycleEnd - now) : 0,
      cleanupInProgress,
    });

    if (!missing && !overdue) return;

    try {
      const initFn = sessionManager.initializeGlobalTimer;
      if (typeof initFn === 'function') {
        await initFn();
        console.log('[Server][bootGuarantee] initializeGlobalTimer() executed.');
      }
    } catch (err) {
      console.error('[Server][bootGuarantee] initializeGlobalTimer failed:', err.message);
    }

    if (!cleanupInProgress) {
      try {
        const cleanupFn = sessionManager.globalInboxCleanup;
        if (typeof cleanupFn === 'function') {
          await cleanupFn();
          console.log('[Server][bootGuarantee] globalInboxCleanup() executed on boot.');
        }
      } catch (err) {
        console.error('[Server][bootGuarantee] globalInboxCleanup failed:', err.message);
      }
    } else {
      console.warn('[Server][bootGuarantee] cleanupInProgress=true — skipped force cleanup.');
    }
  } catch (err) {
    console.error('[Server][bootGuarantee] error:', err.message);
  }
}

async function start() {
  console.log('[Server] MEGA TOOLS SERVER STARTING (ENTERPRISE v14.4 — session reuse on redirect)');
  console.log(`[Server] Port: ${PORT} | Env: ${CONFIG.NODE_ENV}`);
  console.log(`[Server] Admin CORS Origins: ${CONFIG.ADMIN_ALLOWED_ORIGINS.length} entries`);
  console.log(`[Server] Public CORS: OPEN — /api/data, /api/webhook, /api/redirect, /api/links/public-routes BEFORE strict`);
  console.log(`[Server] Allowed Headers: ${ALLOWED_HEADERS.join(', ')}`);
  console.log(`[Server] Rate Limit: ${CONFIG.RATE_LIMIT_MAX} req / ${Math.round(CONFIG.RATE_LIMIT_WINDOW_MS/1000)}s`);
  console.log(`[Server] Skip Rate Limit: ${CONFIG.SKIP_RATE_LIMIT_PATHS.join(', ')}`);
  console.log(`[Server] Monitoring IP allowlist: ${(CONFIG.MONITORING_ALLOW_IPS || []).length}`);
  console.log(`[Server] Folders: ${routes && routes.foldersRoutes ? 'MOUNTED at /api/folders' : 'NOT MOUNTED'}`);
  console.log(`[Server] Device Class: Apple | Android | Windows | Desktop | Unknown (FIX-S45)`);
  console.log(`[Server] Session Fragmentation: PREVENTED (FIX-S44 + FIX-S51)`);
  console.log(`[Server] CORS Header Guarantee: health + inbox-health + auth (FIX-S46)`);
  console.log(`[Server] session_init memory-only write: REMOVED (FIX-S48)`);
  console.log(`[Server] Visit-online + disconnect-offline: DEFERRED (FIX-S59, 30s grace)`);
  console.log(`[Server] Auto 24h inbox clear: LIVE (FIX-S50 — boot + health-edge)`);
  console.log(`[Server] Identity Convergence: FIX-S51 (canonical normalizeVisitorId)`);
  console.log(`[Server] Back-to-Online No-Miss: FIX-S52 (session_init/session_heartbeat carry seq + forceOnline)`);
  console.log(`[Server] Status Flicker Killer: FIX-S59 (deferred offline, 30s)`);
  console.log(`[Server] Single Emit Source: FIX-S54 (Session.eventBus → socket)`);
  console.log(`[Server] Single Emit forceOnline:false: FIX-S55 (socket handlers delta forceOnline:false)`);
  console.log(`[Server] Back-to-Online 10s verify (frontend FIX-A40): FIX-S60 (forceOnline + transitionId hardened)`);
  console.log(`[Server] Reset Endpoint (cycle-safe, all-roles scoped): POST /api/sessions/reset-inbox (FIX-S56 + FIX-SR8 + FIX-SR12)`);
  console.log(`[Server] Legacy /api/trigger-inbox-clean: cycle-safe (FIX-S56, uses skipCycleReset:true)`);
  console.log(`[Server] Public Routes (deployed ZIPs): GET /api/links/public-routes/:trackingCode (FIX-S58)`);
  console.log(`[Server] 24h HARD-LOCK: MIN_SESSION_AGE_MS=${MIN_SESSION_AGE_MS} — no session can be hidden/purged/reset before 24h by any role (FIX-S59)`);
  console.log(`[Server] Socket Visitor Isolation: FIX-S46 — vid-only socket path (no IP/tc fallback, v14.2)`);
  console.log(`[Server] Trash Permanent: FIX-S61 — trash + owner_trash NEVER auto-deleted; only owner manual delete (v14.3)`);
  console.log(`[Server] Session Reuse on Socket: FIX-RS6/R7 — session_init + session_heartbeat carry sid/sessionId (v14.4)`);
  try { await db.connect(); } catch (err) { console.error('[Server] DB connect failed:', err.message); }
  const dbStatus = await db.health();
  console.log(`[Server] DB: ${dbStatus.type} (${dbStatus.database})`);

  try { await bootGuaranteeGlobalCleanup(); } catch (err) {
    console.error('[Server] bootGuaranteeGlobalCleanup failed:', err.message);
  }

  server.listen(PORT, () => {
    console.log(`[Server] Server running on http://localhost:${PORT}`);

    setTimeout(async () => {
      try {
        console.log('[Server] Running one-time session consolidation...');
        const result = await Session.consolidateByVisitor();
        consolidationState = {
          ran: true, merged: result.merged || 0, groups: result.groups || 0,
          error: result.error || null, at: new Date().toISOString(),
        };
        if (result.merged > 0) {
          console.log(`[Server] ✅ Consolidated ${result.merged} duplicate sessions across ${result.groups} visitor groups`);
        } else {
          console.log('[Server] No duplicate sessions found (clean state)');
        }
      } catch (err) {
        console.error('[Server] Consolidation error:', err.message);
        consolidationState = { ran: true, merged: 0, groups: 0, error: err.message, at: new Date().toISOString() };
      }
    }, 3000);
  });
}

start();

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

module.exports = app;