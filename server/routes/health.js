const crypto = require('crypto');
const { lineageEnforcementMode } = require('../services/search/generationEvidenceContext');
const { requireAuthJwt, requireRole } = require('../middleware/auth');
const { checkDbContract } = require('../services/dbContract');
const { getQueueStatus } = require('../services/jobQueue');
const { updateQueueMetrics, refreshCronHeartbeatMetrics } = require('../services/observabilityMetrics');
const { version: APP_VERSION } = require('../../package.json');

function timingSafeTokenEqual(provided, expected) {
    if (!provided || !expected) return false;
    const a = Buffer.from(String(provided));
    const b = Buffer.from(String(expected));
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

/**
 * Prometheus scrapers use METRICS_SCRAPE_TOKEN (X-Metrics-Token or Bearer).
 * Admins may still authenticate with JWT + admin role.
 */
function requireMetricsAccess(req, res, next) {
    const scrapeToken = process.env.METRICS_SCRAPE_TOKEN;
    if (scrapeToken) {
        const headerToken = req.get('x-metrics-token');
        const auth = req.get('authorization') || '';
        const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1];
        if (timingSafeTokenEqual(headerToken, scrapeToken) || timingSafeTokenEqual(bearer, scrapeToken)) {
            return next();
        }
    }
    return requireAuthJwt(req, res, (err) => {
        if (err) return next(err);
        return requireRole('admin')(req, res, next);
    });
}

async function checkDatabaseHealth(db) {
    const start = Date.now();
    if (!db?.get) {
        return {
            ok: false,
            latencyMs: null,
            error: 'Database query interface unavailable',
        };
    }

    try {
        await db.get('SELECT 1 AS health_check');
        return {
            ok: true,
            latencyMs: Date.now() - start,
            error: null,
        };
    } catch (err) {
        return {
            ok: false,
            latencyMs: Date.now() - start,
            error: err?.message || 'Database health query failed',
        };
    }
}

async function readRedisPersistence(cache) {
    const redis = cache?.redis;
    if (!redis || typeof redis.config !== 'function') {
        return { configured: false, appendonly: null };
    }
    try {
        const reply = await redis.config('GET', 'appendonly');
        const value = Array.isArray(reply) ? String(reply[1] || '') : '';
        return { configured: true, appendonly: value || 'unknown' };
    } catch {
        return { configured: true, appendonly: 'unreadable' };
    }
}

function registerHealthRoutes(app, { serverConfig, clientConfig, cache, db, metricsRegistry }) {
    app.get('/health', async (req, res) => {
        try {
            const cacheStats = cache.getStats();
            const databaseContract = checkDbContract(db);
            const database = await checkDatabaseHealth(db);
            const healthy = database.ok;
            const statusCode = healthy ? 200 : 503;
            res.status(statusCode).json({
                status: healthy ? 'ok' : 'degraded',
                version: APP_VERSION,
                // Stamped at image build time from the deploying commit (GIT_SHA build arg).
                gitSha: process.env.GIT_SHA || 'unknown',
                timestamp: new Date().toISOString(),
                features: {
                    localAI: !!serverConfig.features.enableLocalAI,
                    cloudAI: !!(serverConfig.keys.gemini || serverConfig.keys.mistral),
                    semanticScholar: !!serverConfig.keys.semantic,
                    openAlex: true, // Free open API — no key required; always available
                    database: true,
                    caching: true,
                },
                // The behaviour flags that decide what production actually does. A default flipped
                // from shadow to enforce with no way to see which mode was live; posture you cannot
                // read is posture you cannot verify after a deploy. Names and modes only - these say
                // what the rules are, never a credential or a threshold worth probing.
                policy: {
                    provenanceEnforcement: lineageEnforcementMode(),
                    laneRanking: String(process.env.LANE_RANKING || 'v1').toLowerCase(),
                    laneRetrieval: require('../services/unifiedEvidenceSearch/laneQueries').laneRetrievalMode(),
                    retentionDeleting: String(process.env.RETENTION_ENABLED || 'false').toLowerCase() === 'true',
                    schedulersPaused: [...require('../services/ops/schedulerPause').pausedSchedulers()],
                    picoRerankMode: String(process.env.SEARCH_PICO_RERANK_MODE || 'specific').toLowerCase(),
                },
                cache: {
                    keys: cacheStats.keys,
                    hitRate: cacheStats.hitRate,
                    layers: await require('../services/ops/cacheLayerMetrics').cacheLayerSnapshot(),
                    persistence: await readRedisPersistence(cache),
                },
                databaseContract: {
                    ok: databaseContract.ok,
                    requiredMethodCount: databaseContract.requiredMethodCount,
                    missing: databaseContract.missing,
                },
                database: {
                    ok: database.ok,
                    latencyMs: database.latencyMs,
                    error: database.error,
                },
            });
        } catch (error) {
            req.log.error({ err: error }, 'Health check failed');
            res.status(503).json({
                status: 'error',
                timestamp: new Date().toISOString(),
                message: 'Service unavailable',
            });
        }
    });

    app.get('/api/config', (req, res) => {
        res.json({
            apiEndpoints: clientConfig.apiEndpoints,
            features: {
                ...clientConfig.features,
                vectorSearch:
                    db.isVectorSearchAvailable(),
                teamWorkspaces: true,
                qualityScoring: true,
                digestEmails: true,
            },
            gemini: clientConfig.gemini,
            mistral: clientConfig.mistral,
            oauth: clientConfig.oauth,
            defaultProvider: clientConfig.defaultProvider,
            betaMode: clientConfig.betaMode,
            betaOpenAccess: clientConfig.betaOpenAccess,
        });
    });

    app.get('/metrics', requireMetricsAccess, async (req, res) => {
        try {
            const queueStatus = await getQueueStatus().catch(() => null);
            if (queueStatus) updateQueueMetrics(queueStatus);
            await refreshCronHeartbeatMetrics(db).catch(() => null);
            res.set('Content-Type', metricsRegistry.contentType);
            res.end(await metricsRegistry.metrics());
        } catch (error) {
            req.log.error({ err: error }, 'Failed to collect metrics');
            res.status(500).end('metrics_unavailable');
        }
    });
}

module.exports = { registerHealthRoutes, checkDatabaseHealth, requireMetricsAccess };
