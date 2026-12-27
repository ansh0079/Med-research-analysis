'use strict';

const { extractClinicalAliasesList, buildTopicKnowledgeAliasesJson } = require('../../server/utils/topicClinicalAliases');

describe('topicClinicalAliases', () => {
    test('extracts base condition, acronym, and sub-clauses from compound title with colons', () => {
        const topic = 'Amyotrophic Lateral Sclerosis (ALS): El Escorial criteria, riluzole, non-invasive ventilation';
        const aliases = extractClinicalAliasesList(topic);

        expect(aliases).toContain('amyotrophic lateral sclerosis');
        expect(aliases).toContain('als');
        expect(aliases).not.toContain('el escorial criteria');
        expect(aliases).not.toContain('riluzole');
        expect(aliases).not.toContain('non-invasive ventilation');
    });

    test('extracts acronym and condition without colons', () => {
        const topic = 'Diabetic ketoacidosis DKA: fluid protocols, insulin infusion, potassium replacement';
        const aliases = extractClinicalAliasesList(topic);

        expect(aliases).toContain('diabetic ketoacidosis');
        expect(aliases).toContain('dka');
        expect(aliases).not.toContain('fluid protocols');
    });

    test('extracts condition from treatment phrase without colon', () => {
        const topic = 'Alcohol withdrawal benzodiazepine treatment';
        const aliases = extractClinicalAliasesList(topic);

        expect(aliases).toContain('alcohol withdrawal');
    });

    test('buildTopicKnowledgeAliasesJson returns valid JSON array', () => {
        const json = buildTopicKnowledgeAliasesJson('Bacterial meningitis: empirical antibiotics');
        const parsed = JSON.parse(json);

        expect(Array.isArray(parsed)).toBe(true);
        expect(parsed).toContain('bacterial meningitis');
        expect(parsed).not.toContain('empirical antibiotics');
    });
});

describe('vague and fragment search names', () => {
    const { extractClinicalAliasesList, isSafePrefixMatch } = require('../../server/utils/topicClinicalAliases');

    test('a page does not claim a word cut out of its title', () => {
        const aliases = extractClinicalAliasesList('Sedation in ICU');
        expect(aliases).not.toContain('icu');
    });

    test('mentioning a condition does not give the page its synonyms', () => {
        expect(extractClinicalAliasesList('Corticosteroids in sepsis')).not.toContain('septic shock');
        expect(extractClinicalAliasesList('Sepsis')).toContain('septic shock');
    });

    test('prefix match needs a whole word, a specific query and no narrower context', () => {
        expect(isSafePrefixMatch('ra', 'raynaud s phenomenon')).toBe(false);
        expect(isSafePrefixMatch('diagnosis', 'diagnosis and management of alcoholic hepatitis')).toBe(false);
        expect(isSafePrefixMatch('rheumatoid arthritis', 'rheumatoid arthritis in pregnancy')).toBe(false);
        expect(isSafePrefixMatch('myasthenia gravis', 'myasthenia gravis targeted immunotherapy')).toBe(true);
    });
});
