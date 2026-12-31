const crypto = require('crypto');
const logger = require('../../config/logger');
const { aiGenerationQueue } = require('../jobQueue');
const { createAiService, getSharedAiService, PINNED_MODELS } = require('../aiService');
const { buildSynthesisPrompt } = require('../../prompts');
const {
    generateConsensusSynopsis,
    selectFreeEvidence,
    selectAbstractEvidence,
    enrichWithCachedFullText,
} = require('../consensusSynopsisService');

const { runFullSynthesisGeneration } = require('../synthesisGenerationCore');
const { runPaperSynopsisGeneration } = require('../paperSynopsisCore');
const { resolveProvider } = require('../../utils/aiProvider');
const { completeJobAndClaims } = require('../aiGenerationJobCompletion');
const { enqueueAiGenerationJobIfClaimed, shouldEnqueueAiGenerationJob } = require('../aiGenerationJobEnqueue');
const { buildFullSynthesisJobKey } = require('../synthesisPersonalization');
const { getPromptVersion } = require('../../prompts/promptVersions');
const { canonicalQueryForCache } = require('../../utils/topicKey');
const { selectTopEvidence } = require('../../utils/selectTopEvidence');

function stableHash(value) {
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * Durable job keys carry the version of the prompt that produced the result.
 *
 * Without this, editing a prompt template invalidates the in-memory cache but
 * not the ai_generation_jobs store, and getOrEnqueue* returns the stored
 * resultPayload before any prompt-version-aware code runs. The edit then looks
 * like it worked -- newly seen articles get the new prompt -- while every
 * already-generated one is frozen on the old one forever. That is how the
 * guideline synopsis reframing shipped without changing a single existing
 * synopsis.
 *
 * Appended in the clear as well as hashed so that "which prompt produced this
 * row?" is answerable with a LIKE against job_key.
 */
function withPromptVersion(promptKey, digest, prefix) {
    const pv = getPromptVersion(promptKey);
    return `${prefix}:${stableHash({ digest, pv }).slice(0, 40)}:pv:${pv}`;
}

function evidenceIds(articles, limit) {
    return (articles || [])
        .map((a) => a.uid || a.pmid || a.doi || a.title)
        .filter(Boolean)
        .sort()
        .slice(0, limit);
}

function consensusJobKey(topic, articles = []) {
    return withPromptVersion('consensus_synopsis', {
        topic: canonicalQueryForCache(topic),
        sourceIds: evidenceIds(articles, 8),
    }, 'consensus');
}

function liveClinicalAnswerJobKey(topic, articles = []) {
    return withPromptVersion('synthesis', {
        topic: canonicalQueryForCache(topic),
        sourceIds: evidenceIds(articles, 8),
    }, 'live-ca');
}

/**
 * GRADE certainty (HIGH/MODERATE/LOW/VERY_LOW) describes how much confidence we have
 * in an effect estimate. It says nothing about study design: MODERATE certainty is
 * routinely reached by large observational bodies of evidence, and RCT evidence is
 * routinely downgraded to LOW for imprecision or bias. Mapping certainty straight onto
 * a design label therefore let observational evidence be presented as RCT_SUPPORTED,
 * which is a false statement about the literature in a clinical tool.
 *
 * Design is now read off the evidence actually cited, and certainty is carried
 * separately. The rule never claims a stronger design than the sources support.
 *
 * @param {object} synthesis
 * @param {Array<object>} articles seed articles the synthesis was grounded in
 * @param {Array<object>} guidelines guideline documents retrieved for the topic
 * @returns {string} one of VALID_EVIDENCE_GRADES
 */
function deriveEvidenceGrade(synthesis, articles = [], guidelines = []) {
    // A retrieved source cannot support an answer unless the answer actually cites it.
    const answerText = [
        synthesis?.clinicalBottomLine,
        synthesis?.clinicalActionCard?.recommendation,
        synthesis?.overallAnswer,
        synthesis?.practiceImpact?.mondayMorningLine,
    ].filter((part) => typeof part === 'string').join(' ');
    const guidelineIndices = [...answerText.matchAll(/\[G(\d+)\]/gi)].map((match) => Number(match[1]));
    if (guidelineIndices.some((index) => index >= 1 && index <= (guidelines?.length || 0))) {
        return 'GUIDELINE_BACKED';
    }

    const certainty = String(synthesis?.evidenceGrade || '').toUpperCase();
    // Very low certainty is expert opinion regardless of what was cited.
    if (certainty === 'VERY_LOW') return 'EXPERT_OPINION';

    const { getEbmScore } = require('../unifiedEvidenceSearch');
    const { hasGuidelinePubtype } = require('../../utils/articles');
    const list = Array.isArray(articles) ? articles : [];

    // A guideline sitting in the article list also scores 7 in the EBM table, so check
    // it explicitly rather than letting it be reported as randomised evidence.
    const citedStudyIndices = [...answerText.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)]
        .flatMap((match) => match[1].split(',').map((index) => Number(index.trim())));
    if (citedStudyIndices.some((index) => index >= 1 && index <= list.length && hasGuidelinePubtype(list[index - 1]))) {
        return 'GUIDELINE_BACKED';
    }

    // Unknown study design has no positive EBM score and cannot promote the answer.
    const citedArticles = [...new Set(citedStudyIndices)]
        .filter((index) => index >= 1 && index <= list.length)
        .map((index) => list[index - 1]);
    const best = citedArticles.length ? Math.max(...citedArticles.map((a) => Number(getEbmScore(a)) || 0)) : 0;

    // EBM tiers: >=6 randomised or systematic-review evidence, >=2 observational designs.
    if (best >= 6) return certainty === 'LOW' ? 'LOW_CERTAINTY' : 'RCT_SUPPORTED';
    if (best >= 2) return 'OBSERVATIONAL_ONLY';
    return 'EXPERT_OPINION';
}

function synthesisToClinicalAnswer(synthesis, articles = [], guidelines = []) {
    if (!synthesis || typeof synthesis !== 'object') return null;
    const actionCard = synthesis.clinicalActionCard || {};
    return {
        bottomLine: synthesis.clinicalBottomLine || synthesis.overallAnswer || synthesis.consensus || '',
        whatChangesManagement: actionCard.recommendation || synthesis.clinicalImplications || '',
        whoItAppliesTo: actionCard.certainty || synthesis.whoItAppliesTo || '',
        whatIsUncertain: synthesis.limitations || synthesis.researchGaps || synthesis.whatIsUncertain || '',
        keyContraindications: actionCard.caveat || synthesis.keyContraindications || null,
        guidelinePosition: synthesis.guidelinePosition || null,
        evidenceGrade: deriveEvidenceGrade(synthesis, articles, guidelines),
        // GRADE certainty, kept distinct from the study-design grade above.
        evidenceCertainty: String(synthesis.evidenceGrade || '').toUpperCase() || null,
        citationIndices: [],
        recentPracticeChanging: synthesis.recentPracticeChanging || synthesis.practiceImpact?.classification || null,
    };
}

async function generateLiveClinicalAnswer({
    topic,
    articles = [],
    guidelines = [],
    serverConfig,
    fetchImpl,
    cache = null,
    db = null,
}) {
    const seedArticles = (articles || []).slice(0, 8);
    if (seedArticles.length === 0) return null;

    const { batchCheckRetractions } = require('../qualityService');
    const { validateMedicalOutputCitations } = require('../citationValidator');
    const { validateAiOutput } = require('../aiOutputValidation');

    const retractionResults = await batchCheckRetractions(seedArticles).catch((err) => {
        logger.warn({ err }, 'live CA batchCheckRetractions failed');
        return {};
    });
    const nonRetracted = seedArticles.filter((a) => {
        const key = a.uid || a.doi || a.pmid;
        const hit = key ? retractionResults[key] : null;
        return !(hit && hit.isRetracted);
    });
    const enriched = cache
        ? await enrichWithCachedFullText(nonRetracted.slice(0, 5), cache, db).catch(() => nonRetracted.slice(0, 5))
        : nonRetracted.slice(0, 5);
    const topArticles = enriched.length ? enriched : nonRetracted.slice(0, 5);
    if (topArticles.length === 0) {
        return {
            clinicalAnswer: null,
            synthesis: null,
            provider: null,
            model: null,
            blocked: true,
            reason: 'all_sources_retracted',
        };
    }

    const ai = getSharedAiService({ serverConfig, fetchImpl });
    const sharedTopic = canonicalQueryForCache(topic) || topic;
    const prompt = buildSynthesisPrompt(topArticles, sharedTopic, guidelines, {});
    const { provider, model } = resolveProvider({ provider: 'auto', model: PINNED_MODELS.geminiQuality }, serverConfig);
    if (!provider) {
        return { clinicalAnswer: null, synthesis: null, provider: null, model: null };
    }
    const synthesisRaw = await ai.callStructured(prompt, provider, model, {
        temperature: 0.2,
        // Its own budget rather than the shared long-prompt default of 2500, which this answer
        // routinely overran: production returned 9,000-11,000 characters and was cut off at
        // MAX_TOKENS every time, so the answer was truncated mid-JSON and thrown away.
        maxOutputTokens: 4096,
        allowBudgetSkip: true,
        usage: { operation: 'live_clinical_answer', topic },
    });
    if (!synthesisRaw) {
        return { clinicalAnswer: null, synthesis: null, provider, model, budgetSkipped: true };
    }

    const validated = validateAiOutput('full_synthesis', synthesisRaw, { allowDegrade: true });
    let synthesis = synthesisRaw;
    if (validated?.ok) {
        synthesis = validated.data;
    } else if (validated?.degraded) {
        synthesis = { ...synthesisRaw, ...validated.degraded };
        logger.warn({ errors: validated.errors, topic }, 'Live clinical answer degraded after validation');
    }
    const citationValidation = validateMedicalOutputCitations(synthesis, {
        sourceCount: topArticles.length,
        guidelineCount: Array.isArray(guidelines) ? guidelines.length : 0,
        requiredPaths: ['clinicalBottomLine', 'overallAnswer'],
    });
    const clinicalAnswer = synthesisToClinicalAnswer(synthesis, nonRetracted, guidelines);
    const fullTextIndexedCount = topArticles.filter((a) => a._fullTextIndexed || a.fullTextIndexed).length;
    const fullTextCoverageRatio = topArticles.length
        ? fullTextIndexedCount / topArticles.length
        : 0;
    const warnings = [];
    if (fullTextCoverageRatio < 0.3) {
        warnings.push({
            severity: 'HIGH',
            code: 'LOW_FULLTEXT_COVERAGE',
            message: `Only ${Math.round(fullTextCoverageRatio * 100)}% of live-answer sources had full text.`,
        });
    }
    if (citationValidation && citationValidation.ok === false) {
        warnings.push({
            severity: 'MEDIUM',
            code: 'CITATION_VALIDATION_FAILED',
            message: 'Live clinical answer citations need review.',
            issueCount: citationValidation.issueCount || 0,
        });
        if (clinicalAnswer) {
            clinicalAnswer.unverified = true;
            clinicalAnswer.citationWarning = true;
        }
    }

    const abstractOnly = !(Number(fullTextCoverageRatio) > 0);
    const guidelineSupported = clinicalAnswer?.evidenceGrade === 'GUIDELINE_BACKED';
    if (clinicalAnswer) {
        clinicalAnswer.abstractOnly = abstractOnly;
        clinicalAnswer.fullTextCoverageRatio = fullTextCoverageRatio;
        clinicalAnswer.guidelineSupported = guidelineSupported;
        if (abstractOnly && !guidelineSupported) {
            clinicalAnswer.groundingWarning = 'ABSTRACT_ONLY_NO_GUIDELINE';
            warnings.push({
                severity: 'HIGH',
                code: 'ABSTRACT_ONLY_NO_GUIDELINE',
                message: 'Clinical answer is abstract-only with no guideline support. Treat practice claims cautiously.',
            });
        }
    }

    const retractedExcluded = seedArticles.length - nonRetracted.length;
    if (retractedExcluded > 0) {
        warnings.push({
            severity: 'HIGH',
            code: 'RETRACTIONS_EXCLUDED',
            message: 'Retracted sources were excluded from the live clinical answer.',
        });
    }

    return {
        clinicalAnswer,
        synthesis,
        provider,
        model,
        audit: {
            promptHash: crypto.createHash('md5').update(prompt).digest('hex'),
            sourceCount: topArticles.length,
            citationValidation,
            fullTextCoverageRatio,
            retractedExcluded,
            warnings: warnings.length ? warnings : null,
            schemaDegraded: Boolean(!validated?.ok && validated?.degraded),
        },
        warnings: warnings.length ? warnings : null,
    };
}

function slimArticlesForConsensusJob(articles = []) {
    return articles.slice(0, 10).map((a) => ({
        uid: a.uid,
        title: a.title,
        abstract: a.abstract,
        doi: a.doi,
        pmid: a.pmid,
        pmcid: a.pmcid,
        pubdate: a.pubdate,
        year: a.year,
        source: a.source || a.journal,
        journal: a.journal,
        isFree: a.isFree,
        openAccess: a.openAccess,
        fullTextUrl: a.fullTextUrl,
        openAccessUrl: a.openAccessUrl,
        _impact: a._impact,
    }));
}

function consensusPlaceholder({ topic, articles = [], jobKey, status = 'queued', errorMessage = null }) {
    const freeArticles = selectFreeEvidence(articles, 8);
    const abstractArticles = selectAbstractEvidence(articles, 8);
    return {
        status,
        jobKey,
        topic,
        evidenceScope: 'free_open_access_and_abstracts',
        generatedAt: new Date().toISOString(),
        freePaperCount: freeArticles.length,
        abstractPaperCount: abstractArticles.length,
        includedArticles: [...freeArticles, ...abstractArticles].map((a, i) => ({
            sourceIndex: i + 1,
            uid: a.uid,
            title: a.title,
            pmid: a.pmid || null,
            pmcid: a.pmcid || null,
            doi: a.doi || null,
            journal: a.source || a.journal || null,
            pubdate: a.pubdate || String(a.year || '') || null,
            freeFullTextUrl: a.pmcid ? `https://www.ncbi.nlm.nih.gov/pmc/articles/${a.pmcid}/` : (a.fullTextUrl || a.openAccessUrl || null),
            fullTextIndexed: false,
            fullTextWordCount: null,
            fullTextSections: [],
            isAbstractOnly: !selectFreeEvidence([a], 1).length,
        })),
        statement: status === 'failed'
            ? 'Consensus synopsis generation failed. Review the primary sources directly.'
            : 'Consensus synopsis is being generated in the background.',
        clinicalBottomLine: '',
        areasOfAgreement: [],
        areasOfUncertainty: errorMessage ? [String(errorMessage).slice(0, 240)] : [],
        conflictingSignals: [],
        evidenceStrength: 'VERY_LOW',
        strengthRationale: status === 'failed' ? 'Generation failed.' : 'Generation pending.',
        guidelineAlignment: {
            status: 'no_guideline_supplied',
            summary: 'Guideline alignment will be available after consensus synopsis generation when guideline context is supplied.',
            guidelineRefs: [],
        },
        whatNotToOverclaim: ['Do not infer consensus until the generated synopsis is ready and citation-checked.'],
        quizFocusPoints: [],
        citationValidation: null,
        disclaimer: 'This output was generated by artificial intelligence for research support only. It must not be used as a substitute for clinical judgement. Always verify findings against the primary source before informing any patient care or policy decision.',
    };
}

function enqueueConsensusJob({ db, jobKey, serverConfig, fetchImpl, cache, logger }) {
    void enqueueAiGenerationJobIfClaimed({
        db,
        jobKey,
        logger,
        cache,
        enqueueFn: () => aiGenerationQueue.enqueueNamed('process', { jobKey }, {
            label: `ai-consensus:${String(jobKey).slice(0, 24)}`,
            priority: 1,
        }).catch((err) => {
            logger?.warn?.({ err, jobKey }, 'Consensus AI generation job failed');
        }),
    });
    return jobKey;
}

async function getOrEnqueueConsensusSynopsis({ db, topic, articles = [], serverConfig, fetchImpl, cache, logger, jobKey = null }) {
    const resolvedJobKey = jobKey || consensusJobKey(topic, articles);
    const hasDurableJobs = typeof db.getAiGenerationJobByKey === 'function'
        && typeof db.createAiGenerationJob === 'function'
        && typeof db.markAiGenerationJobRunning === 'function'
        && typeof db.completeAiGenerationJob === 'function'
        && typeof db.failAiGenerationJob === 'function';

    if (!hasDurableJobs) {
        try {
            const freeArticles = await enrichWithCachedFullText(selectFreeEvidence(articles, 8), cache, db);
            const abstractArticles = selectAbstractEvidence(articles, 8);
            const result = await generateConsensusSynopsis({
                topic,
                articles,
                serverConfig,
                fetchImpl,
                cache,
                db,
                limit: 8,
                abstractLimit: 8,
                preEnrichedArticles: { freeArticles, abstractArticles },
            });
            return { ...result, jobKey: resolvedJobKey };
        } catch (err) {
            logger?.warn?.({ err, topic }, 'Consensus generation failed without durable job store');
            return consensusPlaceholder({ topic, articles, jobKey: resolvedJobKey, status: 'failed', errorMessage: err.message });
        }
    }

    const existing = typeof db.getAiGenerationJobByKey === 'function'
        ? await db.getAiGenerationJobByKey(resolvedJobKey).catch((err) => { logger.warn({ err }, 'getAiGenerationJobByKey failed'); return null; })
        : null;

    const enqueueConsensus = () => enqueueConsensusJob({ db, jobKey: resolvedJobKey, serverConfig, fetchImpl, cache, logger });
    if (existing?.status === 'completed' && existing.resultPayload) {
        await refreshIfStale({ db, job: existing, jobKey: resolvedJobKey, jobType: 'consensus_synopsis', enqueue: enqueueConsensus, logger });
        return { ...existing.resultPayload, jobKey: resolvedJobKey, cached: true };
    }
    if (existing?.status === 'running' || existing?.status === 'queued') {
        if (existing.status === 'queued') {
            reviveQueuedJob(enqueueConsensus);
        }
        return consensusPlaceholder({ topic, articles, jobKey: resolvedJobKey, status: existing.status });
    }
    if (existing?.status === 'failed') {
        const retrying = await retryIfCooledDown({ db, job: existing, jobKey: resolvedJobKey, enqueue: enqueueConsensus, logger });
        return consensusPlaceholder({ topic, articles, jobKey: resolvedJobKey, status: retrying ? 'queued' : 'failed', errorMessage: retrying ? undefined : existing.errorMessage });
    }

    if (typeof db.createAiGenerationJob === 'function') {
        const created = await db.createAiGenerationJob({
            jobKey: resolvedJobKey,
            jobType: 'consensus_synopsis',
            topic,
            inputHash: stableHash({ topic, articleUids: articles.map((a) => a.uid || a.pmid || a.doi).filter(Boolean) }),
            inputPayload: {
                topic,
                articles: slimArticlesForConsensusJob(articles),
                articleUids: articles.map((a) => a.uid || a.pmid || a.doi).filter(Boolean).slice(0, 10),
                limit: 8,
                abstractLimit: 8,
            },
            provider: serverConfig?.keys?.gemini ? 'gemini' : serverConfig?.keys?.mistral ? 'mistral' : null,
        }).catch((err) => { logger.warn({ err }, 'createAiGenerationJob failed'); return null; });
        if (created?.inserted) enqueueConsensusJob({ db, jobKey: resolvedJobKey, serverConfig, fetchImpl, cache, logger });
    }

    return consensusPlaceholder({ topic, articles, jobKey: resolvedJobKey, status: 'queued' });
}

/**
 * Re-ask for a worker on a row that is already 'queued'.
 *
 * Finding an existing 'queued' row used to return the pending placeholder and
 * stop there, on the assumption that a BullMQ job must already exist for it.
 * When enqueueing was broken that assumption was false for every row, so
 * ai_generation_jobs accumulated 3,394 permanently stuck jobs: each new request
 * saw 'queued', returned "pending", and never scheduled anything. The row itself
 * became the thing preventing its own execution.
 *
 * Re-enqueueing is cheap and idempotent -- enqueueAiGenerationJobIfClaimed takes
 * a short Redis claim, and a duplicate delivery loses the conditional UPDATE in
 * markAiGenerationJobRunning -- so asking again costs nothing when a job really
 * is in flight, and unsticks the row when it is not.
 */
// Completed answers used to be reused forever and failed ones never retried. Serve a
// completed answer until it ages out (then refresh in the background, still serving the
// old one), and give a failed job another attempt once it has cooled down.
const STALE_AFTER_DAYS = { consensus_synopsis: 90, live_clinical_answer: 30 };
const FAILED_RETRY_AFTER_HOURS = 24;

function olderThan(job, ms) {
    const at = Date.parse(job?.completedAt || job?.updatedAt || '');
    return Number.isFinite(at) && Date.now() - at > ms;
}

async function refreshIfStale({ db, job, jobKey, jobType, enqueue, logger }) {
    const days = STALE_AFTER_DAYS[jobType];
    if (!days || !olderThan(job, days * 86400000) || typeof db.requeueStaleAiGenerationJob !== 'function') return;
    const requeued = await db.requeueStaleAiGenerationJob(jobKey).catch((err) => { logger?.warn?.({ err, jobKey }, 'requeueStaleAiGenerationJob failed'); return null; });
    if (requeued?.status === 'queued') reviveQueuedJob(enqueue);
}

async function retryIfCooledDown({ db, job, jobKey, enqueue, logger }) {
    if (!olderThan(job, FAILED_RETRY_AFTER_HOURS * 3600000) || typeof db.resetAiGenerationJobForRetry !== 'function') return false;
    const reset = await db.resetAiGenerationJobForRetry(jobKey).catch((err) => { logger?.warn?.({ err, jobKey }, 'resetAiGenerationJobForRetry failed'); return null; });
    if (reset?.status !== 'queued') return false;
    reviveQueuedJob(enqueue);
    return true;
}

function reviveQueuedJob(enqueue) {
    try {
        enqueue();
    } catch {
        // Best-effort: the caller still returns its pending placeholder.
    }
}

function hasDurableJobStore(db) {
    return typeof db.getAiGenerationJobByKey === 'function'
        && typeof db.createAiGenerationJob === 'function'
        && typeof db.markAiGenerationJobRunning === 'function'
        && typeof db.completeAiGenerationJob === 'function'
        && typeof db.failAiGenerationJob === 'function';
}

// `jobKey` is required whenever the caller already created the row: search
// enrichment stores it under liveClinicalAnswerEnrichmentJobKey(enrichKey), and
// recomputing the key here instead produced a BullMQ job pointing at a row that
// does not exist ("AI job not found: live-ca:<hash>" -- every recent worker
// failure). Recompute only when no key was supplied.
function enqueueLiveClinicalAnswerJob({ db, topic, articles, guidelines = [], previousQueries = [], trainingStage = null, sessionDepth = 0, serverConfig, fetchImpl, cache, logger, jobKey: providedJobKey = null }) {
    const jobKey = providedJobKey
        || liveClinicalAnswerJobKey(topic, articles, { previousQueries, trainingStage, sessionDepth });
    void enqueueAiGenerationJobIfClaimed({
        db,
        jobKey,
        logger,
        cache,
        enqueueFn: () => aiGenerationQueue.enqueueNamed('process', { jobKey }, {
            label: `ai-live-ca:${String(topic || '').slice(0, 40)}`,
            priority: 1,
        }).catch((err) => {
            logger?.warn?.({ err, topic }, 'Live clinical answer AI generation job failed');
        }),
    });
    return jobKey;
}

async function getOrEnqueueLiveClinicalAnswer({ db, topic, articles = [], guidelines = [], previousQueries = [], trainingStage = null, sessionDepth = 0, serverConfig, fetchImpl, cache, logger, jobKey = null }) {
    const resolvedJobKey = jobKey || liveClinicalAnswerJobKey(topic, articles, { previousQueries, trainingStage, sessionDepth });

    if (!hasDurableJobStore(db)) {
        try {
            const generated = await generateLiveClinicalAnswer({
                topic,
                articles,
                guidelines,
                previousQueries,
                trainingStage,
                sessionDepth,
                serverConfig,
                fetchImpl,
                cache,
                db,
            });
            return { status: 'completed', jobKey: resolvedJobKey, ...(generated || {}) };
        } catch (err) {
            return { status: 'failed', jobKey: resolvedJobKey, clinicalAnswer: null, errorMessage: err.message };
        }
    }

    const existing = await db.getAiGenerationJobByKey(resolvedJobKey).catch((err) => { logger.warn({ err }, 'getAiGenerationJobByKey failed'); return null; });
    const enqueueAnswer = () => enqueueLiveClinicalAnswerJob({ db, topic, articles, guidelines, previousQueries, trainingStage, sessionDepth, serverConfig, fetchImpl, cache, logger, jobKey: resolvedJobKey });
    if (existing?.status === 'completed' && existing.resultPayload) {
        require('../ops/cacheLayerMetrics').recordCacheLayer('live-answer', true);
        await refreshIfStale({ db, job: existing, jobKey: resolvedJobKey, jobType: 'live_clinical_answer', enqueue: enqueueAnswer, logger });
        return { ...existing.resultPayload, jobKey: resolvedJobKey, cached: true };
    }
    if (existing?.status === 'running' || existing?.status === 'queued') {
        if (existing.status === 'queued') {
            reviveQueuedJob(enqueueAnswer);
        }
        return { status: existing.status, jobKey: resolvedJobKey, clinicalAnswer: null };
    }
    if (existing?.status === 'failed') {
        if (await retryIfCooledDown({ db, job: existing, jobKey: resolvedJobKey, enqueue: enqueueAnswer, logger })) {
            return { status: 'queued', jobKey: resolvedJobKey, clinicalAnswer: null };
        }
        return { status: 'failed', jobKey: resolvedJobKey, clinicalAnswer: null, errorMessage: existing.errorMessage };
    }

    require('../ops/cacheLayerMetrics').recordCacheLayer('live-answer', false);
    const createdLca = await db.createAiGenerationJob({
        jobKey: resolvedJobKey,
        jobType: 'live_clinical_answer',
        topic,
        inputHash: stableHash({ topic, articleUids: articles.map((a) => a.uid || a.pmid || a.doi).filter(Boolean), previousQueries, trainingStage, sessionDepth }),
        inputPayload: {
            topic,
            articles: articles.slice(0, 5).map((a) => ({
                uid: a.uid || null,
                title: a.title || null,
                abstract: a.abstract || null,
                doi: a.doi || null,
                pmid: a.pmid || null,
                pmcid: a.pmcid || null,
                pubdate: a.pubdate || null,
                year: a.year || null,
                source: a.source || a.journal || null,
                journal: a.journal || null,
                isFree: a.isFree || false,
                openAccess: a.openAccess || false,
                fullTextUrl: a.fullTextUrl || null,
                openAccessUrl: a.openAccessUrl || null,
                _impact: a._impact || null,
            })),
            guidelines: guidelines || [],
            previousQueries: previousQueries.slice(-5),
            trainingStage,
            sessionDepth,
        },
        provider: serverConfig?.keys?.gemini ? 'gemini' : serverConfig?.keys?.mistral ? 'mistral' : null,
    }).catch((err) => { logger.warn({ err }, 'createAiGenerationJob failed'); return null; });
    if (createdLca?.inserted) enqueueLiveClinicalAnswerJob({ db, topic, articles, guidelines, previousQueries, trainingStage, sessionDepth, serverConfig, fetchImpl, cache, logger, jobKey: resolvedJobKey });
    return { status: 'queued', jobKey: resolvedJobKey, clinicalAnswer: null };
}

function fullSynthesisJobKey(topic, articles = [], personalization = {}) {
    return buildFullSynthesisJobKey(topic, articles, personalization);
}

function fullSynthesisPlaceholder({ topic, jobKey, status = 'queued', errorMessage = null }) {
    return {
        status,
        jobKey,
        topic,
        synthesis: null,
        errorMessage,
        message: status === 'failed'
            ? (errorMessage || 'Synthesis failed')
            : 'Full synthesis is running in the background. Poll GET /api/ai/jobs/:jobKey for results.',
    };
}

function enqueueFullSynthesisJob({ db, jobKey, serverConfig, fetchImpl, cache, logger }) {
    void enqueueAiGenerationJobIfClaimed({
        db,
        jobKey,
        logger,
        cache,
        enqueueFn: () => aiGenerationQueue.enqueueNamed('process', { jobKey }, {
            label: `ai-synth:${String(jobKey).slice(0, 24)}`,
            priority: 2,
        }).catch((err) => {
            logger?.warn?.({ err, jobKey }, 'Full synthesis job failed');
        }),
    });
    return jobKey;
}

async function getOrEnqueueFullSynthesis({
    db, topic, articles = [], provider = 'auto', serverConfig, fetchImpl, cache, logger, userId = null,
    trainingStage = null, previousQueries = [], sessionDepth = 0, retrievedArticleCount = null,
}) {
    const topArticles = selectTopEvidence(articles, 20);
    const totalRetrieved = Math.max(topArticles.length, Number(retrievedArticleCount) || articles.length);
    const personalization = { userId, trainingStage, previousQueries, sessionDepth };
    const jobKey = fullSynthesisJobKey(topic, topArticles, personalization);
    if (!hasDurableJobStore(db)) {
        try {
            const result = await runFullSynthesisGeneration({
                articles: topArticles,
                topic,
                provider,
                db,
                cache,
                serverConfig,
                fetchImpl,
                jobKey,
                userId,
                trainingStage,
                previousQueries,
                sessionDepth,
                retrievedArticleCount: totalRetrieved,
            });
            return { status: 'completed', jobKey, ...result };
        } catch (err) {
            return { status: 'failed', jobKey, errorMessage: err.message };
        }
    }
    const existing = await db.getAiGenerationJobByKey(jobKey).catch((err) => { logger.warn({ err }, 'getAiGenerationJobByKey failed'); return null; });
    if (existing?.status === 'completed' && existing.resultPayload) {
        return {
            ...existing.resultPayload,
            retrievedArticleCount: Math.max(Number(existing.resultPayload.retrievedArticleCount) || 0, totalRetrieved),
            jobKey,
            cached: true,
        };
    }
    if (existing?.status === 'running' || existing?.status === 'queued') {
        if (existing.status === 'queued') {
            reviveQueuedJob(() => enqueueFullSynthesisJob({ db, jobKey, serverConfig, fetchImpl, cache, logger }));
        }
        return fullSynthesisPlaceholder({ topic, jobKey, status: existing.status });
    }
    if (existing?.status === 'failed') {
        const canRetry = await shouldEnqueueAiGenerationJob(db, jobKey);
        if (!canRetry) {
            return fullSynthesisPlaceholder({ topic, jobKey, status: 'failed', errorMessage: existing.errorMessage });
        }
        enqueueFullSynthesisJob({ db, jobKey, serverConfig, fetchImpl, cache, logger });
        return fullSynthesisPlaceholder({ topic, jobKey, status: 'queued' });
    }
    const createdSynth = await db.createAiGenerationJob({
        jobKey,
        jobType: 'full_synthesis',
        topic,
        inputHash: stableHash({ topic, uids: topArticles.map((a) => a.uid).filter(Boolean), ...personalization }),
        inputPayload: {
            topic,
            provider,
            articles: topArticles,
            retrievedArticleCount: totalRetrieved,
            userId,
            trainingStage,
            previousQueries,
            sessionDepth,
        },
        userId: userId || null,
        provider: serverConfig?.keys?.gemini ? 'gemini' : serverConfig?.keys?.mistral ? 'mistral' : null,
    }).catch((err) => { logger.warn({ err }, 'createAiGenerationJob failed'); return null; });
    if (createdSynth?.inserted) enqueueFullSynthesisJob({ db, jobKey, serverConfig, fetchImpl, cache, logger });
    return fullSynthesisPlaceholder({ topic, jobKey, status: 'queued' });
}

function paperSynopsisJobKey(article, selectedModel, trainingStage = null, userId = null, styleArmId = null) {
    const articleId = article?.uid || article?.pmid || article?.doi
        || crypto.createHash('md5').update(String(article?.title || '')).digest('hex').slice(0, 12);
    return withPromptVersion(
        'synopsis',
        {
            articleId, selectedModel, trainingStage: trainingStage || 'default', userId: userId || 'shared',
            ...(styleArmId ? { styleArmId } : {}),
        },
        'synop',
    );
}

function quizPrefetchJobKey(topic, { sourceJobKey = null } = {}) {
    return withPromptVersion('quiz', {
        topic: String(topic || '').trim().toLowerCase(),
        sourceJobKey: sourceJobKey || null,
    }, 'quiz-prefetch');
}

function enqueueQuizPrefetchJob({ db, jobKey, cache, logger }) {
    void enqueueAiGenerationJobIfClaimed({
        db,
        jobKey,
        logger,
        cache,
        enqueueFn: () => aiGenerationQueue.enqueueNamed('process', { jobKey }, {
            label: `ai-quiz-prefetch:${String(jobKey).slice(0, 24)}`,
            priority: -1,
        }).catch((err) => {
            logger?.warn?.({ err, jobKey }, 'Quiz prefetch job failed');
        }),
    });
    return jobKey;
}

async function maybeEnqueueQuizPrefetch({
    db,
    topic,
    sourceJobKey = null,
    userId = null,
    provider = 'auto',
    serverConfig,
    cache,
    logger,
} = {}) {
    const cleanTopic = String(topic || '').trim();
    if (cleanTopic.length < 2) return { skipped: true, reason: 'missing_topic' };
    if (!hasDurableJobStore(db)) return { skipped: true, reason: 'no_durable_job_store' };
    if (!db?.getTopicKnowledge || !db?.getTeachingObjectByKey || !db?.upsertTeachingObject) {
        return { skipped: true, reason: 'missing_teaching_object_store' };
    }
    if (!serverConfig?.keys?.gemini && !serverConfig?.keys?.mistral && !serverConfig?.keys?.anthropic) {
        return { skipped: true, reason: 'no_ai_provider' };
    }

    const jobKey = quizPrefetchJobKey(cleanTopic, { sourceJobKey });
    const existing = await db.getAiGenerationJobByKey(jobKey).catch((err) => {
        logger?.warn?.({ err, jobKey }, 'getAiGenerationJobByKey failed for quiz prefetch');
        return null;
    });
    if (existing?.status === 'completed' || existing?.status === 'running' || existing?.status === 'queued') {
        if (existing.status === 'queued') {
            reviveQueuedJob(() => enqueueQuizPrefetchJob({ db, jobKey, cache, logger }));
        }
        return { skipped: true, reason: `already_${existing.status}`, jobKey };
    }

    const createdQuiz = await db.createAiGenerationJob({
        jobKey,
        jobType: 'quiz_prefetch',
        topic: cleanTopic,
        inputHash: stableHash({ topic: cleanTopic, sourceJobKey }),
        inputPayload: {
            topic: cleanTopic,
            sourceJobKey,
            userId,
            provider,
        },
        userId: userId || null,
        provider: serverConfig?.keys?.gemini ? 'gemini' : serverConfig?.keys?.mistral ? 'mistral' : serverConfig?.keys?.anthropic ? 'anthropic' : null,
    }).catch((err) => {
        logger?.warn?.({ err, jobKey }, 'createAiGenerationJob failed for quiz prefetch');
        return null;
    });

    if (createdQuiz?.inserted) enqueueQuizPrefetchJob({ db, jobKey, cache, logger });
    return { status: 'queued', jobKey };
}

function enqueuePaperSynopsisJob({ db, jobKey, serverConfig, fetchImpl, cache, logger }) {
    void enqueueAiGenerationJobIfClaimed({
        db,
        jobKey,
        logger,
        cache,
        enqueueFn: () => aiGenerationQueue.enqueueNamed('process', { jobKey }, {
            label: `ai-synop:${String(jobKey).slice(0, 24)}`,
            priority: 3,
        }).catch((err) => {
            logger?.warn?.({ err, jobKey }, 'Paper synopsis job failed');
        }),
    });
    return jobKey;
}

async function getOrEnqueuePaperSynopsis({
    db, article, provider = 'auto', serverConfig, fetchImpl, cache, logger,
    topic = '', trainingStage = null, userId = null,
    forceSync = false, sessionId = null, log = null, lineage = null, synopsisStyleArmId = null,
}) {
    const { provider: selectedProvider, model: selectedModel } = resolveProvider({ provider }, serverConfig);
    if (!selectedProvider) {
        return { status: 'failed', jobKey: null, errorMessage: 'No AI provider configured' };
    }
    const jobKey = paperSynopsisJobKey(article, selectedModel, trainingStage, userId, synopsisStyleArmId);
    // forceSync (or no durable job store): always run inline and return the result —
    // callers do not need to poll GET /api/ai/jobs/:jobKey.
    if (forceSync || !hasDurableJobStore(db)) {
        try {
            const result = await runPaperSynopsisGeneration({
                article,
                provider,
                serverConfig,
                fetchImpl,
                cache,
                db,
                jobKey,
                topic,
                trainingStage,
                userId,
                sessionId,
                log: log || logger,
                lineage,
                synopsisStyleArmId,
            });
            return { status: 'completed', jobKey, ...result };
        } catch (err) {
            return { status: 'failed', jobKey, errorMessage: err.message };
        }
    }
    const existing = await db.getAiGenerationJobByKey(jobKey).catch((err) => { logger.warn({ err }, 'getAiGenerationJobByKey failed'); return null; });
    if (existing?.status === 'completed' && existing.resultPayload) {
        return { ...existing.resultPayload, jobKey, cached: true };
    }
    if (existing?.status === 'running' || existing?.status === 'queued') {
        if (existing.status === 'queued') {
            reviveQueuedJob(() => enqueuePaperSynopsisJob({ db, jobKey, serverConfig, fetchImpl, cache, logger }));
        }
        return { status: existing.status, jobKey, synopsis: null };
    }
    if (existing?.status === 'failed') {
        return { status: 'failed', jobKey, errorMessage: existing.errorMessage };
    }
    const createdSynop = await db.createAiGenerationJob({
        jobKey,
        jobType: 'paper_synopsis',
        topic: topic || null,
        inputHash: stableHash({ jobKey, title: article?.title, trainingStage }),
        inputPayload: { article, provider, topic, trainingStage, userId, lineage, synopsisStyleArmId },
        userId: userId || null,
        provider: selectedProvider,
        model: selectedModel,
    }).catch((err) => { logger.warn({ err }, 'createAiGenerationJob failed'); return null; });
    if (createdSynop?.inserted) enqueuePaperSynopsisJob({ db, jobKey, serverConfig, fetchImpl, cache, logger });
    return { status: 'queued', jobKey, synopsis: null };
}

module.exports = {
    consensusJobKey,
    getOrEnqueueConsensusSynopsis,
    liveClinicalAnswerJobKey,
    getOrEnqueueLiveClinicalAnswer,
    generateLiveClinicalAnswer,
    synthesisToClinicalAnswer,
    deriveEvidenceGrade,
    fullSynthesisJobKey,
    getOrEnqueueFullSynthesis,
    paperSynopsisJobKey,
    getOrEnqueuePaperSynopsis,
    quizPrefetchJobKey,
    maybeEnqueueQuizPrefetch,
};
