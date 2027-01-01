'use strict';

const { buildQuizPrompt } = require('../../prompts');
const { AI_DISCLAIMER, PINNED_MODELS } = require('../aiService');
const { validateSourceIndices } = require('../citationValidator');
const { teachingObjectsToQuizContext } = require('../teachingObjectService');
const { resolveProvider } = require('../../utils/aiProvider');
const { enrichLearnerContextForQuiz } = require('../learnerContextService');
const { applyQuizClaimSelectionBandit } = require('../personalizationBanditService');
const {
    response,
    normalizeDistractorRationale,
    VALID_QTYPES,
    LETTERS,
} = require('../quizGeneration/mcqFormatting');
const { validateMcqBatch } = require('../quizGeneration/mcqValidation');
const { buildEvidenceAudit } = require('../quizGeneration/evidenceAudit');
const { estimateAbility, abilityToQuizDifficulty } = require('../adaptiveItemSelectionService');
const {
    claimEligibleForQuestionType,
    isHighStakesQuestionType,
} = require('../paperSynopsisTrust');
const { getLimit } = require('../../config/entitlements');
const { userCanAccessAiJob } = require('../aiJobAccess');
const { hasGuidelinePubtype } = require('../../utils/articles');
const { computeMcqClaimKey } = require('../../utils/mcqClaimKey');
const {
    resolveGenerationEvidence,
    preserveSnapshotEvidence,
    capVerificationForLineage,
    publicLineage,
    guidelineToEvidenceArticle,
} = require('../search/generationEvidenceContext');
const { addEvidenceToSnapshot } = require('../search/searchEvidenceSnapshot');
const {
    recordGenerationInputs,
    capVerificationForManifest,
    publicManifest,
} = require('../search/generationEvidenceManifest');
const { capVerificationForContext, usableAsContext } = require('../content/legacyContentPolicy');
const {
    buildQuizBatchDescriptor,
    findReusableQuizBatch,
    findReusableQuizBatchForSnapshot,
    persistQuizBatch,
} = require('./quizBatchReuseService');

function secondsUntilUtcMidnight(now = new Date()) {
    const next = new Date(now);
    next.setUTCHours(24, 0, 0, 0);
    return Math.max(60, Math.ceil((next.getTime() - now.getTime()) / 1000));
}

function quizGenerationErrorResponse(error) {
    if (error?.name === 'LlmDailyCapExceededError') {
        return response({
            error: 'Fresh AI generation is paused because today\'s safety budget has been reached.',
            code: 'RATE_LIMITED',
            recovery: 'Previously generated quizzes remain available. Try again after the daily budget resets at 00:00 UTC.',
            retryAfter: secondsUntilUtcMidnight(),
            details: { reason: 'daily_ai_budget' },
        }, 429);
    }
    if (error?.name === 'LlmBudgetExceededError') {
        return response({
            error: 'This quiz could not be completed within the generation safety limit.',
            code: 'RATE_LIMITED',
            recovery: 'Retry once. If this continues, use the saved topic questions shown by the app.',
            retryAfter: 60,
            details: { reason: 'request_ai_budget' },
        }, 429);
    }
    return response({
        error: 'Fresh quiz generation is temporarily unavailable.',
        code: 'AI_UNAVAILABLE',
        recovery: 'Retry shortly. Saved topic questions will be used automatically when available.',
    }, 503);
}

function evidenceSourceTrust(article = {}) {
    const retracted = Boolean(article?._retraction?.isRetracted || article?.isRetracted || article?.is_retracted);
    if (retracted) return { verificationStatus: 'unverified', reviewState: 'needs_revision' };
    if (hasGuidelinePubtype(article)) {
        return { verificationStatus: 'guideline_supported', reviewState: 'machine_checked' };
    }
    const hasUsableSections = article.sections && typeof article.sections === 'object'
        && Object.values(article.sections).some((value) => String(value || '').trim().split(/\s+/).length >= 40);
    const hasUsableFullText = String(article.fullText || article.full_text || '').trim().split(/\s+/).length >= 200;
    if (hasUsableSections || hasUsableFullText) {
        return { verificationStatus: 'full_text_available', reviewState: 'machine_checked' };
    }
    return { verificationStatus: 'abstract_only', reviewState: 'unreviewed' };
}

async function hydrateEvidenceArticles(db, articles = []) {
    if (typeof db?.getCachedArticle !== 'function') {
        return articles.map((article) => ({ article, trusted: null }));
    }
    const uids = articles.map((article) => article?.uid || article?.id || article?.pmid || null).filter(Boolean).map(String);
    const retractions = typeof db.getArticleRetractionBatch === 'function'
        ? await db.getArticleRetractionBatch(uids).catch(() => ({}))
        : {};
    return Promise.all(articles.map(async (article) => {
        const uid = article?.uid || article?.id || article?.pmid || null;
        if (!uid) return { article, trusted: null };
        const [cached, pdfSections] = await Promise.all([
            db.getCachedArticle(String(uid)).catch(() => null),
            typeof db.getPdfSections === 'function'
                ? db.getPdfSections(String(uid)).catch(() => null)
                : Promise.resolve(null),
        ]);
        const retraction = retractions[String(uid)] || null;
        const trusted = (cached || pdfSections?.sections || retraction) ? {
            ...(cached || {}),
            ...(pdfSections?.sections ? { sections: pdfSections.sections } : {}),
            ...(retraction ? { _retraction: retraction } : {}),
        } : null;
        if (!trusted) return { article, trusted: null };
        const merged = { ...article, ...trusted, uid: article.uid || trusted.uid || String(uid) };
        // Retraction status from the merge is kept (it must be current); the evidence text is not.
        return { article: preserveSnapshotEvidence(article, merged), trusted };
    }));
}

const quizPool = require('./quizPoolService');

const EVIDENCE_QUIZ_MIN = 5;
const EVIDENCE_QUIZ_MAX = 20;

function filterQuestionsByEvidenceTrust(questions = []) {
    const droppedHighStakes = [];
    const safeQuestions = questions.filter((question) => {
        const eligible = claimEligibleForQuestionType({
            verificationStatus: question.claimVerificationStatus,
            reviewState: question.claimReviewState,
        }, question.questionType);
        if (!eligible) {
            droppedHighStakes.push({
                questionType: question.questionType,
                claimKey: question.claimKey,
                verificationStatus: question.claimVerificationStatus,
            });
        }
        return eligible;
    });
    return { questions: safeQuestions, droppedHighStakes };
}

function createQuizGenerationService({ db, serverConfig, ai, mcqValidator, logger, helpers }) {
    const {
        generateQuizQuestions,
        serveColdStartMCQs,
        buildStudyRunOutline,
        selectStudyRunTargets,
        selectAdaptiveMemoryTargets,
        normalizeOutlineNodeId,
        normalizeClaimKey,
        assignQuizPromptVariant,
        normalizeVisualExplanation,
        selectAdaptiveClaimAnchors,
    } = helpers;

    async function generateQuiz({ body, user = {}, sessionId = null, log = logger }) {
        const {
            topic, articles: requestedArticles = [], count = 5, difficulty = 'mixed', studyRunId, trainingStage, explanationDepth, explicitTargetNodeIds, mode, claimJobKey,
            evidenceSnapshotId = null, refresh = false,
        } = body || {};

        if (!topic || typeof topic !== 'string' || topic.trim().length < 2) {
            return response({ error: 'topic is required' }, 400);
        }
        // Evidence lineage: a valid snapshot id makes the snapshot's stored text authoritative over
        // the client's articles; evidence the search never showed is recorded as an addition.
        const evidence = await resolveGenerationEvidence(db, {
            snapshotId: evidenceSnapshotId,
            userId: user?.id || null,
            sessionId,
            articles: requestedArticles,
            reason: 'quiz_generation',
        });
        if (evidence.lineage.status === 'invalid') {
            log.warn({ reason: evidence.lineage.reason || null, snapshotId: body?.evidenceSnapshotId || null }, 'Quiz refused: snapshot invalid');
            return response({ error: 'Search evidence is unavailable; run the search again.', code: 'EVIDENCE_SNAPSHOT_INVALID', reason: evidence.lineage.reason || null }, 409);
        }
        const articles = evidence.articles;
        const lineage = evidence.lineage;
        const evidenceLineage = publicLineage(lineage);

        let claimAnchors = null;
        let resolvedClaimJobKey = null;
        let claimSourceJob = null;
        let claimAnchorMode = 'none';
        if (claimJobKey && String(claimJobKey).trim()) {
            resolvedClaimJobKey = String(claimJobKey).trim().slice(0, 160);
            claimSourceJob = await db.getAiGenerationJobByKey(resolvedClaimJobKey)
                .catch((err) => { logger.warn({ err }, 'getAiGenerationJobByKey failed'); return null; });
            if (!claimSourceJob) {
                return response({ error: 'claim job not found', jobKey: resolvedClaimJobKey }, 404);
            }
            if (!userCanAccessAiJob(claimSourceJob, user?.id)) {
                return response({ error: 'claim job not found', jobKey: resolvedClaimJobKey }, 404);
            }
            if (claimSourceJob.status !== 'completed') {
                return response({
                    error: 'AI job not complete - poll GET /api/ai/jobs/:jobKey until status is completed',
                    jobKey: resolvedClaimJobKey,
                    status: claimSourceJob.status,
                }, 409);
            }
            claimAnchors = await db.listAiGenerationClaimsByJobKey(resolvedClaimJobKey);
            if (!claimAnchors.length) {
                return response({ error: 'No claims stored for this job yet', jobKey: resolvedClaimJobKey }, 409);
            }
            claimAnchorMode = 'job';
        }

        const planLimit = getLimit(user, 'quizQuestionsPerGeneration') || 3;
        const safeCount = Math.min(Math.max(parseInt(String(count), 10) || Math.min(5, planLimit), 1), planLimit);

        const cleanTopic = topic.trim();
        let effectiveDifficulty = difficulty;
        const topicKnowledgeRow = await db.getTopicKnowledge(cleanTopic)
            .catch((err) => { logger.warn({ err }, 'getTopicKnowledge failed'); return null; });

        if (!resolvedClaimJobKey) {
            const collectiveMemory = topicKnowledgeRow?.knowledge?.collective_memory || null;
            const uniqueUsers = collectiveMemory?.uniqueUsers || 0;
            const topicPath = uniqueUsers >= 50 ? 'hot' : uniqueUsers >= 15 ? 'warm' : 'cold';
            if (topicPath === 'hot') {
                const poolMcqs = await serveColdStartMCQs(db, cleanTopic, safeCount, user?.id);
                if (poolMcqs) {
                    logger.info({ topic: cleanTopic, uniqueUsers, path: 'hot' }, 'Serving from collective memory pool');
                    return response({
                        questions: poolMcqs,
                        topic: cleanTopic,
                        provider: 'collective_memory',
                        path: 'hot',
                        uniqueUsers,
                        disclaimer: AI_DISCLAIMER,
                    });
                }
            }
        }

        const { provider: selectedProvider } = resolveProvider({}, serverConfig);
        const guidelines = await db.getGuidelinesByTopic(cleanTopic, { limit: 5 })
            .catch((err) => { logger.warn({ err }, 'getGuidelinesByTopic failed'); return []; });

        let studyRun = null;
        if (studyRunId && user?.id) {
            studyRun = await db.getStudyRun(studyRunId);
            if (!studyRun) return response({ error: 'Study run not found' }, 404);
            if (studyRun.userId !== user.id) return response({ error: 'Forbidden' }, 403);
        }

        const runTopicKnowledgeRow = studyRun?.outlineId
            ? await db.get('SELECT * FROM topic_knowledge WHERE id = ?', [studyRun.outlineId])
                .then((row) => db.mapTopicKnowledgeRow(row))
                .catch((err) => { logger.warn({ err }, 'get topic_knowledge by id failed'); return null; })
            : null;
        const effectiveTopicKnowledge = runTopicKnowledgeRow || topicKnowledgeRow;
        const prefillTeachingPoints = Array.isArray(body.teachingPoints) ? body.teachingPoints : [];
        const prefillMcqAngles = Array.isArray(body.mcqAngles)
            ? body.mcqAngles.map((a) => String(a || '').trim()).filter(Boolean)
            : [];
        let mergedTopicKnowledge = effectiveTopicKnowledge;
        if (prefillTeachingPoints.length > 0 || prefillMcqAngles.length > 0) {
            const existingKnowledge = effectiveTopicKnowledge?.knowledge || {};
            mergedTopicKnowledge = {
                ...(effectiveTopicKnowledge || {}),
                knowledge: {
                    ...existingKnowledge,
                    ...(prefillTeachingPoints.length ? { teachingPoints: prefillTeachingPoints } : {}),
                    ...(prefillMcqAngles.length ? { mcqAngles: prefillMcqAngles } : {}),
                },
            };
        }

        const outlineNodes = buildStudyRunOutline(mergedTopicKnowledge);
        let claimMastery = [];
        let teachingObjects = [];
        let teachingClaims = [];
        let userContext = null;
        let abilityEstimate = null;
        if (user?.id) {
            userContext = await enrichLearnerContextForQuiz(db, {
                userId: user.id,
                topic: cleanTopic,
                claimLimit: 40,
                weakTopicLimit: 10,
                trajectoryLimit: 8,
                trajectoryDays: 120,
                recentAttemptLimit: 20,
            });
            const requestedDifficulty = String(difficulty || 'mixed').trim().toLowerCase();
            const explicitDifficulty = ['easy', 'medium', 'hard'].includes(requestedDifficulty);
            if (!explicitDifficulty) {
                let bktAbility = null;
                if (db.getTopicBktAbility) {
                    bktAbility = await db.getTopicBktAbility(user.id, cleanTopic)
                        .catch((err) => { logger.warn({ err }, 'getTopicBktAbility failed'); return null; });
                }
                const overallScore = userContext?.mastery?.overallScore
                    ?? userContext?.profile?.overallScore
                    ?? null;
                abilityEstimate = estimateAbility({
                    masteryProbability: typeof bktAbility === 'number' ? bktAbility : null,
                    overallScore,
                });
                const hasAbilitySignal = typeof bktAbility === 'number'
                    || (typeof overallScore === 'number' && Number.isFinite(overallScore));
                if (hasAbilitySignal) {
                    effectiveDifficulty = abilityToQuizDifficulty(abilityEstimate);
                } else if (userContext?.profile?.effectiveDifficulty) {
                    effectiveDifficulty = userContext.profile.effectiveDifficulty;
                }
            }
        }

        if (!claimAnchors && !resolvedClaimJobKey) {
            claimMastery = userContext?.claimMastery || [];
            [teachingObjects, teachingClaims] = await Promise.all([
                db.listTeachingObjectsForTopic(cleanTopic, { limit: 8, excludeRetired: true }).catch((err) => { logger.warn({ err }, 'listTeachingObjectsForTopic failed'); return []; }),
                db.listTeachingObjectClaimsForTopic(cleanTopic, { limit: 40 }).catch((err) => { logger.warn({ err }, 'listTeachingObjectClaimsForTopic failed'); return []; }),
            ]);
            const candidatePool = selectAdaptiveClaimAnchors({
                claimMastery,
                groundedClaims: teachingClaims,
                count: Math.min(Math.max(safeCount * 3, safeCount), 15),
            });
            if (candidatePool.length) {
                const banditPick = await applyQuizClaimSelectionBandit(db, user?.id || null, candidatePool, {
                    count: safeCount,
                    topic: cleanTopic,
                    normalizedTopic: db.normalizeTopic(cleanTopic),
                });
                claimAnchors = banditPick.anchors;
                claimAnchorMode = 'adaptive_teaching_object_bandit';
            }
            if (!claimAnchors?.length) claimAnchors = null;
        }

        if (!resolvedClaimJobKey && (!teachingClaims || teachingClaims.length === 0)) {
            const poolMcqs = await serveColdStartMCQs(db, cleanTopic, safeCount, user?.id);
            if (poolMcqs) {
                return response({
                    questions: poolMcqs,
                    topic: cleanTopic,
                    provider: 'cold_start_cache',
                    path: 'cold_start_fallback',
                    disclaimer: AI_DISCLAIMER,
                });
            }
            return response({
                error: 'No teaching claims for this topic. Generate paper synopses or topic synthesis before quizzing.',
                code: 'CLAIMS_REQUIRED',
                topic: cleanTopic,
            }, 409);
        }

        if (!claimAnchors && teachingClaims.length > 0) {
            const candidatePool = selectAdaptiveClaimAnchors({
                claimMastery,
                groundedClaims: teachingClaims,
                count: Math.min(Math.max(safeCount * 3, safeCount), 15),
            });
            if (candidatePool.length) {
                const banditPick = await applyQuizClaimSelectionBandit(db, user?.id || null, candidatePool, {
                    count: safeCount,
                    topic: cleanTopic,
                    normalizedTopic: db.normalizeTopic(cleanTopic),
                });
                claimAnchors = banditPick.anchors;
                claimAnchorMode = 'adaptive_teaching_object_bandit';
            }
        }

        if (!claimAnchors) {
            const poolMcqs = await serveColdStartMCQs(db, cleanTopic, safeCount, user?.id);
            if (poolMcqs) {
                return response({
                    questions: poolMcqs,
                    topic: cleanTopic,
                    provider: 'cold_start_cache',
                    path: 'cold_start_fallback',
                    disclaimer: AI_DISCLAIMER,
                });
            }
            return response({
                error: 'Could not anchor quiz to teaching claims. Add or refresh claims for this topic.',
                code: 'CLAIMS_REQUIRED',
                topic: cleanTopic,
            }, 409);
        }

        const effectiveQuizCount = claimAnchors ? Math.min(safeCount, claimAnchors.length) : safeCount;
        let targetNodes = studyRun ? selectStudyRunTargets(studyRun, outlineNodes, effectiveQuizCount) : [];

        if (!studyRun && Array.isArray(explicitTargetNodeIds) && explicitTargetNodeIds.length > 0) {
            const nodeMap = new Map(outlineNodes.map((n) => [n.id, n]));
            const spacedRepTargets = [];
            for (const id of explicitTargetNodeIds.slice(0, effectiveQuizCount)) {
                const node = nodeMap.get(String(id));
                if (node) spacedRepTargets.push({ ...node, reason: mode === 'spaced_rep' ? 'spaced rep due' : 'targeted review' });
            }
            targetNodes = spacedRepTargets;
        }

        const topicMemory = userContext?.topicMemory || null;
        const needAdaptive = Math.max(0, effectiveQuizCount - targetNodes.length);
        if (needAdaptive > 0 && topicMemory && mergedTopicKnowledge && outlineNodes.length) {
            const extra = selectAdaptiveMemoryTargets(outlineNodes, topicMemory, needAdaptive + 8);
            const seen = new Set(targetNodes.map((t) => t.id));
            for (const n of extra) {
                if (targetNodes.length >= effectiveQuizCount) break;
                if (!seen.has(n.id)) {
                    targetNodes.push({ ...n, priority: 'remediate_weakness' });
                    seen.add(n.id);
                }
            }
        }

        const collectiveMemory = mergedTopicKnowledge?.knowledge?.collective_memory || null;
        const uniqueUsers = collectiveMemory?.uniqueUsers || 0;
        const topicPath = uniqueUsers >= 50 ? 'hot' : uniqueUsers >= 15 ? 'warm' : 'cold';
        const knownMisconceptions = topicPath === 'warm' || topicPath === 'hot'
            ? (collectiveMemory?.sharedMisconceptions || [])
            : [];

        let personalMisconceptions = [];
        if (user?.id && db.getUserClaimMisconceptions) {
            personalMisconceptions = await db.getUserClaimMisconceptions(user.id, cleanTopic, {
                limit: 5,
                minOccurrences: 1,
            }).catch((err) => { logger.warn({ err }, 'getUserClaimMisconceptions failed'); return []; });
        }

        const communityTopPicks = await db.getGlobalEngagedArticles?.(db.normalizeTopic(cleanTopic), 3)
            .catch((err) => { logger.warn({ err }, 'operation failed'); return []; }) || [];
        // Retired content stays readable but does not seed new clinical material.
        teachingObjects = usableAsContext(teachingObjects);
        const teachingObjectContext = teachingObjectsToQuizContext(teachingObjects);
        // The topic path builds the same guideline and teaching-object context into its prompt, so it
        // owes the same manifest: what the model read has to be recorded before it reads it.
        const manifest = await recordGenerationInputs(db, {
            snapshotId: evidenceLineage.snapshotId,
            userId: user?.id || null,
            sessionId,
            guidelines,
            teachingObjects,
            teachingObjectContext,
            communityTopPicks,
            topicKnowledge: mergedTopicKnowledge,
            claimAnchors,
            guidelineToEvidenceArticle,
            reason: 'quiz_topic_context',
        });
        const promptVariant = assignQuizPromptVariant(user?.id, cleanTopic);

        const prompt = buildQuizPrompt(
            cleanTopic,
            articles,
            {
                count: effectiveQuizCount,
                difficulty: effectiveDifficulty,
                topicKnowledge: mergedTopicKnowledge,
                itemPsychometrics: collectiveMemory || undefined,
                targetNodes,
                trainingStage,
                explanationDepth,
                communityTopPicks,
                knownMisconceptions,
                personalMisconceptions,
                claimAnchors: claimAnchors || undefined,
                teachingObjectContext,
                promptVariant,
                abilityEstimate,
            },
            guidelines,
            userContext
        );

        if (!selectedProvider) {
            return response({
                error: 'Claim-anchored quiz requires ANTHROPIC_API_KEY or MISTRAL_API_KEY.',
                code: 'CLAIMS_REQUIRED',
            }, 503);
        }

        const initialQuizModel = PINNED_MODELS[selectedProvider] || PINNED_MODELS.claude;
        const batchDescriptor = buildQuizBatchDescriptor({
            db,
            topic: cleanTopic,
            flow: 'topic',
            prompt,
            provider: selectedProvider,
            model: initialQuizModel,
            userId: user?.id || null,
        });
        if (!refresh) {
            const reusableBatch = await findReusableQuizBatch(db, batchDescriptor);
            if (reusableBatch) return response(reusableBatch);
        }

        try {
            let usedProvider = selectedProvider;
            let quizModel = initialQuizModel;
            let raw;
            try {
                const generated = await generateQuizQuestions(ai, {
                    prompt,
                    provider: usedProvider,
                    model: quizModel,
                    usage: { operation: 'quiz', topic: cleanTopic, userId: user?.id || null },
                });
                raw = generated.questions;
                usedProvider = generated.usedProvider;
                quizModel = generated.quizModel;
            } catch (providerErr) {
                if (usedProvider === 'gemini' && serverConfig.keys.mistral) {
                    log.warn({ err: providerErr }, 'Gemini quiz generation failed; falling back to Mistral');
                } else {
                    log.warn({ err: providerErr }, 'Primary provider failed; trying cold-start MCQs');
                }
                const coldStart = await serveColdStartMCQs(db, cleanTopic, effectiveQuizCount, user?.id);
                if (coldStart) {
                    return response({
                        questions: coldStart,
                        topic: cleanTopic,
                        provider: 'cold_start_cache',
                        model: null,
                        disclaimer: AI_DISCLAIMER,
                        warning: 'AI provider unavailable; serving pre-generated questions.',
                    });
                }
                throw providerErr;
            }

            if (!Array.isArray(raw)) {
                return response({
                    error: claimAnchors
                        ? 'AI returned non-array claim-anchored quiz data. Please retry.'
                        : 'AI returned non-array quiz data. Please retry.',
                }, 502);
            }

            const validation = await validateMcqBatch({
                mcqValidator,
                logger: log,
                topic: cleanTopic,
                normalizedTopic: db.normalizeTopic(cleanTopic),
                raw,
                provider: usedProvider,
                model: quizModel,
                articles,
                guidelines,
                jobKey: resolvedClaimJobKey || null,
                promptVariant,
                questionIdPrefix: 'quiz',
            });
            if (validation.error) {
                // Every generated question was rejected by clinical validation --
                // correct behaviour (the explanations were not grounded in the
                // supplied sources), but a 502 leaves the learner with nothing on
                // a topic we may already hold reviewed questions for. The
                // provider-failure path below already falls back to the stored
                // pool; a wholesale validation rejection deserves the same, since
                // from the learner's side both mean "live generation produced
                // nothing usable".
                const coldStart = await serveColdStartMCQs(db, cleanTopic, effectiveQuizCount, user?.id);
                if (coldStart) {
                    log.warn({ topic: cleanTopic, validation: validation.validationSummary },
                        'All generated MCQs rejected by validation; serving stored questions');
                    return response({
                        questions: coldStart,
                        topic: cleanTopic,
                        provider: 'cold_start_cache',
                        model: null,
                        disclaimer: AI_DISCLAIMER,
                        warning: 'Freshly generated questions did not pass clinical validation; serving reviewed questions instead.',
                    });
                }
                return validation.error;
            }

            const validOutlineNodeIds = new Set(outlineNodes.map((node) => node.id));
            const validClaimKeys = claimAnchors ? new Set(claimAnchors.map((c) => c.claimKey)) : null;
            const claimByKey = claimAnchors ? new Map(claimAnchors.map((c) => [c.claimKey, c])) : null;
            const mappedQuestions = validation.validatedRaw.map((q, idx) => {
                const sourceIndices = validateSourceIndices(q.sourceIndices, articles.length);
                const ck = claimAnchors ? normalizeClaimKey(q.claimKey, validClaimKeys, claimAnchors, idx) : null;
                const cmeta = ck && claimByKey ? claimByKey.get(ck) : null;
                const resolvedSourceUid = cmeta?.articleUid
                    || (sourceIndices?.[0] && articles[sourceIndices[0] - 1]?.uid)
                    || null;
                return {
                    id: `quiz_${validation.batchTs}_${idx}`,
                    type: 'multiple_choice',
                    questionType: VALID_QTYPES.includes(q.questionType) ? q.questionType : 'clinical_application',
                    question: String(q.question || ''),
                    options: Array.isArray(q.options) ? q.options : null,
                    correctAnswer: Number.isInteger(q.correctAnswer) ? (LETTERS[q.correctAnswer] || 'A') : String(q.correctAnswer || ''),
                    explanation: String(q.explanation || ''),
                    explanationDeep: q.explanationDeep ? String(q.explanationDeep) : null,
                    whyOthersWrong: q.whyOthersWrong ? String(q.whyOthersWrong) : null,
                    distractorRationale: normalizeDistractorRationale(q.distractorRationale),
                    visualExplanation: normalizeVisualExplanation(q.visualExplanation),
                    difficulty: effectiveDifficulty !== 'mixed' ? effectiveDifficulty : (['easy', 'medium', 'hard'].includes(q.difficulty) ? q.difficulty : 'medium'),
                    sourceArticle: q.sourceArticle || null,
                    sourceReference: q.sourceReference || null,
                    sourceArticleUid: resolvedSourceUid,
                    sourceIndices,
                    outlineNodeId: normalizeOutlineNodeId(q.outlineNodeId, validOutlineNodeIds, targetNodes, sourceIndices, idx),
                    topic: cleanTopic,
                    claimKey: ck,
                    claimDecisionId: cmeta?.claimDecisionId ?? null,
                    banditArmId: cmeta?._banditArmId || ck || null,
                    promptVariant,
                    validationStatus: validation.validationSummary.skipped ? 'validation_skipped' : 'llm_validated',
                    outlineLabel: cmeta ? String(cmeta.claimText || '').slice(0, 200) : null,
                    claimVerificationStatus: cmeta?.verificationStatus
                        ? capVerificationForContext(
                            capVerificationForManifest(capVerificationForLineage(cmeta.verificationStatus, lineage), manifest),
                            teachingObjects)
                        : null,
                    // Returned with the question so the attempt can carry the same lineage back.
                    evidenceSnapshotId: evidenceLineage.snapshotId,
                    evidenceLineageStatus: evidenceLineage.status,
                    evidenceManifestComplete: manifest.complete,
                };
            });

            // Phase 3: high-stakes Q types only from verified / guideline-supported claims.
            const droppedHighStakes = [];
            const questions = mappedQuestions.filter((q) => {
                const cmeta = q.claimKey && claimByKey ? claimByKey.get(q.claimKey) : null;
                const ok = claimEligibleForQuestionType(cmeta
                    ? { ...cmeta, verificationStatus: capVerificationForContext(capVerificationForManifest(
                        capVerificationForLineage(cmeta.verificationStatus, lineage), manifest), teachingObjects) }
                    : { verificationStatus: q.claimVerificationStatus }, q.questionType);
                if (!ok) {
                    droppedHighStakes.push({
                        questionType: q.questionType,
                        claimKey: q.claimKey,
                        verificationStatus: cmeta?.verificationStatus || q.claimVerificationStatus || null,
                    });
                }
                return ok;
            });

            if (questions.length === 0) {
                return response({
                    error: 'No high-stakes questions could be anchored to verified or guideline-supported claims. Generate stronger claims (synopsis with full text / guideline alignment) before quizzing.',
                    code: 'HIGH_STAKES_CLAIMS_UNAVAILABLE',
                    topic: cleanTopic,
                    dropped: droppedHighStakes,
                }, 422);
            }

            const responseBody = {
                questions,
                topic: cleanTopic,
                provider: usedProvider,
                model: quizModel,
                disclaimer: AI_DISCLAIMER,
                studyRunId: studyRun?.id || null,
                targetNodes,
                claimJobKey: resolvedClaimJobKey || undefined,
                promptVariant,
                validation: validation.validationSummary,
                claimAnchorMode,
                adaptiveClaimCount: claimAnchorMode.startsWith('adaptive_teaching_object') ? claimAnchors.length : undefined,
                evidenceAudit: buildEvidenceAudit(claimSourceJob, claimAnchors),
                evidenceLineage,
                evidenceManifest: publicManifest(manifest),
                effectiveDifficulty,
                abilityEstimate,
                droppedHighStakes: droppedHighStakes.length ? droppedHighStakes : undefined,
            };
            await persistQuizBatch(db, batchDescriptor, {
                topic: cleanTopic,
                responseBody,
                provider: usedProvider,
                model: quizModel,
                confidence: validation.validationSummary.skipped ? 0.5 : 0.8,
                evidenceLineage,
                manifestComplete: manifest.complete,
            }).catch((err) => log.warn({ err }, 'Failed to persist reusable quiz batch'));

            return response(responseBody);
        } catch (error) {
            log.error({ err: error }, 'Quiz generation error');
            return response({ error: 'Internal Server Error' }, 500);
        }
    }

    async function generateFromEvidence({ body, user = {}, sessionId = null, log = logger }) {
        const { topic, articles: requestedArticles = [], count = EVIDENCE_QUIZ_MIN, difficulty = 'mixed', evidenceSnapshotId = null, refresh = false } = body || {};
        const avoidQuestions = Array.isArray(body?.avoidQuestions)
            ? body.avoidQuestions.filter((q) => typeof q === 'string').slice(0, EVIDENCE_QUIZ_MAX)
            : [];
        if (!topic || typeof topic !== 'string' || topic.trim().length < 2) {
            return response({ error: 'topic is required' }, 400);
        }
        if (!Array.isArray(requestedArticles) || requestedArticles.length === 0) {
            return response({ error: 'At least one article is required' }, 400);
        }
        const evidence = await resolveGenerationEvidence(db, {
            snapshotId: evidenceSnapshotId,
            userId: user?.id || null,
            sessionId,
            articles: requestedArticles.slice(0, 5),
            reason: 'quiz_from_evidence',
        });
        if (evidence.lineage.status === 'invalid') {
            // The reason (not_found, forbidden, addition_not_trusted...) is what tells a stale snapshot from a bug.
            log.warn({ reason: evidence.lineage.reason || null, snapshotId: evidenceSnapshotId, articles: requestedArticles.length }, 'Evidence quiz refused: snapshot invalid');
            return response({ error: 'Search evidence is unavailable; run the search again.', code: 'EVIDENCE_SNAPSHOT_INVALID', reason: evidence.lineage.reason || null }, 409);
        }
        const articles = evidence.articles;
        const lineage = evidence.lineage;
        const evidenceLineage = publicLineage(lineage);

        const cleanTopic = topic.trim();
        // An evidence quiz is never smaller than the minimum, whatever the plan says, and can grow to the maximum on request.
        const planLimit = Math.min(Math.max(getLimit(user, 'quizQuestionsPerGeneration') || 0, EVIDENCE_QUIZ_MIN), EVIDENCE_QUIZ_MAX);
        const safeCount = Math.min(Math.max(parseInt(String(count), 10) || EVIDENCE_QUIZ_MIN, EVIDENCE_QUIZ_MIN), planLimit);
        const hydratedSources = await hydrateEvidenceArticles(db, articles.slice(0, 5));
        const evidenceArticles = hydratedSources.map((source) => source.article);

        // Questions written for anyone on these same papers are shared. Serve the ones this learner has
        // not answered, and only ask the model for what is missing.
        const sharedPoolKey = quizPool.poolKey(db, cleanTopic, evidenceArticles);
        const sharedPool = await quizPool.loadPool(db, sharedPoolKey);
        const seen = await quizPool.seenFingerprints(db, { userId: user?.id || null, topic: cleanTopic, shown: avoidQuestions });
        const poolUnseen = quizPool.unseenQuestions(sharedPool, seen);
        if (poolUnseen.length >= safeCount) {
            return response({
                questions: poolUnseen.slice(0, safeCount),
                topic: cleanTopic,
                provider: 'shared_quiz_pool',
                model: null,
                sharedPool: { served: safeCount, generated: 0 },
                disclaimer: AI_DISCLAIMER,
                evidenceLineage,
            });
        }
        const shortfall = safeCount - poolUnseen.length;
        // Ask for extra: cue, clinical-validation and evidence-trust filters each drop some, and the learner should still get the rest.
        const askCount = Math.min(shortfall + Math.ceil(shortfall * 0.4), EVIDENCE_QUIZ_MAX + 4);
        const promptAvoid = [...new Set([...avoidQuestions, ...sharedPool.map((q) => q.question)])];
        const availableSourceTrust = hydratedSources.map((source) => evidenceSourceTrust(source.trusted || {}));
        const hasHighStakesSource = availableSourceTrust.some((trust) => [
            'full_text_available', 'guideline_supported', 'source_verified', 'human_reviewed',
        ].includes(trust.verificationStatus));
        const guidelines = await db.getGuidelinesByTopic(cleanTopic, { limit: 3 })
            .catch((err) => { logger.warn({ err }, 'operation failed'); return []; });

        let userContext = null;
        if (user?.id) {
            userContext = await enrichLearnerContextForQuiz(db, {
                userId: user.id,
                topic: cleanTopic,
                claimLimit: 25,
                trajectoryLimit: 6,
                recentAttemptLimit: 20,
            });
        }

        const communityTopPicks = await db.getGlobalEngagedArticles?.(db.normalizeTopic(cleanTopic), 3)
            .catch((err) => { logger.warn({ err }, 'operation failed'); return []; }) || [];
        // Retired content stays readable but does not seed new clinical material.
        const teachingObjects = usableAsContext(await db.listTeachingObjectsForTopic(cleanTopic, { limit: 8, excludeRetired: true })
            .catch((err) => { logger.warn({ err }, 'operation failed'); return []; }));
        const teachingObjectContext = teachingObjectsToQuizContext(teachingObjects);
        // Everything the prompt will carry beyond the searched articles - guideline recommendations
        // and teaching-object text - is recorded as immutable versions BEFORE generation. A recording
        // failure is not a warning: it makes the manifest incomplete, which caps what the questions
        // may later claim about their provenance.
        const manifest = await recordGenerationInputs(db, {
            snapshotId: evidenceLineage.snapshotId,
            userId: user?.id || null,
            sessionId,
            guidelines,
            teachingObjects,
            teachingObjectContext,
            communityTopPicks,
            guidelineToEvidenceArticle,
            reason: 'quiz_generation_context',
        });
        const promptVariant = assignQuizPromptVariant(user?.id, cleanTopic);

        const prompt = buildQuizPrompt(
            cleanTopic,
            evidenceArticles,
            {
                count: askCount,
                difficulty,
                communityTopPicks,
                teachingObjectContext,
                promptVariant,
                avoidQuestions: promptAvoid,
                // Abstract-only evidence can safely support recall/pitfall items,
                // but not management, guideline, or trial-interpretation claims.
                allowedQuestionTypes: hasHighStakesSource ? undefined : ['recall', 'pitfall'],
            },
            guidelines,
            userContext
        );

        const { provider: selectedProvider, model: initialQuizModel } = resolveProvider({}, serverConfig);
        if (!selectedProvider) {
            return response({ error: 'No AI provider configured. Add ANTHROPIC_API_KEY or MISTRAL_API_KEY to .env' }, 503);
        }

        const batchDescriptor = buildQuizBatchDescriptor({
            db,
            topic: cleanTopic,
            flow: 'evidence',
            prompt,
            provider: selectedProvider,
            model: initialQuizModel,
            userId: user?.id || null,
        });
        // A pool that exists knows more than this learner's single stored batch, so it takes precedence.
        if (!refresh && sharedPool.length === 0) {
            const reusableBatch = await findReusableQuizBatch(db, batchDescriptor);
            if (reusableBatch) return response(reusableBatch);
        }

        const storedTopicFallback = async (warning) => {
            if (typeof serveColdStartMCQs !== 'function') return null;
            const storedQuestions = await serveColdStartMCQs(db, cleanTopic, safeCount, user?.id);
            if (!storedQuestions?.length) return null;
            return response({
                questions: storedQuestions,
                topic: cleanTopic,
                provider: 'stored_topic_cache',
                model: null,
                questionScope: 'topic',
                warning,
                disclaimer: AI_DISCLAIMER,
            });
        };

        try {
            // One generate -> validate -> map -> trust-filter pass. A returned `early` is a response to send as is.
            const runRound = async (askN, roundPrompt) => {
                let generated;
                try {
                    generated = await generateQuizQuestions(ai, {
                        prompt: roundPrompt,
                        provider: selectedProvider,
                        model: initialQuizModel,
                        usage: { operation: 'quiz', topic: cleanTopic, userId: user?.id || null },
                        // About 900 tokens a question with explanations and distractor rationale; the 4096 default truncates past four.
                        maxOutputTokens: Math.min(1200 + askN * 900, 24000),
                    });
                } catch (providerError) {
                    const snapshotBatch = await findReusableQuizBatchForSnapshot(
                        db,
                        batchDescriptor,
                        evidenceLineage.snapshotId,
                    );
                    if (snapshotBatch) {
                        log.warn({ err: providerError, topic: cleanTopic }, 'Live evidence quiz failed; replaying snapshot-matched quiz');
                        return { early: response(snapshotBatch) };
                    }
                    const stored = await storedTopicFallback(
                        'Fresh evidence-specific questions are unavailable, so these saved questions cover the same topic instead.',
                    );
                    if (stored) {
                        log.warn({ err: providerError, topic: cleanTopic }, 'Live evidence quiz failed; serving stored topic questions');
                        return { early: stored };
                    }
                    throw providerError;
                }
                const raw = generated.questions;
                const usedProvider = generated.usedProvider;
                const quizModel = generated.quizModel;

                if (!Array.isArray(raw)) {
                    return { early: response({ error: 'AI returned non-array quiz data. Please retry.' }, 502) };
                }

                const validation = await validateMcqBatch({
                    mcqValidator,
                    logger: log,
                    topic: cleanTopic,
                    normalizedTopic: db.normalizeTopic(cleanTopic),
                    raw,
                    provider: usedProvider,
                    model: quizModel,
                    articles: evidenceArticles,
                    guidelines,
                    promptVariant,
                    questionIdPrefix: 'quiz',
                });
                if (validation.error) {
                    // The reviewer failed (e.g. returned broken JSON): nothing from this round can be served, but the
                    // quiz carries on to the top-up and the saved-question fill instead of giving up on two stored items.
                    log.warn({ topic: cleanTopic, generated: raw.length }, 'Evidence quiz round discarded: clinical validation unavailable');
                    return {
                        trusted: [],
                        droppedHighStakes: [],
                        validation: { validationSummary: { reviewed: 0, rejected: 0, rejections: [], skipped: false, failed: true } },
                        usedProvider,
                        quizModel,
                    };
                }

                const mappedQuestions = validation.validatedRaw.map((q, idx) => {
                    const sourceIndices = validateSourceIndices(q.sourceIndices, evidenceArticles.length);
                    const sourceOffset = sourceIndices?.[0] ? sourceIndices[0] - 1 : -1;
                    const source = sourceOffset >= 0 ? hydratedSources[sourceOffset] : null;
                    const resolvedSourceUid = source?.article?.uid || null;
                    const claimKey = computeMcqClaimKey(q, 'evidence_quiz', cleanTopic);
                    const trust = evidenceSourceTrust(source?.trusted || {});
                    return {
                        id: `evq_${validation.batchTs}_${idx}`,
                        type: 'multiple_choice',
                        questionType: VALID_QTYPES.includes(q.questionType) ? q.questionType : 'clinical_application',
                        question: String(q.question || ''),
                        options: Array.isArray(q.options) ? q.options : null,
                        correctAnswer: Number.isInteger(q.correctAnswer) ? (LETTERS[q.correctAnswer] || 'A') : String(q.correctAnswer || ''),
                        explanation: String(q.explanation || ''),
                        explanationDeep: q.explanationDeep ? String(q.explanationDeep) : null,
                        whyOthersWrong: q.whyOthersWrong ? String(q.whyOthersWrong) : null,
                        distractorRationale: normalizeDistractorRationale(q.distractorRationale),
                        visualExplanation: normalizeVisualExplanation(q.visualExplanation),
                        difficulty: difficulty !== 'mixed' ? difficulty : (['easy', 'medium', 'hard'].includes(q.difficulty) ? q.difficulty : 'medium'),
                        sourceArticle: q.sourceArticle || null,
                        sourceReference: q.sourceReference || null,
                        sourceArticleUid: resolvedSourceUid,
                        sourceIndices,
                        outlineNodeId: null,
                        topic: cleanTopic,
                        claimKey,
                        promptVariant,
                        validationStatus: validation.validationSummary.skipped ? 'validation_skipped' : 'llm_validated',
                        claimVerificationStatus: capVerificationForContext(capVerificationForManifest(
                            capVerificationForLineage(trust.verificationStatus, lineage), manifest,
                        ), teachingObjects),
                        claimReviewState: trust.reviewState,
                        evidenceSnapshotId: evidenceLineage.snapshotId,
                        evidenceLineageStatus: evidenceLineage.status,
                        evidenceManifestComplete: manifest.complete,
                    };
                });

                const { questions: trusted, droppedHighStakes } = filterQuestionsByEvidenceTrust(mappedQuestions);
                // Unvalidated questions (reviewer unavailable) are for this learner only, never for the pool.
                if (!validation.validationSummary.skipped) {
                    await quizPool.addToPool(db, sharedPoolKey, {
                        topic: cleanTopic,
                        questions: trusted,
                        provider: usedProvider,
                        model: quizModel,
                        confidence: 0.8,
                        evidenceLineage,
                        manifestComplete: manifest.complete,
                    }).catch((err) => log.warn({ err }, 'Failed to add to shared quiz pool'));
                }
                return { trusted, droppedHighStakes, validation, usedProvider, quizModel };
            };

            const poolFingerprints = new Set(poolUnseen.map((p) => quizPool.questionFingerprint(p.question)));
            // Questions this learner has not seen and the pool is not already serving, each once, with the pool's stable id.
            const newToLearner = (round) => {
                const out = [];
                for (const q of round.trusted) {
                    const fingerprint = quizPool.questionFingerprint(q.question);
                    if (!fingerprint || seen.has(fingerprint) || poolFingerprints.has(fingerprint)) continue;
                    poolFingerprints.add(fingerprint);
                    out.push(round.validation.validationSummary.skipped ? q : quizPool.asPoolQuestion(q));
                }
                return out;
            };

            const first = await runRound(askCount, prompt);
            if (first.early) return first.early;
            const { validation, usedProvider, quizModel } = first;
            let droppedHighStakes = first.droppedHighStakes;
            let freshQuestions = newToLearner(first);

            // The answer-length, validation and trust filters can leave fewer than asked for. Top up once for the
            // gap rather than hand back a two-question quiz.
            const stillNeeded = safeCount - poolUnseen.length - freshQuestions.length;
            if (stillNeeded > 0) {
                log.warn({ topic: cleanTopic, wanted: safeCount, have: poolUnseen.length + freshQuestions.length }, 'Evidence quiz short after filtering; generating a top-up');
                const topUpCount = Math.min(stillNeeded * 2 + 1, EVIDENCE_QUIZ_MAX + 4);
                const topUpPrompt = `${buildQuizPrompt(
                    cleanTopic,
                    evidenceArticles,
                    {
                        count: topUpCount,
                        difficulty,
                        communityTopPicks,
                        teachingObjectContext,
                        promptVariant,
                        avoidQuestions: [...promptAvoid, ...first.trusted.map((q) => q.question)],
                        allowedQuestionTypes: hasHighStakesSource ? undefined : ['recall', 'pitfall'],
                    },
                    guidelines,
                    userContext,
                )}\n\nIMPORTANT: an earlier attempt was rejected because the correct option was the longest in most questions. Write the correct option shorter than at least one wrong option in every question, and keep all four options close to the same length.`;
                try {
                    const second = await runRound(topUpCount, topUpPrompt);
                    if (!second.early) {
                        freshQuestions = [...freshQuestions, ...newToLearner(second)];
                        droppedHighStakes = [...droppedHighStakes, ...second.droppedHighStakes];
                    }
                } catch (err) {
                    log.warn({ err, topic: cleanTopic }, 'Evidence quiz top-up failed; serving what was generated');
                }
            }
            const questions = [...poolUnseen, ...freshQuestions].slice(0, safeCount);

            // Minimum per quiz: if live generation still fell short, fill the remaining places from the topic's saved,
            // validated questions (guideline and topic MCQs) the learner has not seen, and say so.
            let toppedUpFromStore = 0;
            if (questions.length < safeCount && typeof serveColdStartMCQs === 'function') {
                const stored = await serveColdStartMCQs(db, cleanTopic, safeCount * 3, user?.id).catch(() => null) || [];
                const have = new Set(questions.map((q) => quizPool.questionFingerprint(q.question)));
                for (const q of stored) {
                    if (questions.length >= safeCount) break;
                    const fingerprint = quizPool.questionFingerprint(q.question);
                    if (!fingerprint || have.has(fingerprint) || seen.has(fingerprint)) continue;
                    have.add(fingerprint);
                    questions.push(q);
                    toppedUpFromStore += 1;
                }
            }
            log.info({
                topic: cleanTopic,
                wanted: safeCount,
                fromPool: Math.min(poolUnseen.length, safeCount),
                generated: freshQuestions.length,
                fromStore: toppedUpFromStore,
                served: questions.length,
            }, 'Evidence quiz assembled');

            if (questions.length === 0) {
                const stored = await storedTopicFallback(
                    'The selected evidence only supports lower-certainty learning points, so these saved questions cover the same topic instead.',
                );
                if (stored) return stored;
                return response({
                    error: 'No questions could be safely anchored to the selected evidence. Add indexed full text or choose lower-stakes recall questions.',
                    code: 'HIGH_STAKES_CLAIMS_UNAVAILABLE',
                    topic: cleanTopic,
                    dropped: droppedHighStakes,
                }, 422);
            }

            const responseBody = {
                questions,
                topic: cleanTopic,
                provider: usedProvider,
                model: quizModel,
                promptVariant,
                validation: validation.validationSummary,
                disclaimer: AI_DISCLAIMER,
                evidenceLineage,
                evidenceManifest: publicManifest(manifest),
                droppedHighStakes: droppedHighStakes.length ? droppedHighStakes : undefined,
                sharedPool: {
                    served: Math.min(poolUnseen.length, questions.length),
                    generated: freshQuestions.length,
                    fromStore: toppedUpFromStore,
                },
                questionScope: toppedUpFromStore === questions.length ? 'topic' : 'evidence',
                warning: toppedUpFromStore === questions.length
                    ? 'Fresh evidence-specific questions could not be checked this time, so these are saved questions on the same topic.'
                    : toppedUpFromStore > 0
                        ? `${toppedUpFromStore} of these questions come from saved questions on this topic, not from the papers in this search.`
                        : undefined,
            };
            await persistQuizBatch(db, batchDescriptor, {
                topic: cleanTopic,
                responseBody,
                provider: usedProvider,
                model: quizModel,
                confidence: validation.validationSummary.skipped ? 0.5 : 0.8,
                evidenceLineage,
                manifestComplete: manifest.complete,
            }).catch((err) => log.warn({ err }, 'Failed to persist reusable evidence quiz batch'));

            return response(responseBody);
        } catch (error) {
            log.error({ err: error }, 'Quiz-from-evidence error');
            return quizGenerationErrorResponse(error);
        }
    }

    return { generateQuiz, generateFromEvidence };
}

module.exports = {
    createQuizGenerationService,
    normalizeDistractorRationale,
    evidenceSourceTrust,
    hydrateEvidenceArticles,
    filterQuestionsByEvidenceTrust,
    quizGenerationErrorResponse,
};
