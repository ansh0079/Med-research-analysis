// ==========================================
// Express application — middleware + routes
// Entry point: server.js
// ==========================================

const express = require('express');
const http = require('http');
const { Server: SocketIOServer } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const pinoHttp = require('pino-http');
const client = require('prom-client');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync } = require('child_process');

// Config must load env first so all subsequent requires see populated process.env
const { loadEnv, serverConfig, clientConfig } = require('./config');
loadEnv();
// OTel is started by server.js before requiring this module; the otel module is
// idempotent (module-level sdk guard), but calling it here is redundant.

const logger = require('./server/config/logger');
const db = require('./database');
const cache = require('./cache');

const { rateLimit, userRateLimit, setMetricsRegistry, createSlowDown } = require('./server/middleware/rateLimiter');
const { optionalAuth, requireAuthJwt, requireAuthOrBeta, requireVerifiedEmail, requireRole, requirePaidFeature } = require('./server/middleware/auth');
const { validateProductionEnv } = require('./server/lib/productionReadiness');
const { auditLog } = require('./server/middleware/audit');
const { requireJson, validateAnalysisBody, validateBody, schemas } = require('./server/utils/validation');
const { safeFetch } = require('./server/utils/fetch');

const { registerHealthRoutes } = require('./server/routes/health');
const { registerSearchRoutes } = require('./server/routes/search');
const { registerUserRoutes } = require('./server/routes/user');
const { registerAccountRoutes } = require('./server/routes/account');
const { registerAnalyticsRoutes } = require('./server/routes/analytics');
const { registerCitationRoutes } = require('./server/routes/citations');
const { registerQualityRoutes } = require('./server/routes/quality');
const { registerAlertRoutes } = require('./server/routes/alerts');
const { registerAdminRoutes } = require('./server/routes/admin');
const { registerAdminTopicDraftRoutes } = require('./server/routes/adminTopicDrafts');
const { registerAdminMcqDraftRoutes } = require('./server/routes/adminMcqDrafts');
const { registerTopicDocumentRoutes } = require('./server/routes/topicDocuments');
const { registerAdminJobRoutes } = require('./server/routes/admin/jobs');
const { registerAdminObservabilityRoutes } = require('./server/routes/admin/observability');
const { registerAdminCurriculumRoutes } = require('./server/routes/admin/curriculum');
const { registerAdminQuestionAuditRoutes } = require('./server/routes/admin/questionAudit');
const { registerTeachingClaimRoutes } = require('./server/routes/teachingClaims');
const { registerAnnotationRoutes } = require('./server/routes/annotations');
const { registerAiExtraRoutes } = require('./server/routes/aiExtras');
const { registerEmbeddingStatusRoute } = require('./server/routes/embeddings');
const { registerAgentRoutes } = require('./server/routes/agent');
const { registerGuidelineRoutes } = require('./server/routes/guidelines');
const { registerLearningRoutes } = require('./server/routes/learning');
const { registerCuratedMcqRoutes } = require('./server/routes/curatedMcqs');

const { registerVectorSearchRoutes, registerPdfRoutes } = require('./server/routes/vector');
const { registerAiRoutes } = require('./server/routes/ai');
const { registerReviewRoutes } = require('./server/routes/review');
const { registerRecommendationRoutes } = require('./server/routes/recommendation');
const { registerBillingRoutes } = require('./server/routes/billing');
const { registerDeveloperRoutes } = require('./server/routes/developer');
const { registerCollaborationRoutes } = require('./server/routes/collaboration');
const { registerTeamRoutes } = require('./server/routes/team');
const { registerAuthRoutes } = require('./server/routes/auth');
const setupSocketHandlers = require('./server/socket-handler');
const { extendAiTimeout, DEFAULT_AI_TIMEOUT_MS } = require('./server/middleware/aiTimeout');

const { appendRagContext } = require('./server/synthesis-rag');
const { enqueueArticleForEmbedding, getWorkerStatus } = require('./server/saved-embedding-worker');
const { getQueueStatus } = require('./server/services/jobQueue');
const {
    getSloStatus,
    recordSloEvent,
    registerObservabilityMetrics,
    updateQueueMetrics,
} = require('./server/services/observabilityMetrics');
const { runQueueFailureDigest } = require('./server/services/queueFailureDigestService');
const { annotateActiveSpan } = require('./server/utils/tracing');
const { syntheticTrafficMiddleware } = require('./server/utils/syntheticTraffic');
const { enqueuePdfPreindex: _enqueuePdfPreindex } = require('./server/services/pdfPreindexService');
const { registerCsrfRoutes, requireCsrfToken } = require('./server/middleware/csrf');

// ==========================================
// Production safety checks
// ==========================================
if (process.env.NODE_ENV === 'production') {
    const { errors, warnings } = validateProductionEnv({ mode: 'runtime' });
    for (const warning of warnings) {
        logger.warn(warning);
    }
    for (const error of errors) {
        logger.fatal(error);
    }
    if (errors.length > 0) {
        process.exit(1);
    }
}

function resolveReleaseSha() {
    const configuredRelease =
        process.env.SENTRY_RELEASE ||
        process.env.RELEASE ||
        process.env.GITHUB_SHA ||
        process.env.VITE_GIT_SHA;

    if (configuredRelease && configuredRelease !== 'unknown') return configuredRelease;

    try {
        return execSync('git rev-parse HEAD', {
            cwd: __dirname,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
    } catch (_error) {
        return 'dev';
    }
}

function shouldTraceRequest(samplingContext) {
    const requestTarget =
        samplingContext?.request?.url ||
        samplingContext?.request?.path ||
        samplingContext?.name ||
        '';
    const requestPath = String(requestTarget);

    try {
        return new URL(requestPath, 'http://localhost').pathname.startsWith('/api/ai/');
    } catch (_error) {
        return requestPath.startsWith('/api/ai/');
    }
}

// ==========================================
// Sentry (optional)
// ==========================================
let Sentry;
if (process.env.SENTRY_DSN) {
    try {
        Sentry = require('@sentry/node');
        Sentry.init({
            dsn: process.env.SENTRY_DSN,
            environment: process.env.NODE_ENV || 'development',
            release: resolveReleaseSha(),
            integrations: [
                Sentry.httpIntegration(),
                Sentry.expressIntegration(),
            ],
            tracesSampler: (samplingContext) => {
                if (shouldTraceRequest(samplingContext)) {
                    return Number(process.env.SENTRY_AI_TRACES_SAMPLE_RATE || 0.2);
                }
                return Number(process.env.SENTRY_TRACES_SAMPLE_RATE || 0);
            },
            beforeSend(event) {
                if (event.exception?.values?.[0]?.value?.includes('Rate limit')) return null;
                return require('./server/lib/sentryScrub').scrubSentryEvent(event);
            },
        });
        logger.info('Sentry monitoring enabled');
    } catch (error) {
        logger.warn('Sentry not installed. Run: npm install @sentry/node');
    }
} else {
    logger.info('Sentry not configured. Add SENTRY_DSN to .env to enable.');
}

function traceAiRequest(req, res, next) {
    if (!Sentry) return next();

    return Sentry.startSpanManual(
        {
            name: `${req.method} ${req.path}`,
            op: 'http.server',
            forceTransaction: true,
            attributes: {
                'http.request.method': req.method,
                'url.path': req.path,
                'sentry.source': 'route',
            },
        },
        (span, finish) => {
            res.on('finish', () => {
                span.setAttribute('http.response.status_code', res.statusCode);
                finish();
            });
            return next();
        }
    );
}

logger.info({
    mistral: !!serverConfig.keys.mistral,
    gemini: !!serverConfig.keys.gemini,
    ncbi: !!serverConfig.keys.ncbi,
}, 'API keys status');

// ==========================================
// Prometheus metrics
// ==========================================
const metricsRegistry = new client.Registry();
client.collectDefaultMetrics({ register: metricsRegistry });
setMetricsRegistry(metricsRegistry);
registerObservabilityMetrics(metricsRegistry, client);
const httpRequestCounter = new client.Counter({
    name: 'medsearch_http_requests_total',
    help: 'Total HTTP requests',
    labelNames: ['method', 'route', 'status_code'],
    registers: [metricsRegistry],
});
const httpRequestDuration = new client.Histogram({
    name: 'medsearch_http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10],
    registers: [metricsRegistry],
});

// ==========================================
// Express app
// ==========================================
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const devOrigins = [
    'http://localhost:3000',
    'http://localhost:3002',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173',
];

const allowedOrigins =
    process.env.NODE_ENV === 'production'
        ? (process.env.CORS_ORIGINS?.split(',') || [])
        : devOrigins;

// Security headers
const isProd = process.env.NODE_ENV === 'production';
app.use(
    helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                styleSrc: isProd
                    // Keep production inline styles until the bundle audit can replace
                    // React/library injected styles with CSP nonces or hashes.
                    ? ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com']
                    : ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com'],
                scriptSrc: isProd
                    ? ["'self'", "'sha256-JwytWRjcOvtgeB4XPuaGzUboHydHDtL57NYG5dDpyhQ='"]
                    : ["'self'", "'unsafe-inline'", 'https://unpkg.com', 'https://cdn.tailwindcss.com', 'https://cdn.jsdelivr.net'],
                fontSrc: isProd
                    ? ["'self'", 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com']
                    : ["'self'", 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com'],
                imgSrc: ["'self'", 'data:', 'https:'],
                connectSrc: isProd
                    ? ["'self'", 'https://*.ingest.de.sentry.io', 'https://*.ingest.sentry.io']
                    : ["'self'", 'https://api.semanticscholar.org', 'https://eutils.ncbi.nlm.nih.gov', 'https://api.openalex.org'],
            },
        },
    })
);

app.use(cors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Session-Id', 'X-Requested-With', 'X-CSRF-Token', 'traceparent', 'baggage'],
    exposedHeaders: [
        'X-Request-Id',
        'X-Session-Id',
        'X-Usage-Used',
        'X-Usage-Limit',
        'X-Usage-Key',
        'X-Usage-Feature',
        'X-Search-Used',
        'X-Search-Limit',
        'X-Search-Key',
        'X-Search-Feature',
    ],
    credentials: true,
    maxAge: 86400,
}));
app.use(cookieParser());
app.use(optionalAuth);
// Stripe webhook needs the raw body for signature verification — must be before express.json()
app.use('/api/billing/webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '1mb' }));
app.use(compression({ threshold: 1024 }));

// CSRF protection
app.use((req, res, next) => {
    const unsafeMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (!unsafeMethod || process.env.NODE_ENV === 'test') return next();

    // Enhanced check: Verify the custom X-Requested-With header for non-GET requests
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite === 'cross-site') {
        return res.status(403).json({ error: 'CSRF protection: cross-site request blocked' });
    }
    const originHeader = String(req.headers.origin || '').trim();
    const refererHeader = String(req.headers.referer || '').trim();
    if (!originHeader && !refererHeader) return next();

    if (!req.headers['x-requested-with'] && process.env.NODE_ENV === 'production') {
        return res.status(403).json({ error: 'CSRF protection: missing required headers' });
    }

    const source = originHeader || refererHeader;
    if (!allowedOrigins.some((o) => source.startsWith(o))) {
        return res.status(403).json({ error: 'CSRF protection: untrusted origin' });
    }
    return next();
});

// Request logging with pino-http (binds req.log per-request with requestId)
app.use(
    pinoHttp({
        logger,
        genReqId: (req, res) => {
            const incoming = req.headers['x-request-id'];
            const requestId =
                typeof incoming === 'string' && incoming.trim() ? incoming.trim() : crypto.randomUUID();
            res.setHeader('X-Request-Id', requestId);
            return requestId;
        },
        customLogLevel: (req, res, err) => {
            if (err || res.statusCode >= 500) return 'error';
            if (res.statusCode >= 400) return 'warn';
            return 'info';
        },
    })
);

const { runWithRequestContext } = require('./server/utils/requestContext');
app.use((req, res, next) => {
    runWithRequestContext({ requestId: req.id }, () => next());
});

app.use((req, _res, next) => {
    annotateActiveSpan({
        'request.id': req.id,
    });
    next();
});

// Prometheus metrics per request
app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
        const durationSec = Number(process.hrtime.bigint() - start) / 1e9;
        const route = req.route?.path || 'unknown';
        const labels = { method: req.method, route: String(route), status_code: String(res.statusCode) };
        httpRequestCounter.inc(labels);
        httpRequestDuration.observe(labels, durationSec);
        if (req.method === 'GET' && req.path === '/api/search') {
            recordSloEvent('search_latency_p95', durationSec <= 3, durationSec);
        }
    });
    next();
});

// Classify uptime-monitor / bot traffic before any handler writes learning
// telemetry, so synthetic requests can be excluded from the training corpus.
app.use(syntheticTrafficMiddleware);

// Session tracking — skip for health probes, metrics, and static assets to
// avoid a cache+DB round trip on paths that never need session state.
const SESSION_SKIP_PATHS = /^\/(health|metrics|favicon\.ico|robots\.txt)/;
app.use(async (req, res, next) => {
    if (SESSION_SKIP_PATHS.test(req.path)) return next();
    let sessionId = req.headers['x-session-id'];
    if (!sessionId) sessionId = crypto.randomUUID();
    res.setHeader('X-Session-Id', sessionId);
    req.sessionId = sessionId;
    annotateActiveSpan({ 'session.id': sessionId });

    const existingSession = await cache.getSession(sessionId);
    if (!existingSession) {
        await cache.setSession(sessionId, { createdAt: new Date().toISOString() });
        // Monitor and bot requests carry no session of their own; storing one row each only grows the table.
        if (typeof db.createSession === 'function' && !req.isSynthetic) {
            try { await db.createSession(sessionId); } catch (e) {
                req.log?.warn?.({ err: e }, 'Failed to create DB session');
            }
        }
    } else if (typeof db.updateSessionActivity === 'function') {
        try { await db.updateSessionActivity(sessionId); } catch (e) {
            req.log.warn({ err: e }, 'Failed to update DB session activity');
        }
    }
    next();
});

// CSRF token issuance route (after sessions so tokens bind to sessionId)
registerCsrfRoutes(app);
// Enforce CSRF tokens on unsafe mutations (skip during tests to avoid breaking unit tests)
if (process.env.NODE_ENV !== 'test') {
    app.use(requireCsrfToken());
}

// Socket.IO broadcaster
const server = http.createServer(app);
const defaultServerTimeoutMs = Math.max(Number(process.env.SERVER_TIMEOUT_MS || DEFAULT_AI_TIMEOUT_MS), DEFAULT_AI_TIMEOUT_MS);
server.timeout = defaultServerTimeoutMs;
server.headersTimeout = defaultServerTimeoutMs + 5000;
const io = new SocketIOServer(server, {
    cors: { origin: allowedOrigins, methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'] },
});
const { createReviewService } = require('./server/services/reviewService');
const reviewServiceForSockets = createReviewService({ db });
const socketBroadcast = setupSocketHandlers(io, {
    canAccessReview: async (userId, reviewId) => {
        if (!userId) return false;
        const review = await reviewServiceForSockets.getProject(reviewId);
        if (!review) return false;
        if ((review.owner_type || 'session') === 'user') {
            return review.owner_id === userId;
        }
        return false;
    },
});
app.use((req, res, next) => {
    req.io = io;
    req.broadcast = socketBroadcast;
    next();
});

// ==========================================
// Route registration
// ==========================================

const enqueuePdfPreindex = (article) => _enqueuePdfPreindex(article, { cache, db, serverConfig, fetch: safeFetch });

const { requireMonthlyLimit, requireDailySearchLimit } = require('./server/middleware/usageLimit');

const routeDeps = {
    serverConfig, clientConfig, db, cache, rateLimit, userRateLimit,
    requireJson, requireAuthJwt, requireAuthOrBeta, requireVerifiedEmail, requireRole, requirePaidFeature,
    requireMonthlyLimit, requireDailySearchLimit,
    validateAnalysisBody, validateBody, schemas,
    metricsRegistry,
    fetch: safeFetch,
    auditLog,
    enqueuePdfPreindex,
};

// Long-running AI routes (LLM synthesis, streaming, quiz generation)
app.use('/api/ai', traceAiRequest);
app.use('/api/ai', extendAiTimeout());
app.use('/api/quiz', extendAiTimeout());
app.use('/api/agent', extendAiTimeout());

// Progressive slowdown for AI-heavy routes to soften brute-force abuse
const aiSlowDown = createSlowDown(60, 10, 500);
app.use('/api/ai', aiSlowDown);
app.use('/api/quiz', aiSlowDown);
app.use('/api/agent', aiSlowDown);

registerHealthRoutes(app, routeDeps);
registerSearchRoutes(app, routeDeps);
registerUserRoutes(app, { ...routeDeps, enqueueArticleForEmbedding, enqueuePdfPreindex });
registerAccountRoutes(app, routeDeps);
registerAnalyticsRoutes(app, routeDeps);
registerCitationRoutes(app, routeDeps);
registerQualityRoutes(app, routeDeps);
registerAlertRoutes(app, routeDeps);
registerAdminRoutes(app, routeDeps);
registerAdminTopicDraftRoutes(app, routeDeps);
registerAdminMcqDraftRoutes(app, routeDeps);
registerTopicDocumentRoutes(app, routeDeps);
registerAdminJobRoutes(app, routeDeps);
registerAdminObservabilityRoutes(app, routeDeps);
registerAdminCurriculumRoutes(app, routeDeps);
registerAdminQuestionAuditRoutes(app, routeDeps);
registerTeachingClaimRoutes(app, routeDeps);
registerAnnotationRoutes(app, routeDeps);
registerAiExtraRoutes(app, { ...routeDeps, requirePaidFeature });
registerEmbeddingStatusRoute(app, { getWorkerStatus, requireAuthJwt });
registerAgentRoutes(app, routeDeps);
registerGuidelineRoutes(app, routeDeps);
registerLearningRoutes(app, routeDeps);
registerCuratedMcqRoutes(app, routeDeps);
registerAuthRoutes(app, routeDeps);

registerVectorSearchRoutes(app, routeDeps);
registerPdfRoutes(app, routeDeps);
registerAiRoutes(app, { ...routeDeps, appendRagContext });
registerReviewRoutes(app, routeDeps);
registerRecommendationRoutes(app, routeDeps);
registerBillingRoutes(app, routeDeps);
registerDeveloperRoutes(app, routeDeps);

registerTeamRoutes(app, routeDeps);

// Queue status (admin only)
app.get('/api/admin/queues', requireAuthJwt, requireRole('admin'), async (req, res) => {
    const status = await getQueueStatus();
    updateQueueMetrics(status);
    res.json(status);
});

app.get('/api/admin/queues/failures', requireAuthJwt, requireRole('admin'), async (req, res) => {
    res.json(await runQueueFailureDigest({ log: req.log || logger }));
});

app.get('/api/admin/slo-status', requireAuthJwt, requireRole('admin'), async (req, res) => {
    res.json(getSloStatus());
});

registerCollaborationRoutes(app, routeDeps);

// API documentation (dev / staging only)
if (process.env.NODE_ENV !== 'production' || process.env.ENABLE_API_DOCS === 'true') {
    try {
        const swaggerUi = require('swagger-ui-express');
        const openApiSpec = require('./docs/openapi.json');
        app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, {
            explorer: true,
            customSiteTitle: 'MedResearch API Docs',
        }));
        app.get('/api/docs.json', (req, res) => res.json(openApiSpec));
    } catch (_err) {
        logger.warn('Swagger UI not available; ensure docs/openapi.json exists');
    }
}

// API fallback only: static chunks and page navigation must not consume the
// shared API quota or a series of normal page loads starts returning 429.
app.use('/api', rateLimit(200, 60));

// Serve built frontend in production — placed after all API routes
// so express.static never shadows an /api endpoint
const distDir = path.join(__dirname, 'dist');
const distIndex = path.join(distDir, 'index.html');
if ((process.env.NODE_ENV !== 'test' || process.env.E2E_SERVE_STATIC === 'true') && fs.existsSync(distIndex)) {
    app.use('/assets', express.static(path.join(distDir, 'assets'), {
        maxAge: '1y',
        immutable: true,
    }));
    app.use(express.static(distDir, { maxAge: 0 }));
    app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path.startsWith('/health') || req.path.startsWith('/socket.io')) {
            return next();
        }
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.sendFile(distIndex);
    });
}

// ==========================================
// Global error handler
// ==========================================

// Sentry error handler must be registered before our custom error handler
// but after all routes, so it captures errors from any route.
if (Sentry) {
    Sentry.setupExpressErrorHandler(app);
}

// 404 — must be after all routes and static serving
app.use((req, res, next) => {
    res.status(404).json({ error: 'Endpoint not found', path: req.path, method: req.method });
});

const { isAppError, normalizeToAppError } = require('./server/errors/appErrors');


app.use((err, req, res, _next) => {
    const log = req.log || logger;
    log.error({ err, path: req.path, method: req.method }, 'Unhandled error');

    const isDev = process.env.NODE_ENV === 'development';

    if (isAppError(err)) {
        return res.status(err.status || 500).json({
            ...err.toJSON(),
            requestId: req.id,
        });
    }

    const normalized = normalizeToAppError(err);
    if (isAppError(normalized) && normalized.code !== 'INTERNAL_ERROR') {
        return res.status(normalized.status || 500).json({
            ...normalized.toJSON(),
            requestId: req.id,
        });
    }

    if (err instanceof SyntaxError && 'body' in err) {
        return res.status(400).json({ error: 'Bad Request', message: 'Invalid JSON in request body' });
    }

    if (err.name === 'ValidationError') {
        return res.status(400).json({ error: 'Validation Error', message: err.message, details: err.details });
    }
    if (err.name === 'UnauthorizedError') {
        return res.status(401).json({ error: 'Unauthorized', message: err.message });
    }
    if (err.code === 'SQLITE_ERROR' || err.code === 'SQLITE_FULL') {
        return res.status(500).json({ error: 'Database Error', message: 'An error occurred while accessing the database' });
    }

    const message = isDev ? (err.message || 'Internal Server Error') : 'Internal Server Error';
    res.status(err.status || 500).json({
        error: message,
        requestId: req.id,
        ...(isDev && { stack: err.stack }),
    });
});

module.exports = { app, server, io };
