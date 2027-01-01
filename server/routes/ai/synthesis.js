'use strict';

const { TEMPERATURE, MAX_OUTPUT_TOKENS } = require('../../services/aiService');
const { resolveProvider } = require('../../utils/aiProvider');
const { setupSSE, sendSSE } = require('../../utils/sse');
const {
    runFullSynthesisGeneration,
    prepareSynthesisContext,
    runSynthesisConflictExtraction,
    parseSynthesisText,
    validateSynthesisCitations,
    buildSynthesisResult,
    persistSynthesisResult,
    getSynthesisCacheKey,
    selectTopSynthesisArticles,
} = require('../../services/synthesisGenerationCore');
const {
    getPaperSynopsisArticleId,
    invalidatePaperSynopsisCache,
    invalidateStoredPaperSynopsis,
    findReusableStoredSynopsis,
} = require('../../services/paperSynopsisCore');
const { dropCompletedSynopsisJobs } = require('../../services/ai/synopsisJobInvalidation');
const { recordBanditReward } = require('../../services/personalizationBanditService');
const {
    synopsisFeedbackReward,
    synopsisRegenerationTargets,
} = require('../../services/learningLoopSignalService');
const { getOrEnqueueFullSynthesis, getOrEnqueuePaperSynopsis } = require('../../services/aiGenerationJobService');
const { persistPaperTeachingObject, stableArticleUid } = require('../../services/teachingObjectService');
const { resolveGenerationEvidence, publicLineage } = require('../../services/search/generationEvidenceContext');
const { getHierarchicalSynthesis, setHierarchicalSynthesis, needsRegeneration } = require('../../services/hierarchicalCacheService');
const { streamSynthesisGeneration } = require('../../services/progressiveStreamingService');

function registerSynthesisRoutes(app, {
    db,
    cache,
    serverConfig,
    fetchImpl,
    ai,
    logger,
    limitBodySize,
    requireJson,
    requireAiAuth,
    requireAuthJwt,
    requireVerifiedEmail,
    requirePaidFeature,
    requireMonthlyLimit,
    rateLimit,
    aiUserLimit,
    synthesisLimit,
    validateBody,
    schemas,
    helpers,
    appendRagContext = null,
}) {
    const { maybeStoreTopicKnowledge, attachEvidenceDeltaIfAvailable } = helpers;

    app.post('/api/ai/synthesize', limitBodySize(2 * 1024 * 1024), requireJson, requireAiAuth, requireVerifiedEmail, requirePaidFeature('aiSynthesis'), requireMonthlyLimit('synthesisPerMonth', 'ai_synthesis'), synthesisLimit(3, 3600), validateBody(schemas.synthesize), async (req, res) => {
        const { articles, topic, provider = 'auto', async: asyncJob } = req.body;

        if (!Array.isArray(articles) || articles.length === 0) {
            return res.status(400).json({ error: 'At least one article is required for synthesis' });
        }

        const topArticles = selectTopSynthesisArticles(articles);

        // Default to async background job to avoid request timeouts on long synthesis.
        // Clients can pass async: false to opt into the legacy inline (blocking) path.
        if (asyncJob !== false) {
            try {
                const out = await getOrEnqueueFullSynthesis({
                    db,
                    topic: topic || '',
                    articles: topArticles,
                    provider,
                    serverConfig,
                    fetchImpl,
                    cache,
                    logger: req.log,
                    userId: req.user?.id || null,
                    retrievedArticleCount: articles.length,
                });
                const code = out.status === 'queued' || out.status === 'running' ? 202 : 200;
                return res.status(code).json(out);
            } catch (error) {
                req.log.error({ err: error }, 'Synthesis async enqueue error');
                return res.status(500).json({ error: 'Internal Server Error' });
            }
        }

        try {
            // Check hierarchical cache before generating. L3 hit (full synthesis) is
            // valid only when no new articles have appeared since it was cached.
            const cacheScope = { userId: req.user?.id || null };
            const cached = await getHierarchicalSynthesis(cache, topic || '', topArticles, cacheScope);
            if (cached?.hit && cached.level === 3 && cached.data && !needsRegeneration(cached.data, topArticles)) {
                return res.json({
                    ...cached.data,
                    retrievedArticleCount: Math.max(Number(cached.data.retrievedArticleCount) || 0, articles.length),
                    _source: 'hierarchical_cache',
                });
            }

            const result = await runFullSynthesisGeneration({
                articles: topArticles,
                topic: topic || 'General Medical Inquiry',
                provider,
                db,
                cache,
                serverConfig,
                fetchImpl,
                userId: req.user?.id || null,
                sessionId: req.sessionId || null,
                appendRagContext,
                retrievedArticleCount: articles.length,
            });
            void maybeStoreTopicKnowledge({
                topic,
                synthesis: result.synthesis,
                articles: topArticles,
                provider: result.audit?.provider,
                model: result.audit?.model,
                log: req.log,
            });
            void setHierarchicalSynthesis(cache, topic || '', topArticles, result, cacheScope).catch((err) => {
                req.log.debug({ err, topic }, 'hierarchical synthesis cache write failed; synthesis will regenerate');
            });
            await db.logEvent('synthesize', req.sessionId, {
                topic,
                articleCount: topArticles.length,
                citationOk: result.citationValidation?.ok ?? null,
                citationIssueCount: result.citationValidation?.issueCount ?? null,
            });
            res.json(result);
        } catch (error) {
            req.log.error({ err: error }, 'Synthesis error');
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    app.post('/api/ai/synthesize/stream', limitBodySize(2 * 1024 * 1024), requireJson, requireAiAuth, requireVerifiedEmail, requirePaidFeature('aiSynthesis'), requireMonthlyLimit('synthesisPerMonth', 'ai_synthesis'), aiUserLimit(5, 60), validateBody(schemas.synthesize), async (req, res) => {
        const { articles, topic, provider = 'auto', progressive = false } = req.body;

        if (!Array.isArray(articles) || articles.length === 0) {
            return res.status(400).json({ error: 'At least one article is required for synthesis' });
        }

        // Progressive mode: richer progress events (preparing/retrieving/generating
        // stages with percentage) rather than raw text chunks. Clients opt in via
        // progressive:true in the request body.
        if (progressive) {
            return streamSynthesisGeneration(res, {
                articles, topic, db, cache, serverConfig, fetchImpl,
                userId: req.user?.id || null,
                ai,
            }).catch((err) => {
                req.log.error({ err }, 'Progressive synthesis stream error');
                if (!res.headersSent) res.status(500).end();
            });
        }

        const topArticles = selectTopSynthesisArticles(articles);
        const synthesisPersonalization = { userId: req.user?.id || null };
        const cacheKey = getSynthesisCacheKey(topic, topArticles, null, synthesisPersonalization);
        const cached = await cache.getAsync(cacheKey);
        if (cached) {
            setupSSE(res);
            const promptHash = cached.audit?.promptHash;
            const derivedJobKey = cached.jobKey || (promptHash ? `syn:${promptHash}` : null);
            sendSSE(res, 'result', {
                ...cached,
                cached: true,
                retrievedArticleCount: Math.max(Number(cached.retrievedArticleCount) || 0, articles.length),
                jobKey: derivedJobKey || cached.jobKey,
            });
            sendSSE(res, 'done', {});
            return res.end();
        }

        try {
            const context = await prepareSynthesisContext({
                articles: topArticles,
                topic,
                db,
                cache,
                userId: req.user?.id || null,
                sessionId: req.sessionId || null,
                appendRagContext,
                ragKeys: serverConfig?.keys || null,
            });

            setupSSE(res);

            const { provider: selectedProvider, model: selectedModel } = resolveProvider({ provider }, serverConfig);
            if (!selectedProvider) {
                sendSSE(res, 'error', { message: 'No AI provider configured. Add ANTHROPIC_API_KEY to .env' });
                return res.end();
            }

            let rawText = '';
            for await (const chunk of ai.callTextStream(context.prompt, selectedProvider, selectedModel, { temperature: TEMPERATURE.synthesis, maxOutputTokens: MAX_OUTPUT_TOKENS.synthesis, usage: { operation: 'synthesis_stream' } })) {
                rawText += chunk;
                sendSSE(res, 'chunk', { text: chunk });
            }

            let synthesis = parseSynthesisText(rawText);
            // Harden the streamed path the same way as async full synthesis.
            const { validateAiOutput } = require('../../services/aiOutputValidation');
            const validated = validateAiOutput('full_synthesis', synthesis, { allowDegrade: true });
            if (validated.ok) {
                synthesis = validated.data;
            } else if (validated.degraded) {
                synthesis = { ...synthesis, ...validated.degraded };
                req.log?.warn?.({ errors: validated.errors, topic }, 'Stream synthesis degraded after validation');
            }
            synthesis._contextArticles = context.enrichedArticles || context.topArticles;
            const citationValidation = await validateSynthesisCitations(synthesis, {
                sourceCount: context.topArticles.length,
                guidelineCount: context.guidelines.length,
                embeddingKeys: serverConfig?.keys || null,
            });
            const conflictExtraction = await runSynthesisConflictExtraction({
                topArticles: context.topArticles,
                guidelines: context.guidelines,
                topic,
                serverConfig,
                fetchImpl,
                provider: selectedProvider,
                db,
                cache,
                log: req.log,
            });
            const result = buildSynthesisResult({
                synthesis,
                topic,
                topArticles: context.topArticles,
                sourceMap: context.sourceMap,
                citationValidation,
                retractedUids: context.retractedUids,
                retractionResults: context.retractionResults,
                prompt: context.prompt,
                provider: selectedProvider,
                model: selectedModel,
                fullTextIndexedCount: context.fullTextIndexedCount,
                fullTextCoverageRatio: context.fullTextCoverageRatio,
                conflictMatrix: conflictExtraction.conflictMatrix,
                guidelineAlignment: conflictExtraction.guidelineAlignment,
                retrievedArticleCount: articles.length,
            });

            await persistSynthesisResult({
                db,
                cache,
                cacheKey: context.cacheKey,
                result,
                topic,
                synthesis,
                topArticles: context.topArticles,
                model: selectedModel,
                serverConfig,
                userId: req.user?.id || null,
                provider: selectedProvider,
            });
            void maybeStoreTopicKnowledge({
                topic,
                synthesis,
                articles: context.topArticles,
                provider: selectedProvider,
                model: selectedModel,
                log: req.log,
            });
            await db.logEvent('synthesize', req.sessionId, {
                topic,
                articleCount: topArticles.length,
                citationOk: result.citationValidation?.ok ?? null,
                citationIssueCount: result.citationValidation?.issueCount ?? null,
            });

            sendSSE(res, 'result', result);
            sendSSE(res, 'done', {});
            res.end();
        } catch (error) {
            req.log.error({ err: error }, 'Synthesis stream error');
            if (!res.headersSent) {
                return res.status(500).json({ error: 'Internal Server Error' });
            }
            sendSSE(res, 'error', { message: error.message || 'Stream error' });
            res.end();
        }
    });

    // ─────────────────────────────────────────────────────────────────
    // POST /api/ai/synopsis
    // Single-article structured synopsis — returns the 13-field schema.
    // Cached 24 hours. Both sync and async go through getOrEnqueuePaperSynopsis.
    // Queue by default; explicit async=false retains the synchronous API contract.
    // ─────────────────────────────────────────────────────────────────
    app.post('/api/ai/synopsis', limitBodySize(512 * 1024), requireJson, requireAiAuth, requirePaidFeature('aiSynthesis'), rateLimit(20, 60), validateBody(schemas.synopsis), async (req, res) => {
        const { article: requestedArticle, provider = 'auto', async: asyncJob, topic = '', trainingStage: requestedTrainingStage = null, evidenceSnapshotId = null, synopsisStyleArmId = null } = req.body;
        try {
            // Lineage: when the request names a search snapshot, its stored text is authoritative
            // over the client's copy. No snapshot is 'unlinked'; a bad one is 'invalid', never linked.
            const evidence = await resolveGenerationEvidence(db, {
                snapshotId: evidenceSnapshotId,
                userId: req.user?.id || null,
                sessionId: req.sessionId || null,
                articles: [requestedArticle],
                reason: 'synopsis',
            });
            if (evidence.lineage.status === 'invalid') {
                return res.status(409).json({ error: 'Search evidence is unavailable; run the search again.', code: 'EVIDENCE_SNAPSHOT_INVALID' });
            }
            const article = evidence.articles[0] || requestedArticle;
            const evidenceLineage = publicLineage(evidence.lineage);
            const lineage = evidence.lineage;
            let trainingStage = requestedTrainingStage;
            if (!trainingStage && req.user?.id && db?.getLearningProfile) {
                const profile = await db.getLearningProfile(req.user.id).catch((err) => {
                    logger.warn({ err }, 'getLearningProfile for synopsis failed');
                    return null;
                });
                trainingStage = profile?.trainingStage || profile?.training_stage || null;
            }
            const forceSync = asyncJob === false;
            const out = await getOrEnqueuePaperSynopsis({
                db,
                article,
                provider,
                serverConfig,
                fetchImpl,
                cache,
                logger: req.log,
                topic,
                trainingStage,
                userId: req.user?.id || null,
                forceSync,
                sessionId: req.sessionId,
                log: req.log,
                lineage,
                synopsisStyleArmId,
            });
            if (out.status === 'failed') {
                const status = /No AI service|No AI provider/.test(out.errorMessage || '') ? 503 : 500;
                return res.status(status).json({ error: out.errorMessage || 'Synopsis generation failed' });
            }
            const code = out.status === 'queued' || out.status === 'running' ? 202 : 200;
            const withDelta = code === 200
                ? await attachEvidenceDeltaIfAvailable(out, topic, req.user?.id || null)
                : out;
            return res.status(code).json({ ...withDelta, evidenceLineage });
        } catch (error) {
            req.log.error({ err: error }, 'Synopsis generation error');
            const status = /No AI service|No AI provider/.test(error.message) ? 503 : 500;
            return res.status(status).json({ error: error.message });
        }
    });

    // Open to both authenticated physicians and anonymous readers with session tracking.
    app.post('/api/ai/synopsis/feedback', limitBodySize(128 * 1024), requireJson, rateLimit(60, 60), async (req, res) => {
        const {
            article,
            articleUid,
            topic = null,
            trainingStage = null,
            provider = null,
            model = null,
            feedbackType,
            reason = null,
            cached = null,
            banditMeta = null,
        } = req.body || {};
        const type = String(feedbackType || '').trim();
        const uid = articleUid || (article ? getPaperSynopsisArticleId(article) : null);
        if (!uid || !['helpful', 'not_helpful'].includes(type)) {
            return res.status(400).json({ error: 'articleUid/article and feedbackType (helpful|not_helpful) are required' });
        }
        try {
            const regenerationTargets = type === 'not_helpful' ? synopsisRegenerationTargets(reason) : [];
            if (db?.recordSynopsisFeedback) {
                await db.recordSynopsisFeedback({
                    userId: req.user?.id || null,
                    sessionId: req.sessionId,
                    articleUid: uid,
                    topic,
                    trainingStage,
                    provider,
                    model,
                    feedbackType: type,
                    reason,
                    metadata: { cached, regenerationTargets },
                });
            }
            if (type === 'not_helpful') {
                // The finished job would otherwise hand the rejected summary straight back.
                await dropCompletedSynopsisJobs({ db, cache, articleId: uid }).catch((err) => {
                    logger.warn({ err, articleUid: uid }, 'synopsis job invalidation failed');
                });
                if (article) {
                    await invalidatePaperSynopsisCache({
                        cache,
                        article,
                        selectedModel: model,
                        trainingStage,
                        synopsisStyleArmId: banditMeta?.policyType === 'synopsis_style' ? banditMeta.armId : null,
                        db,
                        userId: req.user?.id || null,
                    }).catch((err) => {
                        logger.warn({ err, articleUid: uid }, 'synopsis cache invalidation failed');
                        return false;
                    });
                }
                await invalidateStoredPaperSynopsis(db, uid, {
                    styleArmId: banditMeta?.policyType === 'synopsis_style' ? banditMeta.armId : null,
                }).catch((err) => {
                    logger.warn({ err, articleUid: uid }, 'stored synopsis invalidation failed');
                    return false;
                });
                if (topic && db?.markSynthesisSnapshotStale) {
                    await db.markSynthesisSnapshotStale(topic).catch((err) => {
                        logger.warn({ err, topic }, 'markSynthesisSnapshotStale failed');
                    });
                }
            }
            if (db?.logEvent) {
                await db.logEvent(type === 'helpful' ? 'synopsis_feedback_helpful' : 'synopsis_feedback_not_helpful', req.sessionId, {
                    articleUid: uid,
                    topic,
                    trainingStage,
                }).catch((err) => { logger.warn({ err }, 'synopsis feedback logEvent failed'); return null; });
            }
            // Close the synopsis_style bandit reward loop
            let armId = banditMeta?.policyType === 'synopsis_style' ? banditMeta.armId : null;
            let decisionId = null;
            if (!armId && db?.all) {
                const recentDecision = await db.all(
                    `SELECT id, arm_id FROM personalization_decisions
                     WHERE policy_type = 'synopsis_style' AND article_uid = ?
                     ORDER BY created_at DESC LIMIT 1`,
                    [uid]
                ).catch(() => []);
                if (recentDecision?.[0]?.arm_id) {
                    armId = recentDecision[0].arm_id;
                    decisionId = recentDecision[0].id;
                }
            }
            if (armId) {
                const reward = synopsisFeedbackReward(type, reason);
                // reward === 0 means "not this arm's fault" (e.g. a factual/trust
                // complaint) — don't touch the style arm's posterior at all.
                if (reward !== 0) {
                    if (decisionId && db?.updatePersonalizationDecisionReward) {
                        await db.updatePersonalizationDecisionReward(decisionId, {
                            immediateReward: reward,
                            totalReward: reward,
                        }).catch(() => null);
                    }
                    recordBanditReward(db, 'synopsis_style', armId, reward, req.user?.id ?? null, {
                        applicationKey: `synopsis_feedback:${uid}:${req.sessionId || req.user?.id || 'anon'}:${type}`,
                        decisionId,
                        source: 'synopsis_feedback',
                    }).catch((err) => logger.warn({ err, armId }, 'synopsis bandit reward failed'));
                }
            }

            return res.json({
                ok: true,
                feedbackType: type,
                cacheInvalidated: type === 'not_helpful',
                regenerationTargets,
            });
        } catch (error) {
            req.log.error({ err: error }, 'Synopsis feedback error');
            return res.status(500).json({ error: 'Failed to record synopsis feedback' });
        }
    });

    // Pairwise synopsis preference comparison (closing user preference RL loop)
    app.post('/api/ai/synopsis/preference', limitBodySize(128 * 1024), requireJson, rateLimit(60, 60), async (req, res) => {
        const {
            articleUid,
            topic = null,
            preferred = null,
            rejected = null,
            reason = null,
        } = req.body || {};

        const uid = String(articleUid || '').trim();
        const prefArm = String(preferred?.armId || '').trim();
        const rejArm = String(rejected?.armId || '').trim();

        if (!uid || !prefArm || !rejArm) {
            return res.status(400).json({ error: 'articleUid, preferred.armId, and rejected.armId are required' });
        }

        try {
            const preferredReward = 1.0;
            const rejectedReward = -0.5;
            let preferredDecisionUpdated = false;
            let rejectedDecisionUpdated = false;

            if (db?.all) {
                const recentDecisions = await db.all(
                    `SELECT id, arm_id FROM personalization_decisions
                     WHERE policy_type = 'synopsis_style' AND article_uid = ?
                     ORDER BY created_at DESC LIMIT 6`,
                    [uid]
                ).catch(() => []);

                for (const dec of recentDecisions) {
                    if (dec.arm_id === prefArm && !preferredDecisionUpdated && db.updatePersonalizationDecisionReward) {
                        await db.updatePersonalizationDecisionReward(dec.id, {
                            immediateReward: preferredReward,
                            totalReward: preferredReward,
                        }).catch(() => null);
                        preferredDecisionUpdated = true;
                    } else if (dec.arm_id === rejArm && !rejectedDecisionUpdated && db.updatePersonalizationDecisionReward) {
                        await db.updatePersonalizationDecisionReward(dec.id, {
                            immediateReward: rejectedReward,
                            totalReward: rejectedReward,
                        }).catch(() => null);
                        rejectedDecisionUpdated = true;
                    }
                }
            }

            await recordBanditReward(db, 'synopsis_style', prefArm, preferredReward, req.user?.id ?? null, {
                applicationKey: `synopsis_pref:${uid}:${prefArm}:pos`,
                source: 'synopsis_preference_preferred',
            }).catch((err) => logger.warn({ err, armId: prefArm }, 'preferred bandit reward failed'));

            await recordBanditReward(db, 'synopsis_style', rejArm, rejectedReward, req.user?.id ?? null, {
                applicationKey: `synopsis_pref:${uid}:${rejArm}:neg`,
                source: 'synopsis_preference_rejected',
            }).catch((err) => logger.warn({ err, armId: rejArm }, 'rejected bandit reward failed'));

            if (db?.logEvent) {
                await db.logEvent('synopsis_preference', req.sessionId, {
                    articleUid: uid,
                    topic,
                    preferredArm: prefArm,
                    rejectedArm: rejArm,
                    reason,
                }).catch(() => null);
            }

            return res.json({
                ok: true,
                preferredReward,
                rejectedReward,
                preferredDecisionUpdated,
                rejectedDecisionUpdated,
            });
        } catch (error) {
            req.log.error({ err: error }, 'Synopsis preference recording error');
            return res.status(500).json({ error: 'Failed to record synopsis preference' });
        }
    });

    app.post('/api/teaching-objects/paper', limitBodySize(512 * 1024), requireJson, requireAiAuth, requirePaidFeature('aiSynthesis'), rateLimit(20, 60), validateBody(schemas.synopsis), async (req, res) => {
        const { article: requestedArticle, provider = 'auto', topic = '', refresh = false, evidenceSnapshotId = null } = req.body;
        try {
            const evidence = await resolveGenerationEvidence(db, {
                snapshotId: evidenceSnapshotId,
                userId: req.user?.id || null,
                sessionId: req.sessionId || null,
                articles: [requestedArticle],
                reason: 'synopsis',
            });
            if (evidence.lineage.status === 'invalid') {
                return res.status(409).json({ error: 'Search evidence is unavailable; run the search again.', code: 'EVIDENCE_SNAPSHOT_INVALID' });
            }
            const article = evidence.articles[0] || requestedArticle;
            const evidenceLineage = publicLineage(evidence.lineage);
            const lineage = evidence.lineage;
            // Read through to the stored teaching object first. Generation was
            // unconditional, so every view of a paper re-billed an LLM call even
            // though thousands of synopses were already persisted and never read.
            if (!refresh) {
                const articleUid = stableArticleUid(article);
                // Same age ceiling the core generator applies, so a synopsis
                // does not become reusable forever just because it is fetched
                // through this route rather than generated.
                const reusable = articleUid
                    ? await findReusableStoredSynopsis(db, articleUid).catch(() => null)
                    : null;
                if (reusable) {
                    return res.json({
                        synopsis: reusable.synopsis,
                        articleId: articleUid,
                        teachingObject: reusable.existing,
                        cached: true,
                        reusedFromStore: true,
                        // The reused synopsis keeps the lineage it was generated with (in its own
                        // teaching object); this is the lineage of the current request.
                        evidenceLineage,
                    });
                }
            }

            const synopsisResult = await getOrEnqueuePaperSynopsis({
                db,
                article,
                provider,
                serverConfig,
                fetchImpl,
                cache,
                logger: req.log,
                topic,
                userId: req.user?.id || null,
                forceSync: true,
                sessionId: req.sessionId,
                log: req.log,
                lineage,
            });
            if (synopsisResult.status === 'failed') {
                const status = /No AI service|No AI provider/.test(synopsisResult.errorMessage || '') ? 503 : 500;
                return res.status(status).json({ error: synopsisResult.errorMessage || 'Synopsis generation failed' });
            }
            const teachingObject = await persistPaperTeachingObject({ db, article, synopsisResult, topic, lineage });
            res.json({ synopsis: synopsisResult.synopsis, articleId: synopsisResult.articleId, teachingObject, evidenceLineage });
        } catch (error) {
            req.log.error({ err: error }, 'Teaching object generation error');
            const status = /No AI service|No AI provider/.test(error.message) ? 503 : 500;
            res.status(status).json({ error: error.message });
        }
    });

    app.get('/api/teaching-objects/paper/:articleUid', requireAuthJwt, rateLimit(60, 60), async (req, res) => {
        try {
            const teachingObject = await db.getTeachingObjectForArticle(req.params.articleUid);
            if (!teachingObject) return res.status(404).json({ error: 'Teaching object not found' });
            res.json({ teachingObject });
        } catch (error) {
            req.log.error({ err: error }, 'Teaching object fetch error');
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });
}

module.exports = { registerSynthesisRoutes };
