'use strict';

const { releaseJobClaim } = require('../aiGenerationJobEnqueue');
const logger = require('../../config/logger');

/**
 * Remove finished synopsis jobs for one article, so the next request reaches the
 * stored synopsis (or generates a new one) instead of replaying the job's result.
 * Jobs still queued or running are left alone.
 */
async function dropCompletedSynopsisJobs({ db, cache = null, articleId }) {
    const id = String(articleId || '').trim();
    if (!id || typeof db?.all !== 'function' || typeof db?.run !== 'function') return 0;
    const rows = await db.all(
        `SELECT job_key, result_payload FROM ai_generation_jobs
         WHERE job_type = 'paper_synopsis' AND status = 'completed' AND result_payload LIKE ?`,
        [`%${id.replace(/[\\%_]/g, '')}%`]
    );
    let dropped = 0;
    for (const row of rows) {
        let result;
        try {
            result = typeof row.result_payload === 'string' ? JSON.parse(row.result_payload) : row.result_payload;
        } catch (err) {
            logger.debug({ err, jobKey: row.job_key }, 'unreadable synopsis job result');
            continue;
        }
        // The LIKE only narrows the rows; a shorter id can be contained in a longer one.
        if (result?.articleId !== id) continue;
        await db.run('DELETE FROM ai_generation_jobs WHERE job_key = ?', [row.job_key]);
        await releaseJobClaim(cache, row.job_key);
        dropped += 1;
    }
    return dropped;
}

module.exports = { dropCompletedSynopsisJobs };
