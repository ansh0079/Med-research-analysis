'use strict';

/**
 * Put stored library documents at the front of search results: guidelines for the condition first.
 *
 * Stored guidelines whose title is about the searched condition come first (libraryGuidelineMatch). A search that names
 * a topic exactly also gets the documents confirmed for that topic. Order: guidelines, meta-analyses, landmark trials,
 * reviews; newest first within each. Unreviewed and rejected links are never used. It never throws: a search without a
 * library match behaves exactly as before.
 */

const { topicKeysForName, READ_NAME_ALIASES } = require('../topicDocuments');
const { matchesPopulationFilter } = require('../evidenceBouquet/queryRelevance');
const { matchLibraryGuidelines, isSideSubject } = require('./libraryGuidelineMatch');

/** How many documents of each kind a single search shows from the library. */
const KIND_CAPS = Object.freeze({ guideline: 6, meta_analysis: 4, landmark_trial: 4, review: 4 });

function kindOf(tier) {
    const t = String(tier || '').toLowerCase();
    if (t === 'guideline' || t === 'consensus' || t === 'tier_1_guideline') return 'guideline';
    if (t === 'meta-analysis' || t === 'systematic review' || t === 'systematic_review') return 'meta_analysis';
    if (t === 'landmark_trial') return 'landmark_trial';
    if (t === 'review') return 'review';
    return null;
}

const PUBTYPES = Object.freeze({
    guideline: ['Practice Guideline'],
    meta_analysis: ['Meta-Analysis'],
    landmark_trial: ['Randomized Controlled Trial'],
    review: ['Review'],
});

/**
 * Common clinical short forms -> canonical topic phrases.
 * Kept explicit so single generic words ("liver") never widen into unrelated topics.
 */
const SHORT_FORM_TOPIC_ALIASES = Object.freeze({
    sepsis: READ_NAME_ALIASES.sepsis,
    aclf: ['acute-on-chronic liver failure'],
    acs: ['acute coronary syndrome', 'acs management'],
    af: ['atrial fibrillation'],
    afib: ['atrial fibrillation'],
    aki: ['acute kidney injury', ...READ_NAME_ALIASES.aki],
    'acute kidney injury': READ_NAME_ALIASES['acute kidney injury'],
    ards: ['acute respiratory distress syndrome'],
    cap: ['community-acquired pneumonia'],
    cied: ['cardiac implantable electronic device', 'cardiac device safety'],
    ckd: ['chronic kidney disease'],
    copd: ['chronic obstructive pulmonary disease'],
    dka: ['diabetic ketoacidosis'],
    dvt: ['deep vein thrombosis'],
    egpa: ['eosinophilic granulomatosis with polyangiitis'],
    gerd: ['gastro-oesophageal reflux disease', 'gastroesophageal reflux disease'],
    gord: ['gastro-oesophageal reflux disease', 'gastroesophageal reflux disease'],
    hf: ['heart failure'],
    hfpef: ['heart failure with preserved ejection fraction', 'heart failure'],
    hfref: ['heart failure with reduced ejection fraction', 'heart failure'],
    hhs: ['hyperosmolar hyperglycaemic state', 'hyperosmolar hyperglycemic state'],
    ibd: ['inflammatory bowel disease'],
    lgib: ['lower gastrointestinal bleeding'],
    masld: ['metabolic dysfunction-associated steatotic liver disease', 'masld'],
    nafld: ['non-alcoholic fatty liver disease', 'masld'],
    nstemi: ['non-st-elevation myocardial infarction', 'nstemi'],
    pe: ['pulmonary embolism'],
    pji: ['prosthetic joint infection'],
    ra: ['rheumatoid arthritis'],
    sah: ['aneurysmal subarachnoid hemorrhage', 'subarachnoid haemorrhage'],
    sle: ['systemic lupus erythematosus'],
    stemi: ['st-elevation myocardial infarction', 'stemi'],
    svt: ['supraventricular tachycardia'],
    tia: ['transient ischaemic attack', 'transient ischemic attack'],
    ugib: ['upper gastrointestinal bleeding'],
    uti: ['urinary tract infection'],
    vte: ['venous thromboembolism'],
});

const UK_US_SPELLING_PAIRS = Object.freeze([
    ['hyperglycaemic', 'hyperglycemic'],
    ['dyslipidaemia', 'dyslipidemia'],
    ['ischaemic', 'ischemic'],
    ['haemorrhage', 'hemorrhage'],
    ['haemochromatosis', 'hemochromatosis'],
    ['haemolytic', 'hemolytic'],
    ['oesophageal', 'esophageal'],
    ['diarrhoea', 'diarrhea'],
    ['anaemia', 'anemia'],
    ['leukaemia', 'leukemia'],
    ['paediatric', 'pediatric'],
    ['oedema', 'edema'],
]);

const FREE_TEXT_NOISE_RE = /\b(19\d\d|20[0-3]\d|esc|aha|acc|ada|easl|kdigo|nice|bts|ers|eular|aasld|idsa|escmid|focused|update|guideline|guidelines|consensus|recommendations|management|treatment)\b/gi;

function spellingVariants(text) {
    const lower = String(text || '').toLowerCase();
    const out = new Set([lower]);
    for (const [uk, us] of UK_US_SPELLING_PAIRS) {
        if (lower.includes(uk)) out.add(lower.replaceAll(uk, us));
        if (lower.includes(us)) out.add(lower.replaceAll(us, uk));
    }
    return [...out];
}

function expandCandidateTopicNames(query) {
    const raw = String(query || '').trim();
    if (!raw || raw.length > 200) return [];
    const candidates = new Set();
    const addWithSpellings = (term) => {
        for (const variant of spellingVariants(term)) {
            if (variant) candidates.add(variant);
        }
    };
    addWithSpellings(raw);

    const lower = raw.toLowerCase();
    if (SHORT_FORM_TOPIC_ALIASES[lower]) {
        for (const expanded of SHORT_FORM_TOPIC_ALIASES[lower]) addWithSpellings(expanded);
    }

    // Free-text queries like "DKA ADA 2024" or "heart failure ESC 2023": strip guideline-body/year qualifiers.
    const stripped = lower.replace(FREE_TEXT_NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
    if (stripped && stripped !== lower && stripped.length >= 2) {
        addWithSpellings(stripped);
        if (SHORT_FORM_TOPIC_ALIASES[stripped]) {
            for (const expanded of SHORT_FORM_TOPIC_ALIASES[stripped]) addWithSpellings(expanded);
        }
    }
    return [...candidates];
}

async function lookupKeysForCandidate(db, candidate) {
    const escaped = candidate.toLowerCase().replace(/[!%_]/g, '!$&');
    const keys = await topicKeysForName(db, candidate);
    const headed = await db.all(
        "SELECT id FROM curriculum_topics WHERE lower(display_name) LIKE ? ESCAPE '!'",
        [`${escaped}:%`],
    );
    const out = [...keys, ...headed.map((row) => String(row.id))];
    // Short-form acronyms (2-10 chars) can also sit at the end of a heading: "... DKA: ..." or "... (ACLF)".
    if (/^[a-z0-9-]{2,10}$/i.test(candidate)) {
        const acronymMatches = await db.all(
            "SELECT id FROM curriculum_topics WHERE lower(display_name) LIKE ? ESCAPE '!' OR lower(display_name) LIKE ? ESCAPE '!'",
            [`% ${escaped}:%`, `%(${escaped})%`],
        );
        for (const row of acronymMatches) out.push(String(row.id));
    }
    return out;
}

/** Keys for the topic a query names: exact, heading-before-colon, short-form expansion, or stripped free text. */
async function topicKeysForQuery(db, query) {
    const candidates = expandCandidateTopicNames(query);
    if (!candidates.length) return [];
    const allKeys = new Set();
    for (const candidate of candidates) {
        const keys = await lookupKeysForCandidate(db, candidate);
        for (const k of keys) allKeys.add(k);
    }
    return [...allKeys];
}

function toArticle(row, kind) {
    const pmid = /^\d+$/.test(String(row.pmid || '')) ? String(row.pmid) : null;
    const url = row.source_url
        || (pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : null)
        || (row.doi ? `https://doi.org/${row.doi}` : null);
    const year = Number(row.source_year) || null;
    return {
        uid: pmid || `library:${row.id}`,
        pmid,
        doi: row.doi || null,
        title: row.title,
        abstract: '',
        year,
        pubdate: year ? String(year) : null,
        url,
        journal: row.source_body || null,
        source: 'library',
        pubtype: PUBTYPES[kind],
        _topicLinkMatch: true,
        _eligibilityRoute: 'topic_link',
        ...(kind === 'landmark_trial' ? { _pinnedLandmark: true } : {}),
    };
}

async function linkedArticlesForQuery(db, query, { env = process.env } = {}) {
    if (String(env.TOPIC_LINK_SEARCH || '').toLowerCase() === 'false') return [];
    try {
        if (!db || typeof db.all !== 'function') return [];
        const titleMatches = await matchLibraryGuidelines(db, query, {
            shortForms: SHORT_FORM_TOPIC_ALIASES,
            limit: KIND_CAPS.guideline,
        });
        const keys = await topicKeysForQuery(db, query);
        const linkedRows = keys.length ? await db.all(
            `SELECT g.id, g.pmid, g.doi, g.title, g.source_year, g.source_url, g.source_body, g.evidence_tier
             FROM topic_documents d
             JOIN guideline_documents g ON g.id = d.guideline_document_id
             WHERE d.topic_id IN (${keys.map(() => '?').join(', ')}) AND d.review_state = 'confirmed'`,
            keys,
        ) : [];

        // Title matches keep their own order. Linked documents follow, side subjects (lung disease in an arthritis
        // search) after the rest, newest first; an undated document sorts last on both SQLite and Postgres.
        const linkedSorted = [...linkedRows].sort((a, b) => Number(isSideSubject(a.title, query)) - Number(isSideSubject(b.title, query))
            || (Number(b.source_year) || 0) - (Number(a.source_year) || 0)
            || Number(b.id) - Number(a.id));

        const seen = new Set();
        const taken = {};
        const kindOrder = Object.keys(KIND_CAPS);
        return [...titleMatches, ...linkedSorted]
            .flatMap((row) => {
                const kind = kindOf(row.evidence_tier);
                const title = String(row.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
                if (!kind || !title || seen.has(title) || (taken[kind] || 0) >= KIND_CAPS[kind]) return [];
                const article = toArticle(row, kind);
                if (!matchesPopulationFilter(article, query)) return [];
                seen.add(title);
                taken[kind] = (taken[kind] || 0) + 1;
                return [{ kind, article }];
            })
            // Stable sort: kind by kind, keeping the order inside each.
            .sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind))
            .map((entry) => entry.article);
    } catch {
        return [];
    }
}

function titleKey(article) {
    return String(article?.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Linked documents go first. A retrieved copy of the same paper keeps its richer record (abstract, citations) and is
 * marked as linked, so it is not shown twice.
 */
function mergeLinkedArticles(articles = [], linked = [], { limit = 20 } = {}) {
    if (!linked.length) return articles;
    const used = new Set();
    const front = linked.map((doc) => {
        const match = articles.find((a) => !used.has(a) && (
            (doc.pmid && String(a.pmid || a.uid || '').replace(/^pmid:/, '') === doc.pmid)
            || titleKey(a) === titleKey(doc)
        ));
        if (!match) return doc;
        used.add(match);
        // A retrieved copy can arrive undated; keep the year the library holds so it still sorts by date.
        const dated = Number(match.year) || /\b(19|20)\d\d\b/.test(String(match.pubdate || ''));
        const year = !dated && doc.year ? { year: doc.year, pubdate: doc.pubdate } : {};
        return { ...match, ...year, _topicLinkMatch: true, _eligibilityRoute: 'topic_link' };
    });
    // Live retrieval keeps at least half the page, so new papers are not crowded out by the library.
    const reserved = Math.min(front.length, Math.max(1, Math.floor(limit / 2)));
    return [...front.slice(0, reserved), ...articles.filter((a) => !used.has(a))].slice(0, limit);
}

module.exports = { KIND_CAPS, kindOf, topicKeysForQuery, linkedArticlesForQuery, mergeLinkedArticles };
