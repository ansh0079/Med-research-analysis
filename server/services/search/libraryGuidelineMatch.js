'use strict';

/**
 * Stored guidelines that answer a query by their title, whether or not the query equals a topic name.
 *
 * "albumin dose in spontaneous bacterial peritonitis" is about spontaneous bacterial peritonitis, so the stored ascites
 * guideline belongs at the top even though no topic carries that exact name. Matching is deliberately narrow: the
 * condition phrase must appear in the title, and a guideline about a side subject (lung disease, children, pregnancy)
 * is left out unless the query asks for it.
 */

const { isVagueName } = require('../../utils/topicClinicalAliases');

const GUIDELINE_TIERS = ['guideline', 'consensus', 'tier_1_guideline'];
const CACHE_MS = 10 * 60 * 1000;
const cache = new WeakMap();

const SIDE_SUBJECTS = [
    /pregnan|breastfeed|lactation|maternal/, /pa?ediatric|children|juvenile|neonat/, /special circumstances|poisoning/,
    /interstitial lung/, /cardiovascular (risk|disease)/, /cancer|malignan/, /exercise|rehabilitation|physical therap|diet/,
    /surg|perioperative|operative/, /vaccin|immuni[sz]ation/, /quality standards|quality indicators/,
    /clinical trials|evidence gaps|research priorit/, /screening/, /imaging|ultrasound|echocardiograph/, /palliative|hospice/,
];

/** Papers ABOUT a guideline, which the library sometimes files under the guideline tier. */
const COMMENTARY = /what is new|highlights|guideline review|guideline adherence|gaps in|impact of|viewpoint|perspective|a primer|must act|cross-sectional|reading the recommendations|framework for sepsis|transcriptomic/;

/** Too wide to pick a guideline by, on top of the vague topic names. */
const WIDE_WORDS = new Set(['liver', 'heart', 'lung', 'kidney', 'brain', 'blood', 'skin', 'bone', 'pain', 'therapy', 'drugs', 'anticoagulation']);

/** A topic-specific name and the wider name guidelines are usually written under. */
const BROADER_CONDITIONS = Object.freeze({
    'alcohol hepatitis': ['alcohol liver disease'],
    'spontaneous bacterial peritonitis': [],
});

const ISSUERS = [
    ['eular', /\beular\b/], ['acr', /american college of rheumatology|\bacr\b/], ['aplar', /\baplar\b|asia-pacific league/],
    ['aasld', /\baasld\b|american association for the study of liver/], ['easl', /\beasl\b/],
    ['acg', /\bacg\b|american college of gastroenterology/], ['aha', /american heart association|\baha\b/],
    ['erc', /european resuscitation council|\berc\b/], ['esc', /\besc\b|european society of cardiology/],
    ['kdigo', /\bkdigo\b|kidney disease:? improving global outcomes/], ['nice', /\bnice\b/],
    ['ssc', /surviving sepsis campaign/], ['gina', /global strategy for asthma/],
    ['ats', /american thoracic society|\bats\/idsa\b/], ['idsa', /\bidsa\b/], ['bts', /british thoracic society|\bbts\b/],
    ['ada', /american diabetes association/],
];

/** Words that do not say what a guideline is about; two editions of one guideline differ only in these. */
const EDITION_NOISE = new Set(('guideline guidance clinical practice recommendation update updated management diagnosis treatment '
    + 'evaluation for on of the and with a an in to by american college association study synthetic biologic biological '
    + 'disease modifying antirheumatic drug report official society european consensus statement aasld acg easl eular acr kdigo').split(' '));

function normalise(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/alcohol(ic|[- ](associated|related))\b/g, 'alcohol')
        .replace(/\b(after|post)[- ]cardiac[- ]arrest\b/g, 'postcardiacarrest')
        .replace(/ischaem/g, 'ischem')
        .replace(/haem/g, 'hem')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

/** Condition phrases to try, most specific first. */
function conditionLevels(query, shortForms = {}) {
    const raw = String(query || '').trim().toLowerCase();
    if (!raw || raw.length > 200) return [];
    const subject = raw.split(/\s+(?:in|for)\s+/).pop();
    const expanded = shortForms[subject] ? shortForms[subject][0] : subject;
    const full = normalise(expanded);
    const levels = [full];
    const postArrest = full.match(/postcardiacarrest/);
    if (postArrest) levels.push('postcardiacarrest');
    const unqualified = full.split(' with ')[0];
    if (unqualified !== full) levels.push(unqualified);
    levels.push(...(BROADER_CONDITIONS[full] || []));
    // A single short word only counts when it is the whole query ("sepsis"), never a fragment of a longer one.
    return [...new Set(levels)].filter((level) => level.length >= 4 && !isVagueName(level) && !WIDE_WORDS.has(level));
}

function isSideSubject(title, query) {
    const t = String(title || '').toLowerCase();
    const q = String(query || '').toLowerCase();
    return SIDE_SUBJECTS.some((re) => re.test(t) && !re.test(q));
}

function issuerOf(title) {
    const t = String(title || '').toLowerCase();
    const found = ISSUERS.find(([, re]) => re.test(t));
    return found ? found[0] : null;
}

function subjectWords(title) {
    return new Set(normalise(title).split(' ')
        .map((w) => w.replace(/s$/, ''))
        .filter((w) => w && !/^\d+$/.test(w) && !EDITION_NOISE.has(w)));
}

/**
 * True when a guideline from the same body is already chosen: the same subject (an older edition), or the same year with
 * one subject inside the other (the same document stored twice under a longer title).
 */
function alreadyChosen(candidate, chosen) {
    return chosen.some((other) => {
        if (other.issuer !== candidate.issuer) return false;
        const small = candidate.words.size <= other.words.size ? candidate.words : other.words;
        const large = small === candidate.words ? other.words : candidate.words;
        const inside = [...small].every((w) => large.has(w));
        return inside && (small.size === large.size || other.year === candidate.year);
    });
}

async function guidelineRows(db, now) {
    const hit = cache.get(db);
    if (hit && now - hit.at < CACHE_MS) return hit.rows;
    const rows = await db.all(
        `SELECT id, pmid, doi, title, source_year, source_url, source_body, evidence_tier
         FROM guideline_documents WHERE lower(evidence_tier) IN (${GUIDELINE_TIERS.map(() => '?').join(', ')})`,
        GUIDELINE_TIERS,
    );
    cache.set(db, { at: now, rows });
    return rows;
}

/**
 * Rows of stored guidelines for the query's condition: most specific condition first; within it recognised issuing
 * bodies before others, newest first; only the newest edition of each body's guideline.
 */
async function matchLibraryGuidelines(db, query, { shortForms = {}, limit = 6, now = Date.now() } = {}) {
    const levels = conditionLevels(query, shortForms);
    if (!levels.length) return [];
    const rows = await guidelineRows(db, now);
    if (!rows.length) return [];
    const ranked = rows
        .map((row) => ({ row, issuer: issuerOf(row.title) }))
        .sort((a, b) => Number(!a.issuer) - Number(!b.issuer)
            || (Number(b.row.source_year) || 0) - (Number(a.row.source_year) || 0)
            || Number(b.row.id) - Number(a.row.id));
    const out = [];
    const chosen = [];
    const taken = new Set();
    for (const level of levels) {
        const phrase = new RegExp(`\\b${level}s?\\b`);
        for (const { row, issuer } of ranked) {
            if (out.length >= limit) return out;
            const title = normalise(row.title);
            if (!phrase.test(title) || taken.has(title)) continue;
            if (COMMENTARY.test(String(row.title).toLowerCase()) || isSideSubject(row.title, query)) continue;
            if (issuer) {
                const candidate = { issuer, words: subjectWords(row.title), year: Number(row.source_year) || 0 };
                if (alreadyChosen(candidate, chosen)) continue;
                chosen.push(candidate);
            }
            taken.add(title);
            out.push(row);
        }
    }
    return out;
}

module.exports = { matchLibraryGuidelines, conditionLevels, isSideSubject, normalise };
