'use strict';

/**
 * Landmark trials to pin for a query (server/config/landmarkTrials.json).
 *
 * A trial is pinned when the query is about its condition and either names its topic ("albumin", "transplant") or adds
 * nothing beyond the condition. A question about another aspect of the same condition does not get it.
 */

const { trials } = require('../../config/landmarkTrials.json');
const { originalConditionTerms } = require('../../utils/conditionQuery');

const RULES = trials.map((trial) => ({
    ...trial,
    conditionRe: new RegExp(trial.condition, 'i'),
    topicRe: new RegExp(trial.topic, 'i'),
}));

/** True when nothing but generic words is left once the condition is taken out. */
function isBroadQuery(query, conditionRe) {
    const rest = String(query || '').replace(new RegExp(conditionRe.source, 'gi'), ' ');
    return originalConditionTerms(rest).length === 0;
}

function matchLandmarkTrials(query) {
    const text = String(query || '');
    return RULES.filter((rule) => rule.conditionRe.test(text)
        && (rule.topicRe.test(text) || (!rule.topicRequired && isBroadQuery(text, rule.conditionRe))));
}

function landmarkTrialPmids(query) {
    return matchLandmarkTrials(query).map((rule) => rule.pmid);
}

module.exports = { matchLandmarkTrials, landmarkTrialPmids };
