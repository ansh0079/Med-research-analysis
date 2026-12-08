'use strict';

/**
 * Make topic_documents the single topic <-> document list, from an owner-approved file, and apply approved evidence-tier relabels.
 *
 *   node scripts/reconcile_topic_documents.js --links links.jsonl [--tiers tiers.jsonl] --label LABEL [--apply] [--report out.json]
 *   node scripts/reconcile_topic_documents.js --rollback --label LABEL [--apply]
 *
 * links.jsonl, one object per line:
 *   { topic_id, topic, guideline_document_id, pmid_key, doc_kind, fit, note, review_state: confirmed|unreviewed|rejected }
 *   pmid_key is the document's PMID, or "DOC<id>" when it has none (the table's existing convention).
 * tiers.jsonl: { id, from_tier, to_tier }  (applied only while the row still has from_tier)
 *
 * Per link: an existing row for the same topic and document (matched by guideline_document_id, or pmid = pmid_key) is updated;
 * otherwise a row is inserted. Further rows for the same topic and document are marked rejected as duplicates. Nothing is deleted.
 * Dry run unless --apply. Apply first copies topic_documents and the touched guideline_documents tiers into backup tables
 * named after the label; --rollback restores from them (rows inserted by the label are removed).
 */

const fs = require('fs');

const STATES = new Set(['confirmed', 'unreviewed', 'rejected']);
const safeLabel = (l) => String(l || '').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);
const backupNames = (label) => ({ links: `topic_documents_bk_${safeLabel(label)}`, tiers: `guideline_tier_bk_${safeLabel(label)}` });
const readJsonl = (file) => fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

async function reconcileTopicDocuments({ db, links, tiers = [], label, apply = false, now = new Date().toISOString() }) {
    if (!label) throw new Error('label required');
    const report = { apply, label, totals: { links: links.length, insert: 0, update: 0, unchanged: 0, duplicatesMarked: 0, invalid: 0,
        reviewerConfirmedNowRejected: 0, tiersRelabel: 0, tiersSkipped: 0 }, samples: { insert: [], update: [], duplicate: [], invalid: [], overridden: [] } };
    const sample = (k, v) => { if (report.samples[k].length < 15) report.samples[k].push(v); };
    const bk = backupNames(label);

    if (apply) {
        await db.run(`CREATE TABLE ${bk.links} AS SELECT * FROM topic_documents`);
        await db.run(`CREATE TABLE ${bk.tiers} (id INTEGER, evidence_tier TEXT)`);
    }

    for (const l of links) {
        const docId = Number(l.guideline_document_id) || null;
        const key = String(l.pmid_key || '').trim();
        if (!l.topic_id || !docId || !key || !STATES.has(l.review_state)) { report.totals.invalid++; sample('invalid', l); continue; }
        const rows = await db.all(
            'SELECT id, pmid, guideline_document_id, review_state, doc_kind, reviewed_by FROM topic_documents WHERE topic_id = ? AND (guideline_document_id = ? OR pmid = ?) ORDER BY id',
            [String(l.topic_id), docId, key],
        );
        const reviewedBy = l.review_state === 'unreviewed' ? null : `owner-rules:${label}`;
        if (!rows.length) {
            report.totals.insert++; sample('insert', { topic: l.topic, doc: docId, state: l.review_state });
            if (apply) {
                await db.run(
                    `INSERT INTO topic_documents (topic_id, topic, pmid, doc_kind, fit, source_batch, note, review_state, reviewed_by, reviewed_at,
                         created_at, updated_at, guideline_document_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [String(l.topic_id), l.topic || '', key, l.doc_kind || null, l.fit || null, label, l.note || null, l.review_state,
                        reviewedBy, reviewedBy ? now : null, now, now, docId],
                );
            }
            continue;
        }
        const [keep, ...dups] = rows;
        const changed = keep.review_state !== l.review_state || Number(keep.guideline_document_id) !== docId || (l.doc_kind && keep.doc_kind !== l.doc_kind);
        if (keep.review_state === 'confirmed' && l.review_state === 'rejected' && keep.reviewed_by && !String(keep.reviewed_by).startsWith('owner-rules:')) {
            report.totals.reviewerConfirmedNowRejected++; sample('overridden', { id: keep.id, topic: l.topic, doc: docId, note: l.note });
        }
        if (changed) {
            report.totals.update++; sample('update', { id: keep.id, topic: l.topic, doc: docId, from: keep.review_state, to: l.review_state });
            if (apply) {
                await db.run(
                    `UPDATE topic_documents SET review_state = ?, guideline_document_id = ?, doc_kind = COALESCE(?, doc_kind), note = ?,
                         reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`,
                    [l.review_state, docId, l.doc_kind || null, l.note || null, reviewedBy || keep.reviewed_by, reviewedBy ? now : null, now, keep.id],
                );
            }
        } else report.totals.unchanged++;
        for (const d of dups) {
            if (d.review_state === 'rejected') continue;
            report.totals.duplicatesMarked++; sample('duplicate', { id: d.id, keep: keep.id, topic: l.topic });
            if (apply) {
                await db.run('UPDATE topic_documents SET review_state = ?, note = ?, updated_at = ? WHERE id = ?',
                    ['rejected', `duplicate of row ${keep.id} (${label})`, now, d.id]);
            }
        }
    }

    for (const t of tiers) {
        const row = await db.get('SELECT id, evidence_tier FROM guideline_documents WHERE id = ?', [Number(t.id)]);
        if (!row || String(row.evidence_tier || '') !== String(t.from_tier || '') || !t.to_tier) { report.totals.tiersSkipped++; continue; }
        report.totals.tiersRelabel++;
        if (apply) {
            await db.run(`INSERT INTO ${bk.tiers} (id, evidence_tier) VALUES (?, ?)`, [row.id, row.evidence_tier]);
            await db.run('UPDATE guideline_documents SET evidence_tier = ?, updated_at = ? WHERE id = ? AND evidence_tier = ?', [t.to_tier, now, row.id, row.evidence_tier]);
        }
    }
    return report;
}

/** Restore topic_documents and the relabelled tiers from the label's backup tables. */
async function rollbackReconcile({ db, label, apply = false, now = new Date().toISOString() }) {
    const bk = backupNames(label);
    const inserted = await db.all('SELECT id FROM topic_documents WHERE source_batch = ?', [label]);
    const backedUp = await db.all(`SELECT * FROM ${bk.links}`);
    const tiers = await db.all(`SELECT id, evidence_tier FROM ${bk.tiers}`);
    const out = { label, removeInserted: inserted.filter((r) => !backedUp.some((b) => b.id === r.id)).length, restoreRows: backedUp.length, restoreTiers: tiers.length, apply };
    if (!apply) return out;
    const backedIds = new Set(backedUp.map((b) => b.id));
    for (const r of inserted) if (!backedIds.has(r.id)) await db.run('DELETE FROM topic_documents WHERE id = ? AND source_batch = ?', [r.id, label]);
    for (const b of backedUp) {
        await db.run(`UPDATE topic_documents SET review_state = ?, guideline_document_id = ?, doc_kind = ?, note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
                      WHERE id = ?`, [b.review_state, b.guideline_document_id, b.doc_kind, b.note, b.reviewed_by, b.reviewed_at, b.updated_at || now, b.id]);
    }
    for (const t of tiers) await db.run('UPDATE guideline_documents SET evidence_tier = ? WHERE id = ?', [t.evidence_tier, t.id]);
    return out;
}

async function main() {
    const args = process.argv.slice(2);
    const arg = (n, f = null) => (args.includes(n) ? args[args.indexOf(n) + 1] : f);
    const APPLY = args.includes('--apply');
    const label = arg('--label');
    const { loadEnv } = require('../config');
    loadEnv();
    const db = require('../database');
    await db.connect();
    if (args.includes('--rollback')) {
        console.log(JSON.stringify(await rollbackReconcile({ db, label, apply: APPLY }), null, 2));
        if (!APPLY) console.log('Dry run: add --apply to restore.');
        await db.close?.();
        return;
    }
    const links = readJsonl(arg('--links'));
    const tiers = arg('--tiers') ? readJsonl(arg('--tiers')) : [];
    const report = await reconcileTopicDocuments({ db, links, tiers, label, apply: APPLY });
    if (arg('--report')) fs.writeFileSync(arg('--report'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report.totals, null, 2));
    if (!APPLY) console.log('Dry run: add --apply to write (backup tables are created first).');
    await db.close?.();
}

module.exports = { reconcileTopicDocuments, rollbackReconcile };
if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; });
