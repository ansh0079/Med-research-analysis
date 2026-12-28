'use strict';

const { queryMatchScore, isOffTopic } = require('../../server/services/evidenceBouquet/queryRelevance');
const { evaluateEligibility, rankArticlesWithinLanes } = require('../../server/services/search/evidenceLanes');
const { originalConditionTerms, originalWeakAnchorTerms } = require('../../server/utils/conditionQuery');
const { matchLandmarkTrials } = require('../../server/services/unifiedEvidenceSearch/landmarkTrials');
const { clinicalQueryPinnedPmids } = require('../../server/services/unifiedEvidenceSearch');
const { trials } = require('../../server/config/landmarkTrials.json');

const HFPEF = 'SGLT2 inhibitors in heart failure with preserved ejection fraction';
const paper = (title, extra = {}) => ({ title, abstract: '', ...extra });
const names = (query) => matchLandmarkTrials(query).map((t) => t.name);

describe('queryMatchScore specificity', () => {
    test('a paper naming everything asked scores above one missing a concept', () => {
        const query = 'albumin dose in spontaneous bacterial peritonitis';
        const exact = queryMatchScore(paper('Albumin dosing in spontaneous bacterial peritonitis'), query);
        const partial = queryMatchScore(paper('Vitamin D deficiency and spontaneous bacterial peritonitis'), query);
        expect(exact).toBeGreaterThan(partial);
        expect(partial).toBeLessThan(0.85);
    });

    test('a paper on the opposite patients scores zero and is not eligible, even as a pinned trial', () => {
        const dapaHf = paper('Dapagliflozin in Patients with Heart Failure and Reduced Ejection Fraction.', { _pinnedLandmark: true });
        expect(queryMatchScore(dapaHf, HFPEF)).toBe(0);
        expect(isOffTopic(dapaHf, HFPEF)).toBe(true);
        expect(evaluateEligibility(dapaHf, { query: HFPEF })).toMatchObject({ eligible: false, rejectionReason: 'opposite_subject' });
    });

    test.each([
        ['Dapagliflozin in Heart Failure with Mildly Reduced or Preserved Ejection Fraction', HFPEF],
        ['Type 1 and type 2 diabetes: glucose targets', 'type 1 diabetes glucose target'],
        ['Management of non-ST-elevation myocardial infarction', 'nstemi management'],
    ])('a title covering both sides, or the asked side, is kept: %s', (title, query) => {
        expect(queryMatchScore(paper(title), query)).toBeGreaterThan(0.5);
    });

    test('a drug class matches its members', () => {
        expect(queryMatchScore(paper('Empagliflozin in Heart Failure with a Preserved Ejection Fraction'), HFPEF)).toBeGreaterThan(0.85);
    });

    test('question words are not subjects, but abbreviations that look like words are', () => {
        expect(originalConditionTerms('when to start anticoagulation after stroke')).toEqual(['anticoagulation', 'stroke']);
        expect(originalWeakAnchorTerms('how is it done')).toEqual([]);
        expect(originalConditionTerms('ALL induction')).toContain('all');
    });

    test('inside a group, papers on the exact question come before newer loosely related ones', () => {
        const rows = [
            paper('Proton pump inhibitors in spontaneous bacterial peritonitis', { uid: 'loose', year: 2026, _evidenceLane: 'supporting' }),
            paper('Albumin dose in spontaneous bacterial peritonitis', { uid: 'exact-old', year: 2019, _evidenceLane: 'supporting' }),
            paper('Albumin dose for spontaneous bacterial peritonitis', { uid: 'exact-new', year: 2023, _evidenceLane: 'supporting' }),
        ];
        const out = rankArticlesWithinLanes(rows, { laneRanking: 'v1', queryContext: { query: 'albumin dose in spontaneous bacterial peritonitis' } });
        expect(out.map((a) => a.uid)).toEqual(['exact-new', 'exact-old', 'loose']);
    });
});

describe('landmark trials', () => {
    test('every trial has a PMID, a title and working patterns', () => {
        for (const trial of trials) {
            expect(trial.pmid).toMatch(/^\d{7,8}$/);
            expect(trial.title.length).toBeGreaterThan(20);
            expect(() => [new RegExp(trial.condition, 'i'), new RegExp(trial.topic, 'i')]).not.toThrow();
        }
        expect(new Set(trials.map((t) => t.pmid)).size).toBe(trials.length);
    });

    test('pinned by condition and topic', () => {
        expect(names(HFPEF)).toEqual(['EMPEROR-Preserved', 'DELIVER']);
        expect(names('temperature control after cardiac arrest')).toContain('TTM2');
        expect(names('albumin dose in spontaneous bacterial peritonitis')).toEqual(['Sort 1999']);
        expect(names('ACLF')).toEqual(['CANONIC']);
    });

    test('a question about another aspect of the condition gets no pin', () => {
        expect(names('antibiotics for spontaneous bacterial peritonitis')).toEqual([]);
        expect(names('nutrition in alcoholic hepatitis')).toEqual([]);
        expect(names('sepsis in pregnancy')).toEqual([]);
        expect(names('rheumatoid arthritis')).toEqual([]);
    });

    test('reduced ejection fraction trials are pinned only for that question', () => {
        expect(clinicalQueryPinnedPmids(HFPEF)).not.toContain('31535829');
        expect(clinicalQueryPinnedPmids('SGLT2 inhibitors heart failure reduced ejection fraction')).toContain('31535829');
    });
});
