'use strict';

const {
    isGuideline,
    isRCT,
    getCitationCount,
    hasCitationData,
} = require('../evidenceBouquet/articleClassifiers');
const {
    isOffTopic,
    queryMatchScore,
    queryAliasMatchScore,
    matchesPopulationFilter,
} = require('../evidenceBouquet/queryRelevance');
const {
    originalConditionTerms,
    articleMatchesConditionTerm,
    namesOppositeSubject,
} = require('../../utils/conditionQuery');

const EVIDENCE_LANES = Object.freeze(['guidelines', 'meta_analyses', 'landmark_trials', 'reviews', 'supporting']);
const { rankLaneV2 } = require('./laneScoring');

const SEMANTIC_RESCUE_CAP = 2;

/**
 * One reading order for every query, so a clinician always finds things in the same place:
 * guidelines, meta-analyses, landmark trials, review articles, other literature.
 */
const LANE_ORDER_BY_INTENT = Object.freeze(Object.fromEntries(
    ['guideline', 'therapeutic', 'diagnostic', 'prognostic', 'epidemiological', 'mechanistic', 'general']
        .map((intent) => [intent, EVIDENCE_LANES]),
));

function laneOrderForIntent(intent) {
    return LANE_ORDER_BY_INTENT[intent] || LANE_ORDER_BY_INTENT.general;
}

const LANE_LABELS = Object.freeze({
    guidelines: 'Guidelines',
    landmark_trials: 'Landmark trials',
    meta_analyses: 'Meta-analyses and systematic reviews',
    reviews: 'Review articles',
    supporting: 'Other literature',
});

const EMPTY_LANE_COPY = Object.freeze({
    guidelines: 'No verified current guideline is registered for this scope.',
    landmark_trials: 'No defining trial is recorded for this topic.',
    meta_analyses: 'No eligible systematic review or meta-analysis was found.',
    reviews: 'No eligible review article was found.',
    supporting: 'No additional eligible evidence was found.',
});

function pubtypesOf(article) {
    return (Array.isArray(article?.pubtype) ? article.pubtype : []).map((p) => String(p || '').toLowerCase());
}

function isSystematicReviewOrMetaAnalysis(article) {
    const types = pubtypesOf(article);
    if (types.some((p) => p.includes('systematic review') || p.includes('meta-analysis') || p.includes('meta analysis'))) {
        return true;
    }
    const title = String(article?.title || '').toLowerCase();
    if (/\bsystematic review\b|\bmeta-analys[ie]s\b/.test(title)) return true;
    return (article?._ebmScore ?? 0) >= 7 && !isRCT(article);
}

function isReviewArticle(article) {
    if (pubtypesOf(article).some((p) => p === 'review' || p === 'review-article')) return true;
    return /\breview\b/i.test(String(article?.title || ''));
}

function publicationYear(article) {
    return Number(String(article?.year || article?.pubdate || '').slice(0, 4)) || 0;
}

/**
 * Landmark = curated pin, or an RCT in the top citation quintile of this
 * result set. Missing citation data is not a global citation count of zero:
 * those RCTs stay out of the landmark lane until a pin or within-topic count exists.
 */
function landmarkCitationCutoff(articles = []) {
    const cited = (Array.isArray(articles) ? articles : [])
        .filter((article) => isRCT(article) && !isGuideline(article) && hasCitationData(article))
        .map((article) => getCitationCount(article))
        .filter((n) => n > 0)
        .sort((a, b) => a - b);
    if (cited.length < 3) return Number.POSITIVE_INFINITY;
    return cited[Math.floor((cited.length - 1) * 0.8)];
}

function classifyEvidenceLane(article, { landmarkCutoff = Number.POSITIVE_INFINITY } = {}) {
    if (isGuideline(article)) return 'guidelines';
    if (article?._pinnedLandmark) return 'landmark_trials';
    if (isRCT(article) && hasCitationData(article) && getCitationCount(article) >= landmarkCutoff) {
        return 'landmark_trials';
    }
    if (isSystematicReviewOrMetaAnalysis(article)) return 'meta_analyses';
    if (isReviewArticle(article)) return 'reviews';
    return 'supporting';
}

function meshTitleCorroboration(article, queryMeshTerms = []) {
    const title = String(article?.title || '').toLowerCase();
    return (Array.isArray(queryMeshTerms) ? queryMeshTerms : []).some((term) => {
        const phrase = String(term || '').toLowerCase().trim();
        return phrase.length >= 4 && title.includes(phrase);
    });
}

// Words that name an organ, a timescale or a generic disease class. They are shared across many
// conditions, so on their own they do not show that a pinned landmark is about the queried condition.
const NON_DISTINCTIVE_CONDITION_TERMS = new Set([
    'acute', 'chronic', 'severe', 'mild', 'moderate', 'early', 'late', 'primary', 'secondary', 'recurrent',
    'adult', 'adults', 'pediatric', 'paediatric', 'neonatal', 'elderly', 'management', 'treatment', 'therapy',
    'prevention', 'diagnosis', 'disease', 'disorder', 'syndrome', 'failure', 'injury', 'infection', 'infections',
    'cancer', 'tumor', 'tumour', 'pain', 'kidney', 'renal', 'heart', 'cardiac', 'lung', 'lungs', 'pulmonary',
    'liver', 'hepatic', 'blood', 'coronary', 'artery', 'arterial', 'vascular', 'brain', 'cerebral', 'bone',
    'skin', 'gastrointestinal', 'respiratory', 'type',
]);

function evaluateEligibility(article, { query, queryMeshTerms = [], queryAliases = [] } = {}) {
    if (article?._retraction?.isRetracted) {
        return { eligible: false, route: null, rejectionReason: 'retracted' };
    }
    // Before the pin and alias routes: a famous trial in the opposite patients is still the wrong answer.
    if (namesOppositeSubject(article?.title, query)) {
        return { eligible: false, route: null, rejectionReason: 'opposite_subject' };
    }
    if (!matchesPopulationFilter(article, query)) {
        return { eligible: false, route: null, rejectionReason: 'population_mismatch' };
    }
    // Curated pins (trial PMIDs fetched directly) should still be on-topic.
    // Allow them to bypass brittle year/PICO wording filters, but require topicality
    // via either a high-signal trial alias hit or passing the off-topic check.
    if (article?._pinnedLandmark) {
        const aliasHit = queryAliasMatchScore(article, queryAliases) > 0;
        const off = isOffTopic(article, query, { queryMeshTerms });
        if (aliasHit || !off) {
            return { eligible: true, route: 'curated_landmark', rejectionReason: null };
        }
        // Weaker fallback for historic-title landmarks: accept if a DISTINCTIVE condition term
        // from the query appears in title/abstract. Organ and modifier words ("acute", "kidney",
        // "heart", "failure") are shared by many conditions, so they cannot rescue a pin on their
        // own: an "acute kidney injury" query must not pull in EMPA-KIDNEY (chronic kidney disease)
        // or IMPROVE-IT (acute coronary syndrome) from other flagship topics.
        const terms = originalConditionTerms(query);
        const distinctive = terms.filter((t) => !NON_DISTINCTIVE_CONDITION_TERMS.has(String(t).toLowerCase()));
        const text = `${String(article.title || '')} ${String(article.abstract || '')}`.toLowerCase();
        const anyExpandedHit = distinctive.some((t) => articleMatchesConditionTerm(text, t, { companionTerms: terms }));
        if (anyExpandedHit) {
            return { eligible: true, route: 'curated_landmark', rejectionReason: null };
        }
        return { eligible: false, route: null, rejectionReason: 'off_topic_pinned' };
    }
    if (article?._fromTopicEvidenceMemory) {
        // Durable topic memory must also be topically relevant to the current query.
        // Accept if it passes the off-topic check (or matches a high-signal alias).
        const aliasHit = queryAliasMatchScore(article, queryAliases) > 0;
        const off = isOffTopic(article, query, { queryMeshTerms });
        if (aliasHit || !off) {
            return { eligible: true, route: 'verified_topic_link', rejectionReason: null };
        }
        return { eligible: false, route: null, rejectionReason: 'off_topic_memory' };
    }
    if (article?._guidelineRegistryMatch) {
        return { eligible: true, route: 'registry', rejectionReason: null };
    }
    if (queryAliasMatchScore(article, queryAliases) > 0) {
        return { eligible: true, route: 'trial_alias', rejectionReason: null };
    }
    const meshTerms = Array.isArray(queryMeshTerms) ? queryMeshTerms : [];
    const offWithoutMesh = isOffTopic(article, query, { queryMeshTerms: [] });
    if (!offWithoutMesh) {
        return { eligible: true, route: 'concept', rejectionReason: null };
    }
    if (meshTerms.length > 0 && meshTitleCorroboration(article, meshTerms)) {
        return { eligible: true, route: 'semantic_rescue', rejectionReason: null };
    }
    return { eligible: false, route: null, rejectionReason: 'off_topic' };
}

function articleUid(article) {
    return String(article?.uid || article?.pmid || '').trim();
}

function capSemanticRescue(articles = [], max = SEMANTIC_RESCUE_CAP) {
    let kept = 0;
    return (Array.isArray(articles) ? articles : []).filter((article) => {
        if (article?._eligibilityRoute !== 'semantic_rescue') return true;
        kept += 1;
        return kept <= max;
    });
}

function buildSearchPack(articles = [], { intent = 'general' } = {}) {
    const displayOrder = laneOrderForIntent(intent);
    const lanes = {};
    for (const key of EVIDENCE_LANES) {
        lanes[key] = {
            key,
            label: LANE_LABELS[key],
            count: 0,
            uids: [],
            emptyState: EMPTY_LANE_COPY[key],
        };
    }
    for (const article of Array.isArray(articles) ? articles : []) {
        const lane = EVIDENCE_LANES.includes(article?._evidenceLane)
            ? article._evidenceLane
            : classifyEvidenceLane(article);
        const bucket = lanes[lane];
        bucket.count += 1;
        const uid = articleUid(article);
        if (uid) bucket.uids.push(uid);
    }
    const primaryLane = displayOrder.find((key) => lanes[key].count > 0) || null;
    const missingBefore = [];
    for (const key of displayOrder) {
        if (key === primaryLane) break;
        if (lanes[key].count === 0) missingBefore.push(EMPTY_LANE_COPY[key]);
    }
    let cascadeNote;
    if (!primaryLane) {
        cascadeNote = 'No eligible evidence for this condition.';
    } else if (missingBefore.length === 0) {
        cascadeNote = `${LANE_LABELS[primaryLane]} first for this query.`;
    } else {
        cascadeNote = `${missingBefore.join(' ')} ${LANE_LABELS[primaryLane]} next.`;
    }
    return { primaryLane, cascadeNote, lanes, displayOrder };
}

function annotateEvidenceMetadata(articles, ctx = {}) {
    const list = Array.isArray(articles) ? articles : [];
    const landmarkCutoff = ctx.landmarkCutoff ?? landmarkCitationCutoff(list);
    const annotated = list.map((article) => {
        const eligibility = article._eligibilityRoute
            ? { route: article._eligibilityRoute }
            : evaluateEligibility(article, ctx);
        return {
            ...article,
            _eligibilityRoute: eligibility.route || article._eligibilityRoute || null,
            _evidenceLane: classifyEvidenceLane(article, { landmarkCutoff }),
        };
    });
    return capSemanticRescue(annotated);
}

function scoreArticleInLane(article, lane) {
    const rank = Number(article?._evidenceRank) || 9999;
    const inverted = 10000 - rank;
    const year = Number(article?.year || article?.pubdate) || 0;
    const boost = Number(article?._learningBoost || 0);
    const learningBonus = Number.isFinite(boost) && boost !== 0 ? Math.max(-100, Math.min(60, boost * 20)) : 0;
    if (lane === 'guidelines') {
        let score = inverted + learningBonus;
        if (article?._guidelineRegistryMatch) score += 80;
        if (year >= 2020) score += 12;
        else if (year >= 2015) score += 4;
        return score;
    }
    if (lane === 'landmark_trials') {
        let score = inverted + learningBonus;
        if (article?._pinnedLandmark) score += 60;
        if (isRCT(article)) score += 8;
        return score;
    }
    if (lane === 'meta_analyses' || lane === 'reviews') {
        let score = inverted + learningBonus;
        if (year >= 2020) score += 10;
        return score;
    }
    return inverted + learningBonus;
}

function orderArticlesByEvidenceRank(articles) {
    return [...(Array.isArray(articles) ? articles : [])].sort((a, b) => {
        const ea = Number(a?._evidenceRank) || 9999;
        const eb = Number(b?._evidenceRank) || 9999;
        return ea - eb;
    });
}

/**
 * LANE_RANKING selects the within-lane scorer:
 *   v1      the original score: global evidence rank plus fixed bonuses (default)
 *   shadow  serve v1, compute v2 alongside and attach it as _laneShadow so the two can be compared
 *   v2      serve the lane-specific scorer in laneScoring.js
 * v2 is not the default because its effect on relevance has to be measured on independently labelled
 * held-out cases first (npm run eval:heldout compares them).
 */
function laneRankingMode(env = process.env) {
    const mode = String(env.LANE_RANKING || 'v1').toLowerCase();
    return mode === 'v2' || mode === 'shadow' ? mode : 'v1';
}

/**
 * Compare v2 to what was served for one lane: how far each article moves, and how many change place.
 * Reported in telemetry, never used to change the served order.
 */
function laneShadowSummary(articles = []) {
    const shadowed = (Array.isArray(articles) ? articles : []).filter((a) => a?._laneShadow);
    if (!shadowed.length) return null;
    const moved = shadowed.filter((a) => a._laneShadow.rankDelta !== 0);
    return {
        compared: shadowed.length,
        moved: moved.length,
        maxDisplacement: Math.max(0, ...shadowed.map((a) => Math.abs(a._laneShadow.rankDelta))),
        topChanged: EVIDENCE_LANES.filter((lane) => {
            const inLane = shadowed.filter((a) => a._evidenceLane === lane);
            return inLane.some((a) => a._laneShadow.servedRank === 1 && a._laneShadow.v2Rank !== 1);
        }),
    };
}

/** Rank independently inside each lane with lane-specific scores, then concatenate in intent order. */
/** 0 on the exact question, 1 on most of it, 2 only loosely related. */
function specificityTier(article, query) {
    if (!query) return 0;
    const match = Math.max(queryMatchScore(article, query), article?._pinnedLandmark ? 0.55 : 0);
    if (match >= 0.8) return 0;
    return match >= 0.55 ? 1 : 2;
}

/** How many of a group show ahead of the landmark trials when a search has trials. */
const CAP_BEFORE_TRIALS = Object.freeze({ guidelines: 4, meta_analyses: 4 });

/**
 * A long run of guidelines and meta-analyses pushed the defining trials off the first screen. When there are trials,
 * keep the first few of each ahead of them and place the rest straight after, marked as overflow. Nothing is dropped.
 */
function orderWithTrialsInReach(ranked, order) {
    const hasTrials = (ranked.landmark_trials || []).length > 0;
    const overflow = [];
    const out = [];
    for (const key of order) {
        const cap = hasTrials ? CAP_BEFORE_TRIALS[key] : undefined;
        const rows = ranked[key] || [];
        out.push(...(cap ? rows.slice(0, cap) : rows));
        if (cap) overflow.push(...rows.slice(cap).map((article) => ({ ...article, _laneOverflow: true })));
        if (key === 'landmark_trials') out.push(...overflow.splice(0));
    }
    return out;
}

function rankArticlesWithinLanes(articles = [], { intent = 'general', laneRanking = laneRankingMode(), queryContext = {} } = {}) {
    const groups = Object.fromEntries(EVIDENCE_LANES.map((key) => [key, []]));
    for (const article of Array.isArray(articles) ? articles : []) {
        const lane = groups[article?._evidenceLane] ? article._evidenceLane : 'supporting';
        groups[lane].push(article);
    }
    const byLane = {};
    const order = laneOrderForIntent(intent);
    for (const key of order) {
        if (laneRanking === 'v2') {
            byLane[key] = rankLaneV2(groups[key], key, queryContext);
            continue;
        }
        const ranked = groups[key]
            .map((article) => ({ article, score: scoreArticleInLane(article, key), tier: specificityTier(article, queryContext.query) }))
            // Papers on the exact question first, newest first among them; the lane score only separates the same year.
            .sort((a, b) => Number(Boolean(b.article._topicLinkMatch)) - Number(Boolean(a.article._topicLinkMatch))
                || a.tier - b.tier
                || publicationYear(b.article) - publicationYear(a.article)
                || b.score - a.score
                || (Number(a.article._evidenceRank) || 9999) - (Number(b.article._evidenceRank) || 9999))
            .map(({ article, score }) => ({ ...article, _laneScore: score }));
        if (laneRanking === 'shadow') {
            const v2 = rankLaneV2(groups[key], key, queryContext);
            const v2Rank = new Map(v2.map((a, i) => [articleUid(a) || `#${i}`, { rank: i + 1, score: a._laneScore, trace: a._laneTrace }]));
            ranked.forEach((article, i) => {
                const other = v2Rank.get(articleUid(article));
                if (other) article._laneShadow = { servedRank: i + 1, v2Rank: other.rank, rankDelta: other.rank - (i + 1), v2Score: other.score, trace: other.trace };
            });
        }
        byLane[key] = ranked;
    }
    return orderWithTrialsInReach(byLane, order);
}

module.exports = {
    EVIDENCE_LANES,
    LANE_LABELS,
    EMPTY_LANE_COPY,
    SEMANTIC_RESCUE_CAP,
    LANE_ORDER_BY_INTENT,
    classifyEvidenceLane,
    landmarkCitationCutoff,
    evaluateEligibility,
    buildSearchPack,
    annotateEvidenceMetadata,
    orderArticlesByEvidenceRank,
    rankArticlesWithinLanes,
    laneRankingMode,
    laneShadowSummary,
    laneOrderForIntent,
    scoreArticleInLane,
    capSemanticRescue,
    isSystematicReviewOrMetaAnalysis,
};
