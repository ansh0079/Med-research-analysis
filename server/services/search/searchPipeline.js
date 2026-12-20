/**
 * Unified search fetch → filter → bouquet rank → personalization pipeline.
 */

const {
    buildEvidenceBouquet,
    classifyQueryIntent,
    intentToPreferredArchetypes,
    getCitationCount,
    hasCitationData,
    getYear,
    isPreclinical,
    isGroundbreakingBasicScience,
    isPredatoryJournal,
    MECHANISM_QUERY_PATTERNS,
} = require('../evidenceBouquetService');
const { fetchUnifiedEvidence, collapseNearDuplicateTitles, decomposePico } = require('../unifiedEvidenceSearch');
const { recordSearchLatency } = require('../ops/observabilityMetrics');
const { sanitizeArticleOutput } = require('../../utils/articles');
const { registryArticlesForQuery, mergeRegistryArticles } = require('../registry/guidelineRegistryService');
const logger = require('../../config/logger');
const { createAiService, getSharedAiService } = require('../aiService');
const { rerankArticlesByPico, selectTopRerankedArticles } = require('../articleReranker');
const {
    applySearchLearningBoost,
    buildSearchLearningContext,
    publicLearningContext,
} = require('../searchLearningService');
const { annotateArticlesWithRankingTraces } = require('../searchRankingTrace');
const { prioritizeTitleAnchoredResults } = require('../evidenceBouquet/queryRelevance');
const { linkedArticlesForQuery, mergeLinkedArticles } = require('./topicLinkResults');
const { withSpan, annotateActiveSpan } = require('../../utils/tracing');
const {
    evaluateEligibility,
    annotateEvidenceMetadata,
    buildSearchPack,
    orderArticlesByEvidenceRank,
    rankArticlesWithinLanes,
    laneShadowSummary,
} = require('./evidenceLanes');
const { buildQueryRepresentation } = require('./queryRepresentation');
const { persistSearchEvidenceSnapshot } = require('./searchEvidenceSnapshot');

const STRICT_PUB_TYPES = new Set([
    'systematic review', 'meta-analysis', 'meta analysis',
    'randomized controlled trial', 'randomised controlled trial',
    'clinical trial', 'practice guideline', 'guideline',
]);

function candidateFetchLimit(returnLimit) {
    const n = Number.parseInt(String(returnLimit), 10);
    const safe = Number.isFinite(n) && n > 0 ? n : 20;
    return Math.max(safe, Math.min(50, Math.max(20, safe * 5)));
}

function parsePreviousQueries(raw) {
    if (!raw) return [];
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(parsed) ? parsed.map(String).filter(Boolean).slice(-5) : [];
    } catch {
        return [];
    }
}

function parseParsedStudyTypes(raw) {
    if (!raw) return [];
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
    } catch {
        return [];
    }
}

function parseParsedYearFilters(raw) {
    if (!raw) return [];
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(parsed)
            ? parsed.map(String).filter((v) => /^\d{4}:\d{4}\[PDAT\]$/i.test(v)).slice(0, 2)
            : [];
    } catch {
        return [];
    }
}

const QUERY_STUDY_TYPE_PATTERNS = [
    [/randomi[sz]ed controlled trial|rct\b/i, '"Randomized Controlled Trial"[Publication Type]'],
    [/systematic review/i, '"Systematic Review"[Publication Type]'],
    [/meta[- ]analysis/i, '"Meta-Analysis"[Publication Type]'],
    [/clinical trial/i, '"Clinical Trial"[Publication Type]'],
    [/practice guideline|guideline/i, '"Practice Guideline"[Publication Type]'],
    [/cohort/i, '"Cohort Studies"[MeSH Terms]'],
    [/case[- ]control/i, '"Case-Control Studies"[MeSH Terms]'],
    [/cross[- ]sectional/i, '"Cross-Sectional Studies"[MeSH Terms]'],
];

function inferServerQueryHints(query) {
    const text = String(query || '');
    const studyTypes = [];
    for (const [pattern, clause] of QUERY_STUDY_TYPE_PATTERNS) {
        if (pattern.test(text) && !studyTypes.includes(clause)) studyTypes.push(clause);
    }
    const yearFilters = [];
    const yearRangeMatch = text.match(/\b((?:19|20)\d{2})\s*[-–]\s*((?:19|20)\d{2})\b/);
    if (yearRangeMatch) yearFilters.push(`${yearRangeMatch[1]}:${yearRangeMatch[2]}[PDAT]`);
    return { studyTypes, yearFilters };
}

function parseSearchRequestQuery(req) {
    const previousQueries = parsePreviousQueries(req.query?.previousQueries);
    const serverHints = inferServerQueryHints(req.query?.q || req.query?.query || '');
    const parsedStudyTypes = [
        ...serverHints.studyTypes,
        ...parseParsedStudyTypes(req.query?.parsedStudyTypes),
    ].filter((value, index, arr) => arr.indexOf(value) === index);
    const parsedYearFilters = [
        ...serverHints.yearFilters,
        ...parseParsedYearFilters(req.query?.parsedYearFilters),
    ].filter((value, index, arr) => arr.indexOf(value) === index).slice(0, 2);
    const intelligenceMode = req.query?.intelligence === 'async' ? 'async' : 'sync';
    return { previousQueries, parsedStudyTypes, parsedYearFilters, intelligenceMode };
}

function yearInFilters(article, yearFilters = []) {
    if (!Array.isArray(yearFilters) || yearFilters.length === 0) return true;
    const year = getYear(article);
    if (!year) return true;
    return yearFilters.some((filter) => {
        const match = String(filter).match(/^(\d{4}):(\d{4})\[PDAT\]$/i);
        if (!match) return true;
        const start = parseInt(match[1], 10);
        const end = parseInt(match[2], 10);
        return year >= Math.min(start, end) && year <= Math.max(start, end);
    });
}

/**
 * Post-retrieval study-type filter for non-PubMed sources.
 *
 * PubMed results are already query-filtered (e.g. "Practice Guideline"[Publication Type]).
 * Semantic Scholar and OpenAlex return all publication types, so we drop articles that
 * clearly don't match the requested type to avoid polluting guideline / RCT searches.
 *
 * The match is intentionally lenient (title/abstract keyword OR pubtype tag) so that
 * well-known articles without clean metadata are not accidentally dropped.
 */
const STUDY_TYPE_MATCH_RULES = {
    'practice guideline': {
        ssTypes: [],
        keywords: ['guideline', 'guidance', 'recommendation', 'consensus statement', 'clinical practice guideline'],
    },
    'randomized controlled trial': {
        ssTypes: ['clinicaltrial'],
        keywords: ['randomized', 'randomised', 'rct'],
    },
    'systematic review': {
        ssTypes: [],
        ssTypesWithKeyword: ['review'], // pubtype "Review" + "systematic" in title
        keywords: ['systematic review', 'systematic literature review'],
    },
    'meta-analysis': {
        ssTypes: ['metaanalysis'],
        keywords: ['meta-analysis', 'meta analysis', 'metaanalysis'],
    },
    'clinical trial': {
        ssTypes: ['clinicaltrial', 'studyregistration'],
        keywords: ['clinical trial'],
    },
};

function extractClauseKey(clause) {
    // '"Practice Guideline"[Publication Type]' → 'practice guideline'
    const m = String(clause).match(/^"?([^"[]+)"?\[/);
    return m ? m[1].toLowerCase().trim() : null;
}

function articleMatchesStudyTypeKey(article, key) {
    const rules = STUDY_TYPE_MATCH_RULES[key];
    if (!rules) return true; // unknown key — don't filter

    const pubtypesRaw = Array.isArray(article.pubtype) ? article.pubtype : [];
    const pubtypes = pubtypesRaw.map((t) => String(t).toLowerCase().replace(/[\s-]/g, ''));
    const title = String(article.title || '').toLowerCase();
    const abst = String(article.abstract || '').toLowerCase();
    const text = `${title} ${abst}`;

    // Check direct SS pubtype match
    if ((rules.ssTypes || []).some((st) => pubtypes.includes(st.toLowerCase().replace(/[\s-]/g, '')))) {
        return true;
    }

    // Systematic review: SS "Review" pubtype + "systematic" in title/abstract
    if (rules.ssTypesWithKeyword) {
        const hasBaseType = rules.ssTypesWithKeyword.some((st) =>
            pubtypes.includes(st.toLowerCase().replace(/[\s-]/g, ''))
        );
        if (hasBaseType && text.includes('systematic')) return true;
    }

    // Keyword match in title or abstract
    return (rules.keywords || []).some((kw) => text.includes(kw));
}

function filterByStudyType(articles, parsedStudyTypes, { trustPubmedQueryFilter = true } = {}) {
    if (!Array.isArray(parsedStudyTypes) || parsedStudyTypes.length === 0) return articles;

    const clauseKeys = parsedStudyTypes
        .map(extractClauseKey)
        .filter(Boolean);

    if (clauseKeys.length === 0) return articles;

    return articles.filter((article) => {
        // PubMed articles are already pre-filtered at the query level — always keep
        if (trustPubmedQueryFilter && article._source === 'pubmed') return true;
        // For all other sources, keep if the article matches any of the requested types
        return clauseKeys.some((key) => articleMatchesStudyTypeKey(article, key));
    });
}

const PICO_STOPWORDS = new Set([
    'the', 'and', 'or', 'with', 'without', 'versus', 'vs', 'compared', 'comparison',
    'control', 'placebo', 'standard', 'usual', 'care', 'therapy', 'treatment',
    'intervention', 'patients', 'adults', 'children', 'outcome', 'outcomes',
]);

function normalizePicoTerms(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^\w\s/-]/g, ' ')
        .split(/\s+(?:or|and|versus|vs|compared with|against)\s+|\s*[,;/]\s*/)
        .flatMap((part) => {
            const phrase = part.replace(/\s+/g, ' ').trim();
            const tokens = phrase.split(/\s+/).filter((t) => t.length > 2 && !PICO_STOPWORDS.has(t));
            return [
                phrase.length >= 4 ? phrase : '',
                ...tokens.filter((token) => token.length >= 4),
            ];
        })
        .filter(Boolean)
        .filter((term, index, arr) => arr.indexOf(term) === index)
        .slice(0, 8);
}

function textMatchesPicoConcept(text, value) {
    const terms = normalizePicoTerms(value);
    if (terms.length === 0) return true;
    const haystack = String(text || '').toLowerCase();
    return terms.some((term) => haystack.includes(term));
}

function matchesPicoInterventionComparator(article, pico, query = '') {
    if (!pico || Number(pico.confidence || 0) < 0.55) return true;
    if (article?._pinnedLandmark) return true;
    const text = `${String(article.title || '')} ${String(article.abstract || '')}`;
    const intervention = String(pico.intervention || '').trim();
    const comparison = String(pico.comparison || pico.comparator || '').trim();
    if (intervention && !textMatchesPicoConcept(text, intervention)) return false;
    const querySignalsComparator = /\b(vs|versus|compared with|compared to|against|than|non[- ]inferior|superior)\b/i.test(query);
    if (comparison && querySignalsComparator && !textMatchesPicoConcept(text, comparison)) return false;
    return true;
}

function articleRankKeyCandidates(article) {
    return [
        article?.uid,
        article?.pmid,
        article?.doi,
        article?.doi ? String(article.doi).replace(/^https?:\/\/(dx\.)?doi\.org\//i, '') : null,
    ].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean);
}

function shouldUsePicoReranker() {
    return String(process.env.SEARCH_PICO_RERANK_ENABLED || 'true').toLowerCase() !== 'false';
}

// Words that narrow WHO a question is about. Evidence ranking sees keywords, citations and study
// type; it cannot tell an adult trial from a paediatric one, so these are where reading the
// abstracts changes the answer.
const RERANK_POPULATION_TERMS = new RegExp(String.raw`\b(child(ren)?|paediatric|pediatric|neonat\w*|newborn\w*|infant\w*|preterm|adolescen\w*|teen\w*|elderly|older (adults?|people|patients)|geriatric|frail\w*|pregnan\w*|postpartum|antenatal|obstetric|lactat\w*|breastfeed\w*|wom[ae]n|m[ae]n|male|female|over \d+|under \d+|aged? \d+|\d+ ?(years?|yo|y\/o))\b`, 'i');
const RERANK_SETTING_TERMS = /\b(icu|intensive care|critically ill|critical care|emergency|ed|prehospital|primary care|general practice|outpatients?|inpatients?|ambulatory|community[- ](setting|care|dwelling|based)|nursing home|care home|perioperative|postoperative|post-?op|intraoperative|low[- ]income|resource[- ]limited)\b/i;
// Not "acute"/"chronic"/"early": they are inside disease and therapy names (acute kidney injury,
// chronic kidney disease, early goal-directed therapy) and would mark nearly every query specific.
const RERANK_SEVERITY_TERMS = /\b(severe|mild|moderate|refractory|resistant|recurrent|advanced|end[- ]stage|metastatic|decompensated|high[- ]risk|low[- ]risk)\b/i;
const RERANK_COMPARISON_TERMS = /\b(vs\.?|versus|compared (with|to)|comparison|or)\b/i;
// "AF with CKD", "HF with preserved EF": a second condition that defines the population.
// "patients with sepsis" is just the topic, so a bare "patients/people with" does not count.
const RERANK_COMORBIDITY = /\b(?<!patients |people |adults |those |individuals )with\b/i;

/**
 * Does this query carry a constraint that only reading the abstracts can check?
 *
 * The model rerank costs ~9s, most of an uncached search. For a broad topic ("sepsis fluid
 * resuscitation") evidence ranking is already a reasonable order and the rerank only reshuffles
 * it; for a specific question ("fluids in children with septic shock") it is what keeps the adult
 * guideline with 4,000 citations from outranking the paediatric trial. Deterministic on the query
 * text, because the PICO extractor fills `population` with the disease even for a bare topic.
 *
 * SEARCH_PICO_RERANK_MODE=always restores reranking every query.
 */
function queryNeedsModelRerank(query, pico = null) {
    if (String(process.env.SEARCH_PICO_RERANK_MODE || 'specific').toLowerCase() === 'always') {
        return { needed: true, reason: 'mode_always' };
    }
    const text = String(query || '');
    if (String(pico?.comparison || pico?.comparator || '').trim() || RERANK_COMPARISON_TERMS.test(text)) {
        return { needed: true, reason: 'comparison' };
    }
    if (RERANK_POPULATION_TERMS.test(text)) return { needed: true, reason: 'population' };
    if (RERANK_SETTING_TERMS.test(text)) return { needed: true, reason: 'setting' };
    if (RERANK_SEVERITY_TERMS.test(text)) return { needed: true, reason: 'severity' };
    if (RERANK_COMORBIDITY.test(text)) return { needed: true, reason: 'comorbidity' };
    return { needed: false, reason: 'broad_query' };
}

function normalizePicoProfileForReranker(pico, query, queryIntent) {
    const safe = pico && typeof pico === 'object' ? pico : {};
    return {
        population: String(safe.population || ''),
        intervention: String(safe.intervention || ''),
        comparison: String(safe.comparison || safe.comparator || ''),
        outcome: String(safe.outcome || query || ''),
        ageRange: String(safe.ageRange || ''),
        severity: String(safe.severity || ''),
        setting: String(safe.setting || ''),
        queryIntent: String(safe.queryIntent || queryIntent || 'management'),
    };
}

function mergeRerankedWithRemainder(reranked, original, limit) {
    const seen = new Set();
    const out = [];
    const add = (article) => {
        if (!article || out.length >= limit) return;
        const key = articleRankKeyCandidates(article)[0] || String(article.title || '').toLowerCase();
        if (!key || seen.has(key)) return;
        seen.add(key);
        out.push(article);
    };
    for (const article of Array.isArray(reranked) ? reranked : []) add(article);
    for (const article of Array.isArray(original) ? original : []) add(article);
    return out;
}

function blendPicoWithEvidenceOrder(reranked, original) {
    if (!Array.isArray(reranked) || reranked.length === 0) return [];
    const evidenceRankByKey = new Map();
    const total = Math.max(1, Array.isArray(original) ? original.length : reranked.length);

    (Array.isArray(original) ? original : []).forEach((article, index) => {
        for (const key of articleRankKeyCandidates(article)) {
            if (!evidenceRankByKey.has(key)) evidenceRankByKey.set(key, index + 1);
        }
    });

    return reranked
        .map((article, picoIndex) => {
            const evidenceRank = articleRankKeyCandidates(article)
                .map((key) => evidenceRankByKey.get(key))
                .find((rank) => Number.isFinite(rank)) || total;
            const evidenceScore = total <= 1 ? 1 : 1 - ((evidenceRank - 1) / (total - 1));
            const picoScore = Number(article?._rerank?.overallScore);
            const normalizedPico = Number.isFinite(picoScore) ? Math.max(0, Math.min(1, picoScore)) : 0.5;
            const blendedScore = (normalizedPico * 0.6) + (evidenceScore * 0.4);
            return {
                ...article,
                _rerank: {
                    ...(article._rerank || {}),
                    evidenceRank,
                    evidenceScore: Math.round(evidenceScore * 1000) / 1000,
                    blendedScore: Math.round(blendedScore * 1000) / 1000,
                },
                _picoRerankIndex: picoIndex + 1,
            };
        })
        .sort((a, b) => {
            const blendedDelta = (b._rerank?.blendedScore ?? 0) - (a._rerank?.blendedScore ?? 0);
            if (blendedDelta !== 0) return blendedDelta;
            return (a._rerank?.evidenceRank ?? total) - (b._rerank?.evidenceRank ?? total);
        });
}

async function applyPicoRerankStage({
    articles,
    pico,
    query,
    queryIntent,
    safeLimit,
    serverConfig,
    fetchImpl,
    telemetry,
    cache = null,
}) {
    if (!shouldUsePicoReranker() || !pico || !Array.isArray(articles) || articles.length < 2) {
        return articles;
    }

    const started = Date.now();
    const keys = serverConfig?.keys || {};
    // A broad query skips only the model call. Without `ai` the reranker applies its keyword and
    // study-design ordering, which is what every search got for months while the model call was
    // failing, so broad results keep the order they had rather than losing the stage entirely.
    const gate = queryNeedsModelRerank(query, pico);
    const ai = gate.needed && (keys.anthropic || keys.gemini || keys.mistral)
        ? getSharedAiService({ serverConfig, fetchImpl })
        : null;
    const picoProfile = normalizePicoProfileForReranker(pico, query, queryIntent);

    try {
        const rerankTelemetry = {};
        const reranked = await rerankArticlesByPico(articles, picoProfile, {
            ai,
            serverConfig,
            cache,
            telemetry: rerankTelemetry,
            logWarn: (meta, message) => {
                const payload = typeof meta === 'object' && meta !== null ? meta : {};
                // Keep this at debug-level semantics; the heuristic fallback is expected in local/dev.
                if (process.env.NODE_ENV !== 'test') {

                    console.debug('[searchPipeline] PICO rerank:', message, payload);
                }
            },
        });
        if (telemetry && typeof telemetry === 'object') {
            telemetry.picoRerank = {
                used: true,
                aiUsed: false,
                modelGate: gate.reason,
                ...rerankTelemetry,
                ms: Date.now() - started,
                candidateCount: articles.length,
                rerankedCount: Array.isArray(reranked) ? reranked.length : 0,
            };
        }
        const filtered = selectTopRerankedArticles(reranked);
        const blended = blendPicoWithEvidenceOrder(filtered, articles);
        return mergeRerankedWithRemainder(blended, articles, Math.max(safeLimit, articles.length));
    } catch (err) {
        if (telemetry && typeof telemetry === 'object') {
            telemetry.picoRerank = { used: false, failed: true, ms: Date.now() - started };
        }
        return articles;
    }
}

function annotateSearchRankMetadata(articles, bouquetRanking = []) {
    const rankingByKey = new Map();
    for (let index = 0; index < bouquetRanking.length; index++) {
        const row = bouquetRanking[index] || {};
        const rank = index + 1;
        for (const key of articleRankKeyCandidates(row)) {
            if (!rankingByKey.has(key)) rankingByKey.set(key, { ...row, evidenceRank: rank });
        }
    }

    return (Array.isArray(articles) ? articles : []).map((article, index) => {
        const ranking = articleRankKeyCandidates(article)
            .map((key) => rankingByKey.get(key))
            .find(Boolean);
        const evidenceRank = ranking?.evidenceRank ?? index + 1;
        const learningRank = index + 1;
        const learningBoost = Number(article?._learningBoost || 0);
        const reasons = Array.isArray(ranking?.reasons) ? [...ranking.reasons] : [];
        const adaptationReason = typeof article?._learnerAdaptationReason === 'string'
            ? article._learnerAdaptationReason.trim()
            : '';
        if (adaptationReason) {
            reasons.unshift(adaptationReason);
        } else if (learningBoost > 0) {
            const missCount = Number(article?._missedQuizCount || 0);
            if (missCount > 0) {
                reasons.push(`${missCount} quiz question${missCount === 1 ? '' : 's'} from this paper answered incorrectly — review recommended`);
            } else {
                reasons.push('Personalized for your learning gaps');
            }
        }
        if (learningBoost < 0 && !adaptationReason) reasons.push('Deprioritized by your feedback');

        return {
            ...article,
            _evidenceRank: evidenceRank,
            _learningRank: learningRank,
            _rankMovedByLearning: evidenceRank !== learningRank || Boolean(adaptationReason),
            _learnerAdaptationReason: adaptationReason || article?._learnerAdaptationReason || null,
            _rankReasons: [...new Set(reasons)].slice(0, 8),
            _ranking: ranking ? {
                compositeScore: ranking.compositeScore,
                archetype: ranking.archetype,
                citations: ranking.citations,
                year: ranking.year,
            } : undefined,
        };
    });
}

function filterRelevantArticles(raw, { query, specificity = 'moderate', queryMeshTerms = [], parsedYearFilters = [], pico = null, queryAliases = [] }) {
    const currentYear = new Date().getFullYear();
    const queryWantsMechanisms = MECHANISM_QUERY_PATTERNS.test(String(query || ''));
    const isStrictMode = specificity === 'strict';
    const meshTerms = Array.isArray(queryMeshTerms) ? queryMeshTerms : [];

    const eligibilityCtx = { query, queryMeshTerms: meshTerms, queryAliases };
    return (Array.isArray(raw) ? raw : []).flatMap((article) => {
        const eligibility = evaluateEligibility(article, eligibilityCtx);
        if (!eligibility.eligible) return [];
        // Curated PMID pins bypass relevance/age filters — titles often lack the
        // modern query phrasing (e.g. van Nood 2013: "duodenal infusion of donor feces"
        // vs query "fecal microbiota transplant"), which would otherwise look off-topic.
        if (!article._pinnedLandmark) {
            if (!yearInFilters(article, parsedYearFilters)) return [];
            if (!matchesPicoInterventionComparator(article, pico, query)) return [];
            const age = currentYear - getYear(article);
            // Only drop old papers we KNOW are uncited. Missing citation data must not be
            // treated as zero: PubMed results carry no citation counts, so coercing missing
            // → 0 here silently dropped every PubMed article older than 2 years — including
            // decades-old landmark trials (RALES, SOLVD, ARDSNet, etc.).
            if (hasCitationData(article) && getCitationCount(article) === 0 && age > 2) return [];
            // Allow groundbreaking basic science through even for clinical queries
            if (!queryWantsMechanisms && isPreclinical(article) && !isGroundbreakingBasicScience(article)) return [];
            if (isPredatoryJournal(article)) return [];
            if (isStrictMode) {
                const types = (Array.isArray(article.pubtype) ? article.pubtype : []).map((t) => (t || '').toLowerCase());
                const ebm = article._ebmScore ?? 0;
                // Same rule as the citation-count check above: absent data is not
                // negative evidence. Only PubMed supplies publication types --
                // OpenAlex reports `type: 'article'` for literally everything,
                // including EASL practice guidelines, so it is a document-format
                // taxonomy, not an evidence one and is deliberately not mapped to
                // pubtype. Excluding on missing types dropped *every* OpenAlex
                // result in strict mode, so a user searching OpenAlex with strict
                // on got a silent empty page -- including the practice guidelines a
                // strict search is most meant to surface. Articles with no type
                // data still have to clear every other filter above.
                const hasTypeData = types.length > 0;
                if (ebm < 5 && hasTypeData && !types.some((t) => [...STRICT_PUB_TYPES].some((st) => t.includes(st)))) return [];
            }
        }
        return [{
            ...article,
            _eligibilityRoute: eligibility.route,
        }];
    });
}

async function prefetchTeachingArtifacts(db, topic) {
    if (!db || !topic) {
        return { objects: [], claims: [] };
    }

    const [teachingObjects, claims] = await Promise.all([
        typeof db.listTeachingObjectsForTopic === 'function'
            ? db.listTeachingObjectsForTopic(topic, { limit: 50 }).catch(() => [])
            : [],
        typeof db.listTeachingObjectClaimsForTopic === 'function'
            ? db.listTeachingObjectClaimsForTopic(topic, { limit: 100 }).catch(() => [])
            : [],
    ]);

    return { objects: teachingObjects, claims };
}

/**
 * Shared stage: fetch multi-source evidence, filter, bouquet rank, PICO rerank.
 * Depends only on the query and its filters -- never on who asked -- so its result
 * can be cached and reused across users (see unifiedSearch). This is the expensive
 * part: upstream API calls plus the model-backed rerank.
 */
async function fetchSharedSearchEvidence({
    db,
    cache = null,
    serverConfig,
    fetchImpl,
    query,
    safeLimit,
    sourceList,
    specificity = 'moderate',
    parsedStudyTypes = [],
    parsedYearFilters = [],
    vectorList = [],
}) {
    return withSpan('search.pipeline.shared', {
        'search.query': query,
        'search.sources': sourceList,
        'search.limit': safeLimit,
        'search.specificity': specificity,
    }, async () => {
        const telemetry = {};
        const timings = {};
        const started = Date.now();
        const _trace = process.env.SEARCH_TRACE
            ? (label, arr) => { const t = process.env.SEARCH_TRACE.toLowerCase(); logger.debug({ label, count: arr.length, hit: arr.some(a => String(a.uid||a.pmid||'').toLowerCase().includes(t)) }, '[SEARCH_TRACE]'); }
            : () => {};
        // PICO decomposition runs in parallel with evidence fetching
        const picoPromise = withSpan('search.pico_decomposition', { 'search.query': query }, () => (
            decomposePico(query, serverConfig, fetchImpl, cache).catch(() => null)
                .finally(() => { timings.picoMs = Date.now() - started; })
        ));

        const fetchLimit = candidateFetchLimit(safeLimit);
        const raw = await withSpan('search.fetch_unified_evidence', {
            'search.query': query,
            'search.sources': sourceList,
            'search.limit': fetchLimit,
            'search.return_limit': safeLimit,
        }, () => fetchUnifiedEvidence({
            query,
            safeLimit: fetchLimit,
            sourceList,
            serverConfig,
            fetch: fetchImpl,
            cache,
            vectorList,
            telemetry,
            specificity,
            parsedStudyTypes,
            parsedYearFilters,
        }));
        timings.fetchMs = Date.now() - started;
        const pico = await picoPromise;
        _trace('raw', raw);

        // Post-retrieval study-type filter: PubMed is already filtered at the query level;
        // Semantic Scholar and OpenAlex are not, so we drop non-matching articles here.
        const studyFiltered = filterByStudyType(raw, parsedStudyTypes);
        _trace('studyFiltered', studyFiltered);

        const filterStarted = Date.now();
        const queryMeshTerms = Array.isArray(telemetry.meshExpansions) ? telemetry.meshExpansions : [];
        const relevant = await withSpan('search.filter_relevance', {
            'search.raw_count': Array.isArray(studyFiltered) ? studyFiltered.length : 0,
        }, async (span) => {
            const rows = filterRelevantArticles(studyFiltered, {
                query,
                specificity,
                queryMeshTerms,
                parsedYearFilters,
                pico,
                queryAliases: telemetry.clinicalAliases,
            });
            span.setAttribute('search.relevant_count', rows.length);
            return rows;
        });
        let sanitized = relevant.map(sanitizeArticleOutput);
        let topicEvidenceMemoryMeta = null;
        let topicEvidenceMemory = null;
        try {
            const {
                getTopicEvidenceMemory,
                hydrateEvidenceMemoryArticles,
                blendLiveWithEvidenceMemory,
            } = require('../topic/topicEvidenceMemoryService');
            const { isCachedArticleOnTopic } = require('../localRetrievalService');
            topicEvidenceMemory = await getTopicEvidenceMemory(db, query).catch(() => null);
            const hydratedMemory = await hydrateEvidenceMemoryArticles(db, topicEvidenceMemory, { limit: 16 });
            const memoryStudyFiltered = filterByStudyType(hydratedMemory, parsedStudyTypes, { trustPubmedQueryFilter: false });
            const memoryRelevant = filterRelevantArticles(memoryStudyFiltered, {
                query,
                specificity,
                queryMeshTerms,
                parsedYearFilters,
                pico,
                queryAliases: telemetry.clinicalAliases,
            }).map(sanitizeArticleOutput)
                // Memory remembers whatever was once shown, mistakes included, so a remembered paper needs a
                // title on the query too. Pinned landmark trials often omit the condition from the title.
                .filter((article) => article._memoryRole === 'landmark' || isCachedArticleOnTopic(query, article));
            const blended = blendLiveWithEvidenceMemory(sanitized, topicEvidenceMemory, {
                memoryArticles: memoryRelevant,
                maxInject: 6,
                maxTotal: fetchLimit,
            });
            sanitized = collapseNearDuplicateTitles(blended.articles);
            topicEvidenceMemoryMeta = {
                used: blended.memoryUsed,
                injected: blended.injected.length,
                updatedAt: topicEvidenceMemory?.updatedAt || null,
            };
        } catch (err) {
            telemetry.topicEvidenceMemoryError = err?.message || 'topic_evidence_memory_failed';
        }
        // Verified registry guidelines for the resolved condition: served as a lookup, not
        // left to whatever general retrieval happened to return. Eligible by route 'registry'.
        const registryArticles = (await registryArticlesForQuery(db, query)).map(sanitizeArticleOutput);
        if (registryArticles.length) {
            sanitized = mergeRegistryArticles(sanitized, registryArticles);
            telemetry.registry = { used: true, entries: registryArticles.length };
        }
        timings.filterMs = Date.now() - filterStarted;
        _trace('relevant', relevant);

        const teachingStarted = Date.now();
        const { objects: teachingObjects, claims: teachingClaims } = await withSpan('search.prefetch_teaching_artifacts', {
            'search.topic': query,
        }, () => prefetchTeachingArtifacts(db, query));
        timings.teachingArtifactMs = Date.now() - teachingStarted;

        const rankStarted = Date.now();
        const queryIntent = classifyQueryIntent(query);
        const bouquet = await withSpan('search.bouquet_rank', {
            'search.intent': queryIntent,
            'search.candidate_count': sanitized.length,
        }, async (span) => {
            const ranked = buildEvidenceBouquet(sanitized, query, {
                // PICO needs headroom to promote a relevant candidate that the first-pass
                // evidence score would otherwise leave just below the display cutoff.
                count: pico && shouldUsePicoReranker()
                    ? Math.min(50, Math.max(safeLimit, safeLimit * 3))
                    : safeLimit,
                queryIntent,
                preferredArchetypes: intentToPreferredArchetypes(queryIntent),
                // Session trajectory is applied in the personal stage
                // (buildSearchLearningContext), keeping this stage user-independent.
                // Teaching-object boosts stay off evidence rank. Learning order is a
                // separate list computed after this bouquet.
                specificity,
                pico,
                queryAliases: telemetry.clinicalAliases,
                // Search result list: pure relevance rank (no archetype diversity slotting).
                selectionMode: 'relevance',
            });
            span.setAttribute('search.top_count', ranked.topPapers.length);
            return ranked;
        });

        _trace('bouquet.topPapers', bouquet.topPapers);
        let articles = collapseNearDuplicateTitles(bouquet.topPapers.map(sanitizeArticleOutput));
        _trace('afterCollapse', articles);
        articles = await withSpan('search.pico_rerank', {
            'search.result_count': articles.length,
            'search.intent': queryIntent,
        }, () => applyPicoRerankStage({
            articles,
            pico,
            query,
            queryIntent,
            safeLimit,
            serverConfig,
            fetchImpl,
            telemetry,
            cache,
        }));
        timings.picoRerankMs = telemetry.picoRerank?.ms ?? 0;
        // PICO order stands; only re-partition so papers whose titles never name the
        // condition (etiology-list mentions) sit below those whose titles do.
        articles = prioritizeTitleAnchoredResults(articles, query);
        articles = articles.slice(0, safeLimit);
        // The library's confirmed documents for this topic go first. Added after ranking so later filters cannot drop
        // them; the reader's study-type filter still applies.
        const linked = filterByStudyType(
            (await linkedArticlesForQuery(db, query)).map(sanitizeArticleOutput),
            parsedStudyTypes,
            { trustPubmedQueryFilter: false },
        ).filter((article) => !parsedYearFilters?.length || yearInFilters(article, parsedYearFilters));
        if (linked.length) {
            articles = mergeLinkedArticles(articles, linked, { limit: safeLimit });
            telemetry.topicLinks = { used: true, documents: linked.length };
        }
        timings.rankMs = Date.now() - rankStarted;
        _trace('afterRerank', articles);

        // PICO is the final evidence/relevance stage. Freeze its order as the
        // evidence baseline before learner adaptation so later metadata sorting
        // cannot silently restore the earlier bouquet order.
        const postPicoEvidenceRanking = articles.map((article) => {
            const keys = new Set(articleRankKeyCandidates(article));
            const bouquetRow = bouquet.ranking.find((row) => articleRankKeyCandidates(row).some((key) => keys.has(key)));
            return { ...(bouquetRow || {}), ...article };
        });
        timings.sharedMs = Date.now() - started;

        return {
            articles,
            postPicoEvidenceRanking,
            telemetry: { ...telemetry, topicEvidenceMemory: topicEvidenceMemoryMeta },
            timings,
            queryMeshTerms,
            queryIntent,
            pico,
            bouquetRanking: bouquet.ranking,
            archetypesCovered: bouquet.archetypesCovered,
            teachingObjects,
            teachingClaims,
        };
    });
}

/**
 * Personal stage: learner boost, lane ranking, evidence snapshot. Cheap (DB only),
 * so it runs on top of a shared result for each person.
 */
async function personalizeSearchEvidence(shared, {
    db,
    query,
    userId = null,
    sessionId = null,
    previousQueries = [],
    recordLatency = true,
}) {
    return withSpan('search.pipeline.personal', {
        'search.query': query,
        'user.id_present': Boolean(userId),
    }, async () => {
        let articles = shared.articles;
        const { postPicoEvidenceRanking, queryMeshTerms, queryIntent, pico, teachingObjects, teachingClaims } = shared;
        const telemetry = { ...shared.telemetry };
        const timings = { ...shared.timings };
        const learningStarted = Date.now();
        const learningContextFull = await withSpan('search.personalization', {
            'search.result_count': articles.length,
            'user.id_present': Boolean(userId),
        }, () => buildSearchLearningContext({
            db,
            userId,
            query,
            sessionId,
            previousQueries,
        }));
        articles = applySearchLearningBoost(articles, learningContextFull, postPicoEvidenceRanking);
        articles = annotateArticlesWithRankingTraces(articles, postPicoEvidenceRanking, learningContextFull);
        articles = annotateSearchRankMetadata(articles, postPicoEvidenceRanking);
        const learningOrder = articles.map((article) => article.uid).filter(Boolean);
        articles = orderArticlesByEvidenceRank(articles);
        articles = annotateEvidenceMetadata(articles, {
            query,
            queryMeshTerms,
            queryAliases: telemetry.clinicalAliases,
        });
        const queryRepresentation = buildQueryRepresentation(query, {
            intent: queryIntent,
            aliases: telemetry.clinicalAliases,
            pico,
        });
        articles = rankArticlesWithinLanes(articles, {
            intent: queryIntent,
            queryContext: {
                query,
                population: queryRepresentation.population || null,
                jurisdiction: queryRepresentation.jurisdiction || null,
                // Lane scoring measures topicality against the query itself, so it needs the same
                // high-signal aliases (trial names, cohorts) the bouquet had.
                aliases: telemetry.clinicalAliases || [],
            },
        });
        const laneShadow = laneShadowSummary(articles);
        if (laneShadow) telemetry.laneRankingShadow = laneShadow;
        const searchPack = buildSearchPack(articles, { intent: queryIntent });
        // Awaited: generation needs a durable evidence context, so the outcome (persisted, disabled
        // or failed) must be known and reported, not fired and forgotten. It never throws.
        const evidenceSnapshot = await persistSearchEvidenceSnapshot(db, {
            query,
            queryRepresentation,
            articles,
            userId,
            sessionId,
        });
        if (evidenceSnapshot.status === 'failed') telemetry.evidenceSnapshotError = evidenceSnapshot.error || 'unknown';

        // Refresh durable memory from the fully filtered and ranked result set.
        try {
            const { upsertTopicEvidenceMemory } = require('../topic/topicEvidenceMemoryService');
            await upsertTopicEvidenceMemory(db, query, articles, { source: 'search_ranked' }).catch(() => null);
        } catch (err) {
            telemetry.topicEvidenceMemoryError = err?.message || 'topic_evidence_memory_failed';
        }

        timings.learningMs = Date.now() - learningStarted;
        timings.totalMs = (timings.sharedMs || 0) + timings.learningMs;

        annotateActiveSpan({
            'search.result_count': articles.length,
            'search.total_ms': timings.totalMs,
            'search.fetch_ms': timings.fetchMs,
            'search.rank_ms': timings.rankMs,
        });

        // Per-request stage timings become aggregate latency: the search_latency_p95 SLO has existed
        // since the start with nothing feeding it, so neither the dashboard nor its alert could work.
        // Only when the shared stage actually ran: a reused shared result would
        // otherwise report its old fetch/rank timings as if they happened again.
        if (recordLatency) recordSearchLatency(timings);

        return {
            articles,
            telemetry: { ...telemetry, timings },
            queryMeshTerms,
            queryIntent,
            bouquetRanking: shared.bouquetRanking,
            archetypesCovered: shared.archetypesCovered,
            teachingObjects,
            teachingClaims,
            learningContext: publicLearningContext(learningContextFull),
            banditMeta: learningContextFull?._banditMeta || null,
            searchPack,
            learningOrder,
            queryRepresentation,
            evidenceSnapshot,
        };
    });
}

/** Both stages in one call, for callers that do not cache between them. */
async function fetchAndRankSearchArticles({ previousQueries = [], userId = null, sessionId = null, ...sharedArgs }) {
    const shared = await fetchSharedSearchEvidence(sharedArgs);
    return personalizeSearchEvidence(shared, {
        db: sharedArgs.db,
        query: sharedArgs.query,
        userId,
        sessionId,
        previousQueries,
    });
}

module.exports = {
    STRICT_PUB_TYPES,
    parsePreviousQueries,
    parseParsedStudyTypes,
    parseParsedYearFilters,
    inferServerQueryHints,
    parseSearchRequestQuery,
    candidateFetchLimit,
    filterRelevantArticles,
    matchesPicoInterventionComparator,
    annotateSearchRankMetadata,
    articleRankKeyCandidates,
    normalizePicoProfileForReranker,
    queryNeedsModelRerank,
    mergeRerankedWithRemainder,
    blendPicoWithEvidenceOrder,
    applyPicoRerankStage,
    yearInFilters,
    filterByStudyType,
    prefetchTeachingArtifacts,
    fetchAndRankSearchArticles,
    fetchSharedSearchEvidence,
    personalizeSearchEvidence,
};
