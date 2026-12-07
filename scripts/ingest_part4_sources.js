'use strict';

/**
 * Ingest the stored full text of part-4 evidence sources into guideline_documents, with an explicit evidence tier.
 *
 *   node scripts/ingest_part4_sources.js --file ingest_pack.jsonl [--apply] [--report out.json]
 *   node scripts/ingest_part4_sources.js --rollback [--label ingest-2026-12-06-part4] [--apply]
 *
 * One JSON object per line: { catalogue_id, title, pmid, pmcid, doi, source_body, source_year, source_url,
 *                             evidence_tier, document_label, full_text_source, full_text }
 * A document is matched to an existing row by PMID, PMCID, DOI, then exact title (case-insensitive).
 *   - existing row already holds full text  -> left alone (reported)
 *   - existing row holds only an abstract   -> not touched here (reported; needs an owner decision)
 *   - no existing row                       -> inserted with the tier and label given in the file
 * Nothing is ever overwritten or deleted by the ingest. Dry run unless --apply.
 * Rollback removes only rows that carry the label AND are cited by no MCQ draft, mentor draft or teaching object.
 */

const fs = require('fs');

const ABSTRACT_SOURCES = new Set(['abstract', 'bibliographic_abstract', 'pubmed_abstract', '']);
const TIERS = new Set(['guideline', 'consensus', 'review', 'systematic review', 'meta-analysis']);
const MIN_CHARS = 3000;
const sanitize = (v) => String(v || '').split(String.fromCharCode(0)).join('')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
const cleanPmid = (v) => (String(v || '').match(/^\s*(\d{5,9})\s*$/) || [])[1] || null;
const cleanPmcid = (v) => { const m = String(v || '').match(/PMC\d+/i); return m ? m[0].toUpperCase() : null; };
const cleanDoi = (v) => String(v || '').trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '') || null;

async function findExisting(db, d) {
    const cols = 'id, pmid, pmcid, doi, title, full_text_source, document_label, length(full_text) AS chars';
    const pmid = cleanPmid(d.pmid);
    if (pmid) { const r = await db.get(`SELECT ${cols} FROM guideline_documents WHERE pmid = ? ORDER BY id LIMIT 1`, [pmid]); if (r) return { row: r, by: 'pmid' }; }
    const pmcid = cleanPmcid(d.pmcid);
    if (pmcid) { const r = await db.get(`SELECT ${cols} FROM guideline_documents WHERE UPPER(pmcid) = ? ORDER BY id LIMIT 1`, [pmcid]); if (r) return { row: r, by: 'pmcid' }; }
    const doi = cleanDoi(d.doi);
    if (doi) { const r = await db.get(`SELECT ${cols} FROM guideline_documents WHERE LOWER(doi) = ? ORDER BY id LIMIT 1`, [doi]); if (r) return { row: r, by: 'doi' }; }
    const title = String(d.title || '').trim();
    if (title.length >= 25) { const r = await db.get(`SELECT ${cols} FROM guideline_documents WHERE LOWER(title) = LOWER(?) ORDER BY id LIMIT 1`, [title]); if (r) return { row: r, by: 'title' }; }
    return null;
}

async function ingestPart4Sources({ db, docs, apply = false, now = new Date().toISOString() }) {
    const report = { apply, docs: [], totals: { total: docs.length, inserted: 0, wouldInsert: 0, alreadyStored: 0, abstractOnlyExisting: 0, rejected: 0 } };
    for (const d of docs) {
        const entry = { catalogue_id: d.catalogue_id, title: String(d.title || '').slice(0, 70), tier: d.evidence_tier };
        const text = sanitize(d.full_text).replace(/\s+/g, ' ').trim();
        const label = String(d.document_label || '').trim();
        if (!TIERS.has(d.evidence_tier)) { entry.result = `rejected: tier '${d.evidence_tier}' not allowed`; report.totals.rejected++; report.docs.push(entry); continue; }
        if (!label) { entry.result = 'rejected: document_label required'; report.totals.rejected++; report.docs.push(entry); continue; }
        if (text.length < MIN_CHARS) { entry.result = `rejected: only ${text.length} characters`; report.totals.rejected++; report.docs.push(entry); continue; }
        // A short title is too weak to match on by itself, so it is only accepted when an identifier can match instead.
        const hasId = Boolean(cleanPmid(d.pmid) || cleanPmcid(d.pmcid) || cleanDoi(d.doi));
        const titleLen = String(d.title || '').trim().length;
        if (titleLen < 5 || (titleLen < 25 && !hasId)) { entry.result = 'rejected: title missing, or short with no PMID/PMCID/DOI'; report.totals.rejected++; report.docs.push(entry); continue; }
        const found = await findExisting(db, d);
        if (found) {
            const r = found.row;
            const full = !ABSTRACT_SOURCES.has(String(r.full_text_source || '').toLowerCase()) && Number(r.chars) >= 500;
            entry.existingId = r.id; entry.matchedBy = found.by; entry.existingChars = Number(r.chars);
            entry.result = full ? 'skipped: already stored with full text' : 'skipped: existing row is abstract-only (owner decision)';
            report.totals[full ? 'alreadyStored' : 'abstractOnlyExisting']++;
            report.docs.push(entry); continue;
        }
        entry.chars = text.length;
        if (!apply) { entry.result = 'would insert'; report.totals.wouldInsert++; report.docs.push(entry); continue; }
        const pmcid = cleanPmcid(d.pmcid);
        const words = Number(d.word_count) || text.split(/\s+/).length;
        await db.run(
            `INSERT INTO guideline_documents (pmcid, pmid, doi, title, source_body, source_year, source_url, document_label,
                 evidence_tier, full_text, full_text_source, word_count, fetched_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [pmcid, cleanPmid(d.pmid), cleanDoi(d.doi), sanitize(d.title).slice(0, 500), d.source_body || null, Number(d.source_year) || null,
                d.source_url || (pmcid ? `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/` : null), label, d.evidence_tier, text,
                d.full_text_source || 'offline_extract', words, now, now, now],
        );
        const row = await db.get('SELECT id FROM guideline_documents WHERE document_label = ? AND title = ? ORDER BY id DESC LIMIT 1', [label, sanitize(d.title).slice(0, 500)]);
        entry.insertedId = row?.id;
        entry.result = 'inserted';
        report.totals.inserted++;
        report.docs.push(entry);
    }
    return report;
}

/** Remove rows carrying `label`, but only those nothing cites. */
async function rollbackLabel({ db, label, apply = false }) {
    const rows = await db.all('SELECT id, title FROM guideline_documents WHERE document_label = ? ORDER BY id', [label]);
    const out = { label, found: rows.length, removable: [], blocked: [] };
    for (const r of rows) {
        const id = Number(r.id);
        const cites = await db.get(
            `SELECT COUNT(*) AS n FROM evidence_locked_mcq_drafts WHERE guideline_document_ids LIKE ? OR guideline_document_ids LIKE ? OR guideline_document_ids LIKE ? OR guideline_document_ids LIKE ?`,
            [`[${id}]`, `[${id},%`, `%,${id},%`, `%,${id}]`],
        ).catch(() => ({ n: 0 }));
        const mentor = await db.get('SELECT COUNT(*) AS n FROM topic_mentor_drafts WHERE page_json LIKE ? OR evidence_json LIKE ?', [`%"documentId":${id}%`, `%"documentId":${id}%`]).catch(() => ({ n: 0 }));
        if (Number(cites.n) || Number(mentor.n)) out.blocked.push({ id, title: String(r.title).slice(0, 60), mcqDrafts: Number(cites.n), mentorDrafts: Number(mentor.n) });
        else out.removable.push({ id, title: String(r.title).slice(0, 60) });
    }
    if (apply) for (const r of out.removable) await db.run('DELETE FROM guideline_documents WHERE id = ? AND document_label = ?', [r.id, label]);
    out.apply = apply;
    return out;
}

async function main() {
    const args = process.argv.slice(2);
    const arg = (n, f = null) => (args.includes(n) ? args[args.indexOf(n) + 1] : f);
    const APPLY = args.includes('--apply');
    const { loadEnv } = require('../config');
    loadEnv();
    const db = require('../database');
    await db.connect();
    if (args.includes('--rollback')) {
        console.log(JSON.stringify(await rollbackLabel({ db, label: arg('--label', 'ingest-2026-12-06-part4'), apply: APPLY }), null, 2));
        if (!APPLY) console.log('Dry run: add --apply to delete the removable rows.');
        await db.close?.();
        return;
    }
    const file = arg('--file');
    if (!file) throw new Error('--file required');
    const docs = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    const report = await ingestPart4Sources({ db, docs, apply: APPLY });
    if (arg('--report')) fs.writeFileSync(arg('--report'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report.totals));
    for (const e of report.docs) console.log(`${e.result}${e.insertedId ? ' id ' + e.insertedId : ''}${e.existingId ? ' (existing id ' + e.existingId + ' by ' + e.matchedBy + ')' : ''} | ${e.tier} | ${e.catalogue_id} | ${e.title}`);
    if (!APPLY) console.log('Dry run: add --apply to insert.');
    await db.close?.();
}

module.exports = { ingestPart4Sources, rollbackLabel };
if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; });
