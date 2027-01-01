'use strict';

const logger = require('../../config/logger');
const crypto = require('crypto');
const { createAiService, getSharedAiService, PINNED_MODELS, TEMPERATURE, AI_DISCLAIMER } = require('../aiService');
const { buildSynopsisPrompt } = require('../../prompts');
const { persistPaperTeachingObject, paperTeachingObjectKey, DEFAULT_SYNOPSIS_STYLE_ARM } = require('../teachingObjectService');
const { getProviderCandidates } = require('../../utils/aiProvider');
const { enrichWithCachedFullText, enqueuePdfPreindex } = require('../pdfPreindexService');
const { validateAiOutput } = require('../aiOutputValidation');
const { buildClaimGrounding, runSynopsisCritic, failClosedGroundingFindings } = require('../synopsisGroundingService');
const {
    buildClaimSupport,
    applyServingPolicy,
    applyJudgeVerdicts,
    loadJudgeCalibration,
    judgeEnabled,
    judgeClaimSupport,
} = require('../synopsisClaimSupport');
const { recordSynopsisGeneration } = require('../observabilityMetrics');
const { annotateActiveSpan, withSpan } = require('../../utils/tracing');
const { getPromptVersion } = require('../../prompts/promptVersions');
const {
    detectIssuingBody,
    partitionGuidelinesForDocument,
    toRecommendation,
} = require('../../utils/guidelineAttribution');
const { createBudgetForAction, runWithLlmBudget } = require('../llmRequestBudget');
const { alignTopicClaimsWithGuidelines } = require('../claimGuidelineEngine');
const {
    getUserExplanationPreferences,
    hasCustomExplanationPreferences,
} = require('../agentSelfImprovementService');
const { processPaperSynopsisTrust } = require('../paperSynopsisTrust');
const { selectSynopsisStyleArm, recordBanditReward, POLICY_SYNOPSIS_STYLE } = require('../personalizationBanditService');
const { buildSourceVersion, upsertSourceVersion } = require('../search/searchEvidenceSnapshot');
const { SYNOPSIS_STYLE_ARMS } = require('../bandit/constants');
const { scopeKeyForUser } = require('../bandit/sampling');
const { isProvable } = require('../content/legacyContentPolicy');
const { publicLineage } = require('../search/generationEvidenceContext');
const { extractEvidenceQuotes } = require('./synopsisEvidenceQuotes');

/**
 * SYNOPSIS_QUOTE_FIRST=on writes synopses from verified quotes (one extra, short model call).
 *
 * Off by default because it measured no better: on 30 cached articles (scripts/eval-synopsis-
 * grounding.js, seed 42, gemini-2.5-flash) the ordinary prompt and quote-first were both served 60%
 * of the time once the critic's false rejections were fixed, and quote-first added ~2.8s. The
 * rejections were mostly the critic's, not the model's. Kept switchable to re-test with other models.
 */
function synopsisQuoteFirstEnabled(env = process.env) {
    return String(env.SYNOPSIS_QUOTE_FIRST || 'off').toLowerCase() === 'on';
}

async function hasReplayableLineage(db, object) {
    if (!isProvable(object) || typeof db?.get !== 'function') return false;
    const id = object.evidenceSnapshotId ?? object.evidence_snapshot_id;
    const row = await db.get(
        'SELECT contract_version FROM search_evidence_snapshots WHERE id = ?', [id]
    ).catch(() => null);
    return Number(row?.contract_version || 0) >= 2;
}

function getPaperSynopsisArticleId(article = {}) {
    return article.uid || article.pmid || article.doi
        || crypto.createHash('md5').update(article.title || '').digest('hex').slice(0, 12);
}

function normalizeTrainingStage(stage) {
    const validStages = new Set(['preclinical', 'early_clinical', 'finals', 'foundation_doctor']);
    return validStages.has(stage) ? stage : null;
}

function explanationPreferencesCacheSuffix(preferences) {
    if (!hasCustomExplanationPreferences(preferences)) return '';
    return `:ep:${crypto.createHash('md5').update(JSON.stringify(preferences)).digest('hex').slice(0, 8)}`;
}

function cacheSafePart(value) {
    return String(value || '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
}

function synopsisStyleArmCacheSuffix(armId) {
    const safeArmId = cacheSafePart(armId);
    return safeArmId ? `:sa:${safeArmId}` : '';
}

function synopsisStyleCacheSuffix(synopsisStyleArm) {
    const scopeKey = String(synopsisStyleArm?.scopeKey || '');
    const armId = String(synopsisStyleArm?.armId || '');
    const isDefault = !armId || armId === DEFAULT_SYNOPSIS_STYLE_ARM;
    if (isDefault && !scopeKey.startsWith('user:')) return '';
    return synopsisStyleArmCacheSuffix(synopsisStyleArm?.armId);
}

/**
 * How long a stored synopsis stays reusable. A published paper does not change,
 * so the ceiling exists to let improving models eventually resupersede an old
 * synopsis, not because the underlying evidence went stale.
 */
const SYNOPSIS_REUSE_MAX_AGE_DAYS = Number(process.env.SYNOPSIS_REUSE_MAX_AGE_DAYS) > 0
    ? Number(process.env.SYNOPSIS_REUSE_MAX_AGE_DAYS)
    : 90;

/**
 * Return a stored synopsis that is still young enough to serve, else null.
 *
 * Synopses are deliberately not personalised: the same paper yields the same
 * summary for every reader, so one stored copy serves everyone. Regenerating
 * per training stage / explanation preference / style arm multiplied identical
 * work across users and was the single largest source of avoidable LLM spend --
 * 3,754 synopses sat permanently in teaching_objects while the generator only
 * ever consulted a 7-day Redis cache holding 8 of them.
 *
 * @param {object} db
 * @param {string} articleId
 * @param {{ maxAgeDays?: number, now?: number, styleArm?: string|null, articleHasFullText?: boolean }} [opts]
 */
async function getStoredSynopsisForArm(db, articleId, styleArm = null) {
    if (db?.getTeachingObjectByKey) {
        return db.getTeachingObjectByKey(paperTeachingObjectKey(articleId, styleArm)).catch(() => null);
    }
    const arm = String(styleArm || '').trim();
    if ((arm && arm !== DEFAULT_SYNOPSIS_STYLE_ARM) || !db?.getTeachingObjectForArticle) return null;
    return db.getTeachingObjectForArticle(articleId).catch(() => null);
}

async function findReusableStoredSynopsis(db, articleId, { maxAgeDays = SYNOPSIS_REUSE_MAX_AGE_DAYS, now = Date.now(), styleArm = null, articleHasFullText = false } = {}) {
    if (!articleId) return null;
    // Every arm is fetched by its own key (the default arm's is `paper:<uid>`):
    // getTeachingObjectForArticle returns whichever arm was written most recently.
    const existing = await getStoredSynopsisForArm(db, articleId, styleArm);
    const synopsis = existing?.payload?.synopsis;
    // Search persistence writes `paper` rows with no synopsis (provider pubmed /
    // openalex); those must not count as a hit.
    if (!synopsis || typeof synopsis !== 'object' || Object.keys(synopsis).length === 0) return null;
    // Withdrawn content is never reused, whatever cache or arm-specific key reached here:
    // retraction processing owns this decision and it lives in the durable store.
    if (String(existing?.reviewState || '') === 'withdrawn') return null;
    if (!(await hasReplayableLineage(db, existing))) return null;

    // Reuse only what the current prompt would have produced. This store is read
    // before any generation work and keeps rows for SYNOPSIS_REUSE_MAX_AGE_DAYS,
    // so a prompt edit otherwise reaches only articles nobody has opened yet --
    // which is how the guideline reframing shipped and changed nothing. Rows
    // written before the version was recorded carry null and are regenerated
    // once; that is the point, since their provenance is unknown.
    if ((existing.payload?.promptVersion || null) !== getPromptVersion('synopsis')) return null;
    if (existing.payload?.invalidatedAt) return null;

    const storedUsedFullText = existing.payload?.sourceMode === 'full_text_used'
        || Boolean(existing.payload?.paper?.fullTextUsed);
    if (articleHasFullText && !storedUsedFullText) return null;

    const stamp = existing.payload?.generatedAt || existing.generatedAt || existing.updatedAt || null;
    const generatedMs = stamp ? Date.parse(stamp) : NaN;
    // An unparseable or missing timestamp is treated as too old to trust rather
    // than reused forever.
    if (!Number.isFinite(generatedMs)) return null;
    const ageDays = (now - generatedMs) / 86400000;
    if (ageDays > maxAgeDays) return null;

    return { existing, synopsis, ageDays };
}

function getPaperSynopsisCacheKey(article = {}, selectedModel = 'unknown', trainingStage = null, promptVersion = null, preferenceSuffix = '') {
    const articleId = getPaperSynopsisArticleId(article);
    const stage = normalizeTrainingStage(trainingStage) || 'default';
    const pv = promptVersion || getPromptVersion('synopsis');
    return `synopsis:${articleId}:${selectedModel}:${stage}:pv:${pv}${preferenceSuffix || ''}`;
}

async function invalidatePaperSynopsisCache({
    cache,
    article,
    selectedModel = null,
    trainingStage = null,
    synopsisStyleArmId = null,
    db = null,
    userId = null,
} = {}) {
    if (!cache || !article) return false;
    const models = selectedModel
        ? [...new Set([selectedModel, PINNED_MODELS.gemini, PINNED_MODELS.mistral, 'unknown'].filter(Boolean))]
        : [PINNED_MODELS.gemini, PINNED_MODELS.mistral, 'unknown'];
    const stages = trainingStage
        ? [trainingStage]
        : ['default', 'preclinical', 'early_clinical', 'finals', 'foundation_doctor'];
    const armSuffix = synopsisStyleArmCacheSuffix(synopsisStyleArmId);
    const styleSuffixes = armSuffix ? ['', armSuffix] : [''];
    const preferences = userId && db
        ? await getUserExplanationPreferences(db, userId).catch(() => null)
        : null;
    const preferenceSuffix = explanationPreferencesCacheSuffix(preferences);
    const suffixes = preferenceSuffix
        ? [...styleSuffixes, ...styleSuffixes.map((suffix) => `${preferenceSuffix}${suffix}`)]
        : styleSuffixes;
    const del = cache.delAsync || cache.del;
    if (typeof del !== 'function') return false;
    const articleId = getPaperSynopsisArticleId(article);
    const keys = [
        ...models.flatMap((model) => stages.flatMap((stage) => suffixes.map((suffix) => getPaperSynopsisCacheKey(article, model, stage, null, suffix)))),
        ...models.map((model) => `synopsis:${articleId}:${model}`),
    ];
    await Promise.all([...new Set(keys)].map((key) => (
        del.call(cache, key).catch?.(() => false)
    )));
    return true;
}

async function invalidateStoredPaperSynopsis(db, articleId, { styleArmId = null } = {}) {
    if (!db || !articleId) return false;
    const shown = await getStoredSynopsisForArm(db, articleId, styleArmId);
    const objects = shown?.objectKey ? [shown] : [];
    if (!objects.length || typeof db.upsertTeachingObject !== 'function') return false;
    const invalidatedAt = new Date().toISOString();
    await Promise.all(objects.map((object) => db.upsertTeachingObject({
        objectKey: object.objectKey,
        objectType: object.objectType || 'paper',
        articleUid: object.articleUid || articleId,
        topic: object.topic || null,
        title: object.title || null,
        provider: object.provider || null,
        model: object.model || null,
        confidence: object.confidence,
        reviewState: 'needs_revision',
        generatedAt: object.generatedAt || invalidatedAt,
        payload: {
            ...(object.payload && typeof object.payload === 'object' ? object.payload : {}),
            synopsis: null,
            invalidatedAt,
            invalidationReason: 'user_not_helpful',
            reviewState: 'needs_revision',
        },
    })));
    return true;
}

async function runPaperSynopsisGeneration({
    article,
    provider = 'auto',
    serverConfig,
    fetchImpl,
    cache,
    db,
    sessionId = null,
    log = null,
    jobKey = null,
    topic = '',
    trainingStage = null,
    userId = null,
    refresh = false,
    lineage = null,
    synopsisStyleArmId = null,
}) {
    const articleId = getPaperSynopsisArticleId(article);
    return withSpan('synopsis.paper.generate', {
        'article.id': articleId,
        'article.title': article?.title,
        'synopsis.topic': topic,
        'synopsis.training_stage': trainingStage,
        'synopsis.provider_requested': provider,
    }, () => runWithLlmBudget(createBudgetForAction('synopsis'), () => runPaperSynopsisGenerationInner({
        article,
        provider,
        serverConfig,
        fetchImpl,
        cache,
        db,
        sessionId,
        log,
        jobKey,
        refresh,
        topic,
        trainingStage,
        articleId,
        userId,
        lineage,
        synopsisStyleArmId,
    })));
}

async function runPaperSynopsisGenerationInner({
    article,
    provider,
    serverConfig,
    fetchImpl,
    cache,
    db,
    sessionId,
    log,
    jobKey,
    topic,
    trainingStage,
    articleId,
    userId = null,
    refresh = false,
    lineage = null,
    synopsisStyleArmId = null,
}) {
    if (!article || typeof article !== 'object' || !article.title) {
        throw new Error('article with title is required');
    }

    const providerCandidates = getProviderCandidates({ provider }, serverConfig);
    if (!providerCandidates.length) {
        throw new Error('No AI service configured. Add ANTHROPIC_API_KEY or MISTRAL_API_KEY.');
    }
    const ai = getSharedAiService({ serverConfig, fetchImpl });

    const effectiveTrainingStage = normalizeTrainingStage(trainingStage);
    let explanationPreferences = null;
    if (userId && db) {
        explanationPreferences = await getUserExplanationPreferences(db, userId).catch((err) => {
            logger.debug({ err, userId }, 'Failed to load explanation preferences for synopsis');
            return null;
        });
    }
    const synopsisStyleArm = SYNOPSIS_STYLE_ARMS[synopsisStyleArmId]
        ? {
            armId: synopsisStyleArmId,
            style: SYNOPSIS_STYLE_ARMS[synopsisStyleArmId],
            scopeKey: userId ? scopeKeyForUser(userId) : 'global',
            // Chosen by the reader, not sampled, so there is no selection probability.
            propensity: null,
        }
        : await selectSynopsisStyleArm(db, userId).catch(() => null);
    const preferenceSuffix = `${explanationPreferencesCacheSuffix(explanationPreferences)}${synopsisStyleCacheSuffix(synopsisStyleArm)}`;
    const selectedModelForCache = providerCandidates[0]?.model || 'unknown';
    const candidateCacheKeys = [...new Set(providerCandidates
        .map((candidate) => getPaperSynopsisCacheKey(
            article,
            candidate.model || 'unknown',
            effectiveTrainingStage,
            null,
            preferenceSuffix
        ))
        .concat(getPaperSynopsisCacheKey(article, selectedModelForCache, effectiveTrainingStage, null, preferenceSuffix)))];

    const [enriched] = await withSpan('synopsis.full_text_enrichment', { 'article.id': articleId }, () => (
        enrichWithCachedFullText([article], cache, db).catch(() => [article])
    ));
    // Persist the exact post-enrichment source version generation runs against, so claim
    // support passage ids (built from `enriched` below) resolve to a stored row and a
    // synopsis can be replayed against the text its assertions actually rested on - not
    // against an abstract-only version captured before enrichment ran.
    if (db && typeof db.run === 'function') {
        try {
            await upsertSourceVersion(db, buildSourceVersion(enriched), new Date().toISOString());
        } catch (err) {
            logger.warn({ err, articleId }, 'persisting post-enrichment source version failed');
        }
    }
    const hasFullTextNow = Boolean(
        enriched._fullTextIndexed
        || article._fullTextIndexed
        || Number(enriched._fullTextWordCount || article._fullTextWordCount || 0) >= 200
    );

    // Withdrawal is decided in the durable store; caches (Redis and style-arm variants) must
    // never override it. A withdrawn synopsis whose Redis key is still warm would otherwise
    // be served for up to 7 days after retraction processing withdrew it.
    // The normal teaching-object reader intentionally hides withdrawn rows.
    // Check the durable review state directly before consulting Redis.
    const withdrawnRow = db?.get
        ? await db.get(
            `SELECT 1 AS withdrawn FROM teaching_objects
             WHERE article_uid = ? AND object_type = 'paper' AND review_state = 'withdrawn'
             LIMIT 1`, [articleId]
        )
        : null;
    const withdrawn = Boolean(withdrawnRow);

    if (cache?.getAsync && !withdrawn) {
        for (const candidateCacheKey of candidateCacheKeys) {
            const memCached = await withSpan('synopsis.cache_get', { 'cache.key': candidateCacheKey }, () => cache.getAsync(candidateCacheKey));
            if (!memCached) continue;
            const cachedAbstractOnly = !(Number(memCached.audit?.fullTextCoverageRatio) > 0);
            if (hasFullTextNow && cachedAbstractOnly) continue;
            if (!(await hasReplayableLineage(db, {
                evidenceSnapshotId: memCached.evidenceLineage?.snapshotId,
                lineageStatus: memCached.evidenceLineage?.status,
            }))) continue;
            return { ...memCached, cached: true, jobKey: jobKey || memCached.jobKey };
        }
    }
    if (withdrawn && cache) {
        // A warm cache entry for withdrawn content keeps being a serving risk; drop it.
        await invalidatePaperSynopsisCache({
            cache, article,
            selectedModel: selectedModelForCache,
            trainingStage: effectiveTrainingStage,
            synopsisStyleArmId: synopsisStyleArm?.armId || null,
        }).catch(() => false);
    }
    if (withdrawn) throw new Error('Synopsis unavailable: source teaching object was withdrawn');

    // Redis is a 7-day cache; teaching_objects is the durable store. Only Redis
    // was ever consulted, so once a key aged out the synopsis was regenerated
    // even though a permanent copy already existed -- and because the Redis key
    // varies by training stage, explanation preferences and style arm, each
    // reader paid for their own copy of an identical summary. Read the durable
    // store here, before any generation work, and warm Redis from it.
    if (!refresh) {
        const reusable = await withSpan('synopsis.store_read_through', { 'article.id': articleId }, () => (
            findReusableStoredSynopsis(db, articleId, {
                styleArm: synopsisStyleArm?.armId || null,
                articleHasFullText: hasFullTextNow,
            })
        ));
        if (reusable) {
            const result = {
                synopsis: reusable.synopsis,
                articleId,
                teachingObject: reusable.existing,
                provider: reusable.existing.provider || null,
                model: reusable.existing.model || null,
                timestamp: reusable.existing.payload?.generatedAt || reusable.existing.generatedAt || null,
                disclaimer: AI_DISCLAIMER,
                jobKey,
                cached: true,
                reusedFromStore: true,
                evidenceLineage: publicLineage({
                    snapshotId: reusable.existing.evidenceSnapshotId,
                    status: reusable.existing.lineageStatus,
                }),
                banditMeta: synopsisStyleArm ? {
                    policyType: POLICY_SYNOPSIS_STYLE,
                    armId: synopsisStyleArm.armId,
                    scopeKey: synopsisStyleArm.scopeKey,
                } : null,
            };
            if (cache?.setAsync) {
                await cache.setAsync(candidateCacheKeys[0], result, 7 * 86400).catch(() => {});
            }
            // Record the pull even though nothing was generated. The style
            // experiment needs 20 global pulls before it starts exploring, and
            // reuse serves the overwhelming majority of views -- counting only
            // generations would starve the bandit and it would never leave the
            // default arm.
            if ((userId || sessionId) && db?.insertPersonalizationDecision && synopsisStyleArm?.armId) {
                await db.insertPersonalizationDecision({
                    userId: userId || null,
                    policyType: POLICY_SYNOPSIS_STYLE,
                    armId: synopsisStyleArm.armId,
                    topic,
                    normalizedTopic: typeof db.normalizeTopic === 'function' ? db.normalizeTopic(topic) : String(topic || '').toLowerCase(),
                    articleUid: articleId,
                    propensity: synopsisStyleArm.propensity ?? null,
                    scopeKey: synopsisStyleArm.scopeKey || 'global',
                    context: {
                        sessionId: sessionId ? String(sessionId) : null,
                    },
                }).catch((err) => {
                    logger.debug({ err, articleId }, 'insertPersonalizationDecision (reuse) failed');
                });
            }
            logger.debug({ articleId, ageDays: Math.round(reusable.ageDays), armId: synopsisStyleArm?.armId || null }, 'synopsis reused from durable store');
            return result;
        }
    }

    // Enrich ran before reuse so an abstract-only store hit cannot outlive a
    // later PDF index.
    // A practice guideline indexed in PubMed usually has no abstract at all --
    // measured on production, the EASL ascites guideline and the AGA
    // hepatorenal guideline both come back with zero abstract characters, no
    // pmcid and no full-text URL. There is then nothing to summarise but the
    // title, which is why appraising one returned a restatement of its scope.
    //
    // We do hold real extracted recommendations for these topics. They are NOT
    // merged into the synopsis fields, because those assert what *this*
    // document says and the recommendations we hold are frequently from another
    // body (hepatorenal returns AGA Institute rows; the document a reader opens
    // may be EASL). They are returned alongside instead, each keeping its own
    // attribution, so the reader gets the guidance without being told the wrong
    // organisation issued it.
    const isGuidelineDocument = (article.pubtype || []).some((t) =>
        /practice guideline|^guideline$|consensus (statement|development)/i.test(String(t || '')));
    let guidelines = [];
    let topicKnowledge = null;
    if (topic && db) {
        try {
            if (typeof db.getGuidelinesByTopic === 'function') {
                guidelines = await withSpan('synopsis.guideline_context', { 'synopsis.topic': topic }, () => db.getGuidelinesByTopic(topic, { limit: isGuidelineDocument ? 12 : 4 }));
            }
        } catch (err) {
            logger.debug({ err, topic }, 'Failed to load guidelines for paper synopsis');
        }
        try {
            if (typeof db.getTopicKnowledge === 'function') {
                topicKnowledge = await withSpan('synopsis.topic_knowledge_context', { 'synopsis.topic': topic }, () => db.getTopicKnowledge(topic));
            }
        } catch (err) {
            logger.debug({ err, topic }, 'Failed to load topic knowledge for paper synopsis');
        }
    }
    let synopsisFeedbackStats = null;
    if (db?.getSynopsisFeedbackStats) {
        synopsisFeedbackStats = await db.getSynopsisFeedbackStats(articleId).catch((err) => {
            logger.debug({ err, articleId }, 'Failed to load synopsis feedback stats');
            return null;
        });
    }
    // "No usable text" means the model was handed a title and little else.
    const abstractChars = String(enriched.abstract || '').trim().length;
    const hasFullText = Boolean(enriched._fullTextIndexed);
    const documentTextAvailable = hasFullText || abstractChars >= 200;
    const guidelineTextMissing = isGuidelineDocument && !documentTextAvailable;

    // Recommendations extracted from *this* guideline are its own content and
    // can answer "what does this document say" when its text cannot be
    // retrieved. Everything else is another organisation's guidance and must
    // stay labelled as such -- see guidelineAttribution for why the match is
    // deliberately conservative.
    const documentBody = isGuidelineDocument
        ? detectIssuingBody(article.title, article.journal, article.source)
        : null;
    const { own: ownGuidelineRows, related: relatedGuidelineRows } = partitionGuidelinesForDocument({
        documentBody,
        guidelines,
    });
    const issuingBodyRecommendations = guidelineTextMissing
        ? ownGuidelineRows.slice(0, 12).map(toRecommendation)
        : [];

    // Quote-first: extract verbatim evidence, verify it in code, and write from it, so a number the
    // critic would reject is not produced in the first place. Only with real document text, and only
    // when enough quotes verify; otherwise the ordinary prompt runs. See synopsisEvidenceQuotes.js.
    let evidenceQuotes = { quotes: [], dropped: 0, used: false, reason: 'disabled' };
    if (synopsisQuoteFirstEnabled() && documentTextAvailable && providerCandidates[0]) {
        evidenceQuotes = await withSpan('synopsis.evidence_quotes', { 'article.id': articleId }, () => extractEvidenceQuotes({
            article: enriched,
            ai,
            provider: providerCandidates[0].provider,
            model: providerCandidates[0].model,
            topic,
        }));
    }

    const prompt = buildSynopsisPrompt(enriched, {
        topic,
        evidenceQuotes: evidenceQuotes.used ? evidenceQuotes.quotes : null,
        guidelines,
        guidelineTextMissing,
        documentBody,
        issuingBodyRecommendations,
        topicKnowledge,
        trainingStage: effectiveTrainingStage,
        synopsisFeedbackStats,
        explanationPreferences,
        synopsisStyle: synopsisStyleArm?.style ?? null,
    });
    let rawSynopsis = null;
    let selectedProvider = null;
    let selectedModel = null;
    let lastProviderError = null;
    for (const candidate of providerCandidates) {
        try {
            rawSynopsis = await withSpan('synopsis.llm_call', {
                'llm.provider': candidate.provider,
                'llm.model': candidate.model,
                'article.id': articleId,
            }, () => ai.callStructured(
                prompt,
                candidate.provider,
                candidate.model,
                { temperature: TEMPERATURE.synopsis, maxOutputTokens: 2200, usage: { operation: 'synopsis', topic } }
            ));
            if (rawSynopsis === null) break;
            selectedProvider = candidate.provider;
            selectedModel = candidate.model;
            break;
        } catch (err) {
            lastProviderError = err;
            logger.warn({ err, provider: candidate.provider, model: candidate.model, articleId }, 'Synopsis provider failed; trying fallback if available');
        }
    }
    if (!selectedProvider || !rawSynopsis) {
        recordSynopsisGeneration({ ok: false, provider, model: selectedModelForCache });
        throw lastProviderError || new Error('No AI provider returned a synopsis response');
    }

    let synopsis = rawSynopsis;
    const validated = validateAiOutput('paper_synopsis', synopsis, { allowDegrade: false });
    if (!validated.ok) {
        recordSynopsisGeneration({ ok: false, provider: selectedProvider, model: selectedModel });
        throw new Error(`AI synopsis validation failed: ${validated.errors.join('; ')}`);
    }
    synopsis = validated.data;

    // Prefer explicit full-text index flags; fall back to PDF word-count coverage
    // so partial extracts still lift abstract-only confidence caps.
    const indexed = Boolean(enriched._fullTextIndexed || article._pdfIndexed || article.pdfIndexed);
    const wordCount = Number(enriched._fullTextWordCount || article._fullTextWordCount || article.fullTextWordCount || 0);
    let fullTextCoverageRatio = 0;
    if (indexed) fullTextCoverageRatio = 1;
    else if (wordCount >= 500) fullTextCoverageRatio = 1;
    else if (wordCount >= 200) fullTextCoverageRatio = 0.5;
    let priorReviewState = null;
    if (db?.getTeachingObjectForArticle) {
        const existingObject = await db.getTeachingObjectForArticle(articleId).catch((err) => {
            logger.debug({ err, articleId }, 'Failed to load prior synopsis review state');
            return null;
        });
        priorReviewState = existingObject?.reviewState || null;
    }
    const trustProcessed = processPaperSynopsisTrust(synopsis, {
        fullTextCoverageRatio,
        priorReviewState,
        article: enriched,
    });
    synopsis = trustProcessed.synopsis;

    // Grounding critic. This checks each major claim against the source text and flags
    // numbers that do not appear in it. An ungrounded number in a synopsis reads as a
    // reported trial result, so it is failed closed rather than surfaced with a warning:
    // returning nothing is recoverable, returning a fabricated statistic is not.
    const claimGrounding = buildClaimGrounding(synopsis, enriched);
    const critic = runSynopsisCritic(synopsis, {
        claimGrounding,
        abstractOnly: fullTextCoverageRatio === 0,
    });
    const failClosed = failClosedGroundingFindings(critic);
    if (failClosed.length) {
        recordSynopsisGeneration({ ok: false, provider: selectedProvider, model: selectedModel });
        logger.warn(
            { articleId, provider: selectedProvider, model: selectedModel, findings: failClosed },
            'Synopsis rejected: claims not grounded in source text'
        );
        throw new Error(
            `AI synopsis grounding failed: ${failClosed.map((f) => f.message).join('; ')}`
        );
    }

    // Claim-level support: each material assertion is traced to a passage of an immutable source version
    // and checked for reversed meaning, negation, population, dropped uncertainty and out-of-context
    // numbers. A deterministic pass is 'unjudged' (consistent, not verified); only a calibrated judge can
    // say 'supported'. Failure here is reported on the result, never silently turned into a pass.
    let claimSupport;
    try {
        claimSupport = buildClaimSupport(synopsis, enriched, { calibration: loadJudgeCalibration() });
        if (judgeEnabled()) {
            const verdicts = await judgeClaimSupport(claimSupport.claims, { serverConfig, fetchImpl });
            claimSupport = {
                ...claimSupport,
                claims: applyJudgeVerdicts(claimSupport.claims, verdicts, loadJudgeCalibration()),
            };
        }
        const served = applyServingPolicy(synopsis, claimSupport.claims);
        synopsis = served.synopsis;
        claimSupport = { ...claimSupport, servingPolicy: served.servingPolicy };
    } catch (err) {
        logger.warn({ err, articleId }, 'synopsis claim support check failed');
        claimSupport = { checked: false, error: String(err?.message || err).slice(0, 200), claims: [] };
    }

    const result = {
        synopsis,
        claimGrounding,
        claimSupport,
        critic,
        // Which quotes the synopsis was written from, if any - the audit trail for "every number
        // came from a verified quote". Absent quotes means the ordinary prompt ran.
        evidenceQuotes: evidenceQuotes.used
            ? { used: true, quotes: evidenceQuotes.quotes, dropped: evidenceQuotes.dropped }
            : { used: false, reason: evidenceQuotes.reason },
        articleId,
        // Attributed separately from `synopsis` on purpose -- see the comment
        // where guidelineTextMissing is derived. The UI must render these as
        // other bodies' guidance on the topic, never as this document's content.
        documentTextAvailable,
        // Recommendations attributed to the body that issued this document,
        // used when the document's own text could not be retrieved. Body-level,
        // not document-level: the corpus rarely identifies which document a
        // recommendation came from, so these may be other editions by the same
        // organisation and are labelled that way everywhere they surface.
        issuingBodyRecommendations,
        relatedRecommendations: guidelineTextMissing
            ? relatedGuidelineRows.slice(0, 8).map(toRecommendation)
            : [],
        provider: selectedProvider,
        model: selectedModel,
        timestamp: new Date().toISOString(),
        disclaimer: AI_DISCLAIMER,
        jobKey,
        evidenceLineage: publicLineage(lineage),
        banditMeta: synopsisStyleArm ? {
            policyType: POLICY_SYNOPSIS_STYLE,
            armId: synopsisStyleArm.armId,
            scopeKey: synopsisStyleArm.scopeKey,
        } : null,
        audit: {
            provider: selectedProvider,
            model: selectedModel,
            promptHash: crypto.createHash('md5').update(prompt).digest('hex'),
            promptVersion: getPromptVersion('synopsis'),
            trainingStage: effectiveTrainingStage,
            synopsisFeedbackStats,
            sourceCount: 1,
            retractionChecked: Boolean(article._retraction),
            retractionFlagged: Boolean(article._retraction?.isRetracted),
            generatedAt: new Date().toISOString(),
            ...trustProcessed.audit,
        },
    };

    if (cache?.setAsync) {
        const cacheKey = getPaperSynopsisCacheKey(article, selectedModel || selectedModelForCache, effectiveTrainingStage, null, preferenceSuffix);
        await withSpan('synopsis.cache_set', { 'cache.key': cacheKey }, () => cache.setAsync(cacheKey, result, 7 * 86400));
    }
    if ((userId || sessionId) && db?.insertPersonalizationDecision && synopsisStyleArm?.armId) {
        await db.insertPersonalizationDecision({
            userId: userId || null,
            policyType: POLICY_SYNOPSIS_STYLE,
            armId: synopsisStyleArm.armId,
            topic,
            normalizedTopic: typeof db.normalizeTopic === 'function' ? db.normalizeTopic(topic) : String(topic || '').toLowerCase(),
            articleUid: articleId,
            context: {
                articleId,
                sessionId: sessionId ? String(sessionId) : null,
                model: selectedModel,
                provider: selectedProvider,
                trainingStage: effectiveTrainingStage,
                promptVersion: getPromptVersion('synopsis'),
                scopeKey: synopsisStyleArm.scopeKey,
                propensity: synopsisStyleArm.propensity != null ? Number(synopsisStyleArm.propensity) : null,
                propensityByArm: synopsisStyleArm.propensityByArm || null,
            },
        }).catch((err) => logger.debug({ err, articleId, userId }, 'synopsis personalization decision log failed'));
    }
    if (sessionId && db?.logEvent) {
        await db.logEvent('synopsis', sessionId, { articleId, userId: userId || undefined }).catch((err) => { logger.warn({ err }, 'logEvent failed'); return null; });
    }
    await withSpan('synopsis.persist_teaching_object', { 'article.id': articleId, 'synopsis.topic': topic }, () => (
        persistPaperTeachingObject({ db, article, synopsisResult: result, topic, styleArm: synopsisStyleArm?.armId || null, lineage }).catch((err) => {
            log?.warn?.({ err, articleId }, 'Paper teaching object persistence skipped');
        })
    ));

    if (cache && fetchImpl) {
        enqueuePdfPreindex(article, { cache, db, serverConfig, fetch: fetchImpl });
    }
    if (topic && db) {
        void withSpan('synopsis.guideline_alignment', { 'synopsis.topic': topic }, () => (
            alignTopicClaimsWithGuidelines(db, topic, { limit: 12, apply: true })
        )).catch((err) => {
            logger.warn({ err, topic }, 'post-synopsis guideline align skipped');
        });
    }

    annotateActiveSpan({
        'llm.provider': selectedProvider,
        'llm.model': selectedModel,
        'synopsis.trust_rating': synopsis.trustRating,
    });
    recordSynopsisGeneration({ ok: true, provider: selectedProvider, model: selectedModel });
    return result;
}

module.exports = {
    runPaperSynopsisGeneration,
    findReusableStoredSynopsis,
    SYNOPSIS_REUSE_MAX_AGE_DAYS,
    getPaperSynopsisArticleId,
    getPaperSynopsisCacheKey,
    synopsisStyleCacheSuffix,
    invalidatePaperSynopsisCache,
    invalidateStoredPaperSynopsis,
};
