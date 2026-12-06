#!/usr/bin/env node
'use strict';

/**
 * Publish needs_review mentor drafts of one source batch to learners as evidence_verified pages.
 *
 *   node scripts/publish_cleared_mentor_drafts.js [--batch 'common257-batch7%'] [--apply]
 *   node scripts/publish_cleared_mentor_drafts.js --republish [--batch '%'] [--apply]
 *
 * publishDraft re-runs the evidence clearance for each draft and refuses one that does not clear, so a
 * failed draft is reported and skipped. The page it replaces is stored on the draft (previous_knowledge_json)
 * for rollback. Export topic_knowledge for the affected topics first if you also want an off-server copy.
 * Dry run unless --apply is given; the dry run evaluates clearance so it reports what would publish.
 *
 * --republish handles drafts that were published once, then rebuilt and returned to needs_review (published_at is kept).
 * It selects only those rows and, with --apply, first copies the live topic_knowledge rows of the affected topics to
 * topic_knowledge_bak_republish_<UTC timestamp> (one table per run) so the replaced pages can be restored.
 */

const { loadEnv } = require('../config');
loadEnv();
const { publishDraft } = require('../server/services/topicMentorDrafts');
const { evaluateMentorEvidenceClearance } = require('../server/services/mentorEvidenceClearanceService');

const args = process.argv.slice(2);
const arg = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const APPLY = args.includes('--apply');
const REPUBLISH = args.includes('--republish');

async function backupLivePages(db, topics) {
    // One table per run: a date-only name made a second run on the same day skip its backup silently.
    const table = `topic_knowledge_bak_republish_${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 17)}`;
    const marks = topics.map(() => '?').join(',');
    await db.run(`CREATE TABLE ${table} AS SELECT * FROM topic_knowledge WHERE LOWER(topic) IN (${marks})`, topics.map((t) => String(t).toLowerCase()));
    const copied = await db.get(`SELECT COUNT(*) AS n FROM ${table}`);
    return { table, rows: Number(copied?.n ?? 0) };
}

async function main() {
    const db = require('../database');
    await db.connect();
    const batch = arg('--batch', REPUBLISH ? '%' : 'common257-batch7%');
    const rows = await db.all(
        `SELECT topic_id, topic, page_json FROM topic_mentor_drafts
         WHERE source_batch LIKE ? AND status = 'needs_review' AND published_at IS ${REPUBLISH ? 'NOT NULL' : 'NULL'} ORDER BY id`,
        [batch],
    );
    const result = { apply: APPLY, republish: REPUBLISH, batch, total: rows.length, wouldPublish: 0, published: 0, failed: [] };
    const cleared = [];
    for (const row of rows) {
        const check = await evaluateMentorEvidenceClearance(db, JSON.parse(row.page_json));
        if (check.cleared) { result.wouldPublish += 1; cleared.push(row); } else {
            result.failed.push({ topic: row.topic, error: `not cleared (${[...new Set((check.failures || []).map((f) => f.code))].join(', ')})` });
        }
    }
    if (APPLY) {
        if (REPUBLISH && cleared.length) result.backup = await backupLivePages(db, cleared.map((r) => r.topic));
        for (const row of cleared) {
            try {
                await publishDraft(db, { topicId: row.topic_id, userId: null, republish: REPUBLISH });
                result.published += 1;
            } catch (err) {
                result.failed.push({ topic: row.topic, error: err.message });
            }
        }
    }
    console.log(JSON.stringify(result, null, 1));
    await db.close?.();
}

main().catch((err) => { console.error(err.message || err); process.exitCode = 1; });
