import './env.js'; // MUST be the first import to load env vars before ESM hoisting
import express from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireAdmin, rateLimitMiddleware, getSecurityStats, blockIP, unblockIP } from './middleware/authMiddleware.js';
import { createProcessChartHandler } from './controllers/processChartController.js';

// Lazy-load heavy routers (AI SDKs, sharp, payment SDKs) on first request to cut serverless cold starts
function lazyRouter(loader) {
  let routerPromise = null;
  return async (req, res, next) => {
    try {
      if (!routerPromise) {
        routerPromise = loader().then((mod) => mod.default);
      }
      const router = await routerPromise;
      return router(req, res, next);
    } catch (err) {
      routerPromise = null;
      return next(err);
    }
  };
}

// Check required environment variables
const requiredEnvVars = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET'
];

const missingEnvVars = requiredEnvVars.filter(envVar => !process.env[envVar]);

if (missingEnvVars.length > 0) {
  console.error('❌ Missing required environment variables:', missingEnvVars);
  console.error('Please check your .env file and ensure all required variables are set.');
  process.exit(1);
}

console.log('✅ All required environment variables are configured');

const app = express();
const port = process.env.PORT || 5000;

// Trust first proxy (necessary when behind Next.js rewrite proxy or reverse proxy for express-rate-limit)
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:"],
      scriptSrc: ["'self'"],
      connectSrc: ["'self'", "https://api.openai.com", "https://api.perplexity.ai"],
    },
  },
  crossOriginResourcePolicy: { policy: "cross-origin" },
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true
  }
}));

app.use(cookieParser());
app.use(compression({ threshold: '1kb' }));
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => {
    // Only capture verbatim rawBody string on webhook routes that need HMAC/signature verification
    if (req.originalUrl && req.originalUrl.includes('/webhook')) {
      req.rawBody = buf.toString('utf8');
    }
  }
})); // Capture verbatim raw body only for payment webhook verification

const allowedOrigins = [
  'https://aichartor.com',
  'https://www.aichartor.com'
];

// Allow local development and LAN testing origins only in non-production environments
if (process.env.NODE_ENV !== 'production') {
  allowedOrigins.push(
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'http://localhost:3003',
    'http://192.168.1.3:3000'
  );
}

if (process.env.FRONTEND_URL && !allowedOrigins.includes(process.env.FRONTEND_URL)) {
  allowedOrigins.push(process.env.FRONTEND_URL);
}

if (process.env.ECHARTS_FRONTEND_URL) {
  try {
    const echartsFrontendOrigin = new URL(process.env.ECHARTS_FRONTEND_URL).origin;
    if (!allowedOrigins.includes(echartsFrontendOrigin)) allowedOrigins.push(echartsFrontendOrigin);
  } catch {
    console.warn('ECHARTS_FRONTEND_URL is not a valid URL; skipping it in the CORS allowlist.');
  }
}

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    exposedHeaders: ['X-Total-Count'],
    // Let browsers cache the CORS preflight for 24h. Without this every credentialed JSON request
    // (/auth/me, data calls...) cost an extra OPTIONS round-trip, since Chrome only caches 5s by default.
    maxAge: 86400
  })
)

// Global rate limiting
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // limit each IP to 1000 requests per windowMs
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      error: 'Too many requests',
      retryAfter: 15 * 60, // 15 minutes in seconds
      message: 'Rate limit exceeded. Please try again later.'
    });
  }
});

app.use(globalLimiter);

// CSRF Protection: validate Origin/Referer header on state-changing requests
// - Safe methods (GET/HEAD/OPTIONS): always allowed
// - State-changing methods (POST/PUT/PATCH/DELETE):
//   - Origin present and in allowedOrigins: allowed
//   - Origin missing: inspect Referer origin against allowedOrigins
//   - Sec-Fetch-Site 'same-origin': allowed
//   - In dev: allow requests missing both for API testing/tools
//   - In prod: block untrusted requests to prevent CSRF when cookies (sameSite: 'none') are used
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }

  // Webhooks from third-party payment providers (Razorpay, Dodo) don't send browser Origin/Referer
  const webhookPaths = new Set([
    '/payments/razorpay/webhook',
    '/payments/dodo/webhook',
    '/api/payments/razorpay/webhook',
    '/api/payments/dodo/webhook',
  ]);
  const normalizedPath = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
  if (webhookPaths.has(normalizedPath)) {
    return next();
  }

  const origin = req.headers['origin'];
  if (origin) {
    if (allowedOrigins.includes(origin)) {
      return next();
    }
    console.warn(`[CSRF] Blocked ${req.method} ${req.path} from origin: ${origin}`);
    return res.status(403).json({ error: 'Request blocked by CSRF policy' });
  }

  const referer = req.headers['referer'];
  if (referer) {
    try {
      const refererOrigin = new URL(referer).origin;
      if (allowedOrigins.includes(refererOrigin)) {
        return next();
      }
      console.warn(`[CSRF] Blocked ${req.method} ${req.path} with invalid referer origin: ${refererOrigin}`);
      return res.status(403).json({ error: 'Request blocked by CSRF policy' });
    } catch {
      return res.status(403).json({ error: 'Request blocked by CSRF policy' });
    }
  }

  // Allow non-browser tools in local development
  if (process.env.NODE_ENV !== 'production') {
    return next();
  }

  console.warn(`[CSRF] Blocked ${req.method} ${req.path}: Missing Origin and Referer`);
  return res.status(403).json({ error: 'Request blocked by CSRF policy' });
});

// Stricter rate limiter for AI endpoints (prevents credit abuse)
const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30, // limit each IP to 30 AI requests per 15 minutes
  message: 'Too many AI requests. Please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      error: 'Too many AI requests',
      retryAfter: 900,
      message: 'AI rate limit exceeded. Please try again later.'
    });
  }
});

// Mount routes with enhanced security
import authRoutes from './routes/authRoutes.js'
import dataRoutes from './routes/dataRoutes.js'
import templateRoutes from './routes/templateRoutes.js'
import formatRoutes from './routes/formatRoutes.js'
import chartStylePresetRoutes from './routes/chartStylePresetRoutes.js'
import sharedChartRoutes from './routes/sharedChartRoutes.js'

const lazyPaymentRoutes = lazyRouter(() => import('./routes/paymentRoutes.js'));

app.use('/auth', authRoutes)
app.use('/payments', lazyPaymentRoutes)
app.use('/api/payments', lazyPaymentRoutes)

// Chart processing endpoints (require auth + stricter AI rate limit)
app.use('/api/gemini', requireAuth, aiLimiter, lazyRouter(() => import('./routes/geminiRoutes.js')));
app.use('/api/perplexity', requireAuth, aiLimiter, lazyRouter(() => import('./routes/perplexityRoutes.js')));
app.use('/api/openrouter', requireAuth, aiLimiter, lazyRouter(() => import('./routes/openrouterRoutes.js')));
app.use('/api/deepseek', requireAuth, aiLimiter, lazyRouter(() => import('./routes/deepseekRoutes.js')));

// Format and chart style preset routes (have both public and authenticated endpoints - must be BEFORE auth-protected routes)
app.use('/api/data', formatRoutes);
app.use('/api/data', chartStylePresetRoutes);
app.use('/api/data', sharedChartRoutes);

// Protected API endpoints (require authentication — mounted once so requireAuth never runs twice on fallthrough)
app.use('/api/data', requireAuth, dataRoutes, templateRoutes);

// Utilities (no requireAuth because img tags cannot send Auth headers, protected via ALLOWED_PROXY_DOMAINS whitelist)
app.use('/api/proxy', lazyRouter(() => import('./routes/imageProxyRoutes.js')));

// Dedicated rate limiter for lazy on-demand entity asset resolution (separate from AI credit quota)
const entityAssetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many entity asset resolution requests. Please try again shortly.' }
});

// Lazy on-demand entity asset resolver for Dynamic Data Binding (.image / .logo / .flag)
// Does NOT call any LLM or consume AI credits; reuses the multi-source image resolver + LRU cache.
app.post('/api/resolve-entity-assets', requireAuth, entityAssetLimiter, async (req, res) => {
  const { entities, chartTitle } = req.body || {};

  if (!Array.isArray(entities) || entities.length === 0) {
    return res.status(400).json({ error: 'entities must be a non-empty array' });
  }
  if (entities.length > 25) {
    return res.status(400).json({ error: 'At most 25 entities may be resolved per request' });
  }

  const sanitizedEntities = entities.map((item, idx) => ({
    index: Number.isInteger(item?.index) && item.index >= 0 ? item.index : idx,
    name: typeof item?.name === 'string' ? item.name.trim().slice(0, 160) : '',
    assetType: item?.assetType === 'logo' || item?.assetType === 'flag' ? item.assetType : 'image',
    type: typeof item?.type === 'string' ? item.type.trim().slice(0, 32) : '',
    organization: typeof item?.organization === 'string' ? item.organization.trim().slice(0, 160) : '',
    domain: typeof item?.domain === 'string' ? item.domain.trim().slice(0, 160) : '',
    countryCode: typeof item?.countryCode === 'string' ? item.countryCode.trim().slice(0, 8) : '',
    wikiTitle: typeof item?.wikiTitle === 'string' ? item.wikiTitle.trim().slice(0, 160) : '',
    context: typeof item?.context === 'string' ? item.context.trim().slice(0, 200) : '',
  }));

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort(new DOMException('Client disconnected', 'AbortError'));
    }
  });

  try {
    const { resolveEntityAssetsBatch } = await import('./utils/chartProcessor.js');
    const results = await resolveEntityAssetsBatch(sanitizedEntities, {
      chartTitle: typeof chartTitle === 'string' ? chartTitle.trim().slice(0, 200) : '',
      signal: abortController.signal,
    });

    if (abortController.signal.aborted || res.writableEnded) {
      return;
    }

    return res.json({ results });
  } catch (error) {
    if (abortController.signal.aborted || error?.name === 'AbortError') {
      if (!res.writableEnded) {
        return res.status(499).json({ error: 'Client cancelled request' });
      }
      return;
    }
    console.error('Error in /api/resolve-entity-assets:', error);
    if (!res.writableEnded) {
      return res.status(500).json({ error: 'Failed to resolve entity assets' });
    }
  }
});

// Security monitoring endpoints (admin only)
app.get('/admin/security/stats', requireAuth, requireAdmin, (req, res) => {
  const stats = getSecurityStats();
  res.json(stats);
});

app.post('/admin/security/block-ip', requireAuth, requireAdmin, (req, res) => {
  const { ipAddress, reason } = req.body;
  if (!ipAddress) {
    return res.status(400).json({ error: 'IP address is required' });
  }

  blockIP(ipAddress, reason || 'Admin action');
  res.json({ success: true, message: `IP ${ipAddress} blocked` });
});

app.post('/admin/security/unblock-ip', requireAuth, requireAdmin, (req, res) => {
  const { ipAddress } = req.body;
  if (!ipAddress) {
    return res.status(400).json({ error: 'IP address is required' });
  }

  const wasBlocked = unblockIP(ipAddress);
  if (wasBlocked) {
    res.json({ success: true, message: `IP ${ipAddress} unblocked` });
  } else {
    res.json({ success: false, message: `IP ${ipAddress} was not blocked` });
  }
});



// Enhanced main endpoint that supports all configured AI providers
// Protected: requires authentication + AI rate limiting
app.post('/api/process-chart-enhanced', requireAuth, aiLimiter, createProcessChartHandler());

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    security: 'enabled',
    version: '2.0.0'
  });
});

// Security status endpoint (protected — requires admin)
app.get('/security/status', requireAuth, requireAdmin, (req, res) => {
  const stats = getSecurityStats();
  res.json({
    status: 'secure',
    timestamp: new Date().toISOString(),
    blockedIPs: stats.blockedIPs.length,
    suspiciousIPs: stats.suspiciousIPs.length,
    rateLimitStats: stats.rateLimitStats
  });
});

// Start server with graceful shutdown support
const server = app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});

// Graceful shutdown handler
function gracefulShutdown(signal) {
  console.log(`\n${signal} received. Shutting down gracefully...`);
  server.close(() => {
    console.log('Server closed. Exiting process.');
    process.exit(0);
  });
  // Force exit after 10 seconds if graceful shutdown fails
  setTimeout(() => {
    console.error('Forced shutdown after timeout.');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
