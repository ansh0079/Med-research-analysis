'use strict';

const { isGuideline } = require('../../server/services/evidenceBouquet/articleClassifiers');
const { isOffTopic } = require('../../server/services/evidenceBouquet/queryRelevance');

const g = (title, pubtype = []) => isGuideline({ title, pubtype });

describe('guideline label', () => {
    test('guidelines, consensus documents and named consensuses count', () => {
        expect(g('EASL Clinical Practice Guidelines on acute-on-chronic liver failure.', ['Practice Guideline'])).toBe(true);
        expect(g('KDIGO clinical practice guidelines for acute kidney injury.', ['Journal Article'])).toBe(true);
        expect(g('Consensus document on acute-on-chronic liver failure established by the Mexican Association')).toBe(true);
        expect(g('Acute-on-chronic liver failure (ACLF): the Kyoto Consensus - steps from Asia')).toBe(true);
        expect(g('Acute kidney disease and renal recovery: consensus report of the ADQI 16 Workgroup.')).toBe(true);
    });

    test('papers about guidelines, opinion pieces and summaries do not', () => {
        expect(g('A consensus definition for ACLF - The need of the hour?')).toBe(false);
        expect(g('Adherence to sepsis guidelines in the emergency department')).toBe(false);
        expect(g('Guideline-directed medical therapy in HFrEF', ['Review'])).toBe(false);
        expect(g('Summary of 2021 ESC Guidelines on cardiac pacing', ['Review'])).toBe(false);
        expect(g('Controversies in acute kidney injury: conclusions from a KDIGO Conference', ['Consensus Development Conference'])).toBe(false);
        expect(g('Sepsis guidelines', ['Comment'])).toBe(false);
        expect(g('Severe sepsis and septic shock.', ['Review'])).toBe(false);
        expect(g('Corrigendum to: 2021 ESC Guidelines for the diagnosis and treatment of heart failure')).toBe(false);
        expect(g('Clinical practice guideline on correction of hyponatraemia')).toBe(true);
    });
});

describe('stored rows with a non-text date', () => {
    const { sanitizeArticleOutput } = require('../../server/utils/articles');

    test('do not crash the search', () => {
        expect(sanitizeArticleOutput({ title: 'RA', pubdate: 2021 }).pubdate).toBe('2021');
        expect(sanitizeArticleOutput({ title: 'RA', pubdate: new Date('2020-05-01T00:00:00Z') }).pubdate).toBe('2020-05-01');
        expect(sanitizeArticleOutput({ title: 'RA' }).pubdate).toBeUndefined();
    });
});

describe('veterinary results', () => {
    test('are off topic unless the query is about animals', () => {
        expect(isOffTopic({ title: '2026 AAHA Diabetes Management Guidelines for Cats.' }, 'diabetic ketoacidosis')).toBe(true);
        expect(isOffTopic({ title: 'Diabetes in cats: AAHA guidelines' }, 'diabetes in cats')).toBe(false);
    });
});
