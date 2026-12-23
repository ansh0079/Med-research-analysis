'use strict';

/**
 * Runs the job queue against a real Redis (the "Postgres + Redis" CI job). The other queue tests use the in-memory
 * fallback, so without this a BullMQ upgrade that broke adding, processing or counting jobs would still pass.
 */

const run = process.env.REDIS_URL ? describe : describe.skip;

run('jobQueue against a real Redis', () => {
    let jobQueue;
    const type = `smoke-${Date.now()}`;

    beforeAll(() => {
        jobQueue = require('../../server/services/ops/jobQueue');
        jobQueue.registerJobHandler('digest', type, async (data) => {
            if (data.fail) throw new Error('smoke failure');
            return { doubled: data.n * 2 };
        });
        jobQueue.startWorkers();
    });

    afterAll(async () => {
        await jobQueue.stopWorkers();
        await require('../../cache').close();
    });

    test('a job is processed and its result comes back to the caller', async () => {
        const result = await jobQueue.digestQueue.enqueueNamed(type, { n: 21 }, { wait: true, jobId: `${type}-ok` });
        expect(result).toEqual({ doubled: 42 });
    }, 20000);

    test('a failing job is retried, then reported as failed', async () => {
        await expect(jobQueue.digestQueue.enqueueNamed(type, { fail: true }, { wait: true })).rejects.toThrow('smoke failure');
        const failed = await jobQueue.getRecurringFailedJobs({ minCount: 1 });
        expect(failed.some((item) => item.jobName === type && item.failedReason === 'smoke failure')).toBe(true);
        const status = await jobQueue.getQueueStatus();
        expect(status.digest.backend).toBe('bullmq');
        expect(status.digest.workerRunning).toBe(true);
        expect(status.digest.bullmq.failed).toBeGreaterThan(0);
    }, 30000);
});
