import './env.js'; // MUST be the first import to load env vars before ESM hoisting
import express from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireAdmin, rateLimitMiddleware, getSecurityStats, blockIP, unblockIP } from './middleware/authMiddleware.js';
import { canConsumeAiCredit, deductAiCredit, refundAiCredit } from './services/subscriptionService.js';
import { supabaseAdminClient } from './supabase/client.js';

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
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://localhost:3003',
  'https://aichartor.com',
  'https://www.aichartor.com'
];

// Allow local LAN testing IP only in non-production environments
if (process.env.NODE_ENV !== 'production') {
  allowedOrigins.push('http://192.168.1.3:3000');
}

if (process.env.FRONTEND_URL && !allowedOrigins.includes(process.env.FRONTEND_URL)) {
  allowedOrigins.push(process.env.FRONTEND_URL);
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
  if (webhookPaths.has(req.path)) {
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



// Enhanced main endpoint that supports both Google and Perplexity
// Protected: requires authentication + AI rate limiting
app.post('/api/process-chart-enhanced', requireAuth, aiLimiter, async (req, res) => {
  const {
    input,
    service = 'deepseek', // default AI: 'gemini' | 'deepseek' | 'openrouter' | 'google'
    model,
    conversationId,
    currentChartState,
    messageHistory,
    templateStructure, // NEW: Template structure metadata for generating template text content
    formatStructure,
    mode, // NEW: 'template' | 'chart'
    webSearch, // NEW
    searchProvider, // NEW: Override search provider ('brave' | 'tavily')
    includeImages // NEW: Toggle to force image fetching
  } = req.body;

  let creditDeducted = false;
  let deductDetails = null;
  const userId = req.user?.user_id || req.user?.id;
  const abortController = new AbortController();

  // Determine required AI credits: 1 for chart mode, 2 for template/format mode
  const isTemplateMode =
    mode === 'template' ||
    Boolean(templateStructure && Object.keys(templateStructure).length > 0) ||
    Boolean(formatStructure && Object.keys(formatStructure).length > 0);
  const requiredCredits = isTemplateMode ? 2 : 1;

  // Listen on response close (fires only when socket disconnects before response finishes)
  res.on('close', () => {
    if (!res.writableEnded) {
      console.log('Client aborted connection to /api/process-chart-enhanced. Cancelling generation.');
      abortController.abort(new DOMException('Client disconnected', 'AbortError'));
    }
  });

  try {

    if (!input) {
      return res.status(400).json({ error: 'Input text is required' });
    }

    // Security: If conversationId exists in the database, verify it belongs to this user.
    // Client-generated ephemeral conversation IDs (for unsaved/new chats) won't exist in DB yet, which is expected.
    if (conversationId && userId) {
      const { data: conv } = await supabaseAdminClient
        .from('conversations')
        .select('id, user_id')
        .eq('id', conversationId)
        .maybeSingle();

      if (conv && conv.user_id && String(conv.user_id) !== String(userId)) {
        return res.status(403).json({ error: 'Unauthorized: conversation does not belong to user' });
      }
    }

    // Phase 1: Atomically pre-reserve AI credit before executing expensive LLM inferences
    // Differential pricing: 1 AI credit for Chart mode, 2 AI credits for Template mode
    let updatedSubscription = null;
    if (userId) {
      const deductResult = await deductAiCredit(userId, requiredCredits);
      if (!deductResult || deductResult.exhausted || deductResult.success === false) {
        return res.status(403).json({
          error: requiredCredits > 1
            ? `Template mode requires ${requiredCredits} AI credits, but you have ${deductResult?.ai_credits_remaining ?? 0} remaining. Top up your AI credits to continue.`
            : 'AI credit limit reached. Purchase an AI Credits pack to continue generating charts.',
          code: 'AI_CREDITS_EXHAUSTED',
          requiredCredits,
          subscription: deductResult
        });
      }
      creditDeducted = true;
      deductDetails = {
        free: deductResult.deducted_free || 0,
        purchased: deductResult.deducted_purchased || 0,
        bucket: deductResult.deducted_bucket || 'free',
        amount: requiredCredits
      };
      updatedSubscription = deductResult;
    }

    // Pass clean user input and forward includeImages strictly via processor options
    const finalInput = input;
    const hasIncludeImagesFlag = typeof includeImages === 'boolean';

    // Service registry — lazy-loads only the requested AI provider SDK/processor on demand
    const geminiSvc = { load: () => import('./services/geminiService.js').then((m) => ({ generate: m.generateChartDataWithGemini, modify: m.modifyChartDataWithGemini })), apiKey: 'GEMINI_API_KEY' };
    const SERVICE_REGISTRY = {
      perplexity: { load: () => import('./services/perplexityService.js').then((m) => ({ generate: m.generateChartDataWithPerplexity, modify: m.modifyChartDataWithPerplexity })), apiKey: 'PERPLEXITY_API_KEY' },
      gemini: geminiSvc,
      openrouter: { load: () => import('./services/openrouterService.js').then((m) => ({ generate: m.generateChartDataWithOpenRouter, modify: m.modifyChartDataWithOpenRouter })), apiKey: 'OPENROUTER_API_KEY' },
      deepseek: { load: () => import('./services/deepseekService.js').then((m) => ({ generate: m.generateChartDataWithDeepSeek, modify: m.modifyChartDataWithDeepSeek })), apiKey: 'DEEPSEEK_API_KEY' },
      google: geminiSvc,
    };

    const svcEntry = SERVICE_REGISTRY[service] ?? SERVICE_REGISTRY.gemini;

    const apiKeyValue = process.env[svcEntry.apiKey];
    const isPlaceholder = !apiKeyValue || apiKeyValue.startsWith('your_') || apiKeyValue === '';

    if (isPlaceholder) {
      throw new Error(`API key for '${service}' is not configured. Set ${svcEntry.apiKey} in .env`);
    }

    const svc = await svcEntry.load();

    console.log(`🤖 Processing chart request using: ${service.toUpperCase()} (Model: ${model || 'default'})`);

    const processorOptions = {
      signal: abortController.signal,
      ...(hasIncludeImagesFlag ? { includeImages } : {}),
    };

    const aiResponse = (currentChartState && conversationId)
      ? await svc.modify(finalInput, currentChartState, messageHistory || [], model, templateStructure, formatStructure, webSearch, searchProvider, processorOptions)
      : await svc.generate(finalInput, model, templateStructure, formatStructure, webSearch, searchProvider, processorOptions);

    if (abortController.signal.aborted || res.writableEnded) {
      if (creditDeducted && userId) {
        creditDeducted = false;
        try {
          await refundAiCredit(userId, deductDetails || 'free');
        } catch (refundErr) {
          console.error('Failed to refund AI credit after client abort:', refundErr.message);
        }
      }
      return;
    }

    // Validate that we received chart data
    if (!aiResponse || (!aiResponse.chartType && !aiResponse.chartData && !aiResponse.data)) {
      throw new Error('AI service returned an empty or invalid chart response');
    }

    // Determine if this is a creation or modification
    const isModification = !!(currentChartState && conversationId);

    // Format response consistently
    const result = {
      chartType: aiResponse.chartType,
      chartData: aiResponse.chartData || aiResponse.data,
      // For creation: chartConfig is null — frontend builds from getDefaultConfigForType()
      // For modification: AI returns full chartConfig with styling changes
      chartConfig: isModification ? (aiResponse.chartConfig || aiResponse.options) : null,
      user_message: aiResponse.user_message,
      action: aiResponse.action || (isModification ? 'modify' : 'create'),
      changes: aiResponse.changes || [],
      service: service,
      _metadata: aiResponse._metadata,
      // Include template content if generated
      templateContent: aiResponse.templateContent || null,
      // Include format content if generated
      formatContent: aiResponse.formatContent || null,
      // Pass through AI-generated text metadata (creation only — frontend uses these to populate config)
      title: aiResponse.title || null,
      subtitle: aiResponse.subtitle || null,
      xAxisTitle: aiResponse.xAxisTitle || null,
      yAxisTitle: aiResponse.yAxisTitle || null,
      searchWarning: aiResponse.searchWarning || null,
      grounding: aiResponse.grounding || null,
      subscription: updatedSubscription
    };

    res.json(result);

  } catch (error) {
    console.error(`Error processing chart request with ${service || 'google'}:`, error);

    // Rollback reserved credit if generation failed or was aborted
    if (creditDeducted && userId) {
      try {
        await refundAiCredit(userId, deductDetails || 'free');
      } catch (refundErr) {
        console.error('Failed to refund AI credit after error:', refundErr.message);
      }
    }

    if (abortController.signal.aborted || error?.name === 'AbortError') {
      if (!res.writableEnded) {
        return res.status(499).json({ error: 'Client cancelled request' });
      }
      return;
    }

    if (!res.writableEnded) {
      res.status(500).json({
        error: error.message || 'Failed to process chart request'
      });
    }
  }
});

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