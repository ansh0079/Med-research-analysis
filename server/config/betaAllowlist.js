'use strict';

const fs = require('fs');
const path = require('path');

const ALLOWLIST_PATH = path.join(__dirname, 'betaAllowlist.json');

let cachedSet = null;
let cachedMode = null;

function normalizeTopicKey(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function getBetaAllowlistMode() {
    const mode = String(process.env.BETA_ALLOWLIST_MODE || 'off').trim().toLowerCase();
    if (mode === 'enforce' || mode === 'advisory') return mode;
    return 'off';
}

function loadBetaAllowlistSet() {
    if (cachedSet) return cachedSet;
    const set = new Set();
    try {
        if (fs.existsSync(ALLOWLIST_PATH)) {
            const parsed = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
            const topics = Array.isArray(parsed) ? parsed : (parsed.topics || []);
            for (const entry of topics) {
                const name = typeof entry === 'string' ? entry : entry?.display_name;
                const key = normalizeTopicKey(name);
                if (key) set.add(key);
            }
        }
    } catch {
        // Fail open only when explicitly disabled; enforce callers handle empty set via mode check.
    }
    cachedSet = set;
    cachedMode = getBetaAllowlistMode();
    return set;
}

function isTopicAllowedInBeta(topicName) {
    const mode = getBetaAllowlistMode();
    if (mode === 'off') return true;
    const key = normalizeTopicKey(topicName);
    if (!key) return mode !== 'enforce';
    const allow = loadBetaAllowlistSet();
    if (allow.size === 0) return mode !== 'enforce';
    const allowed = allow.has(key);
    return mode === 'advisory' ? true : allowed;
}

function checkBetaTopicAccess(topicName) {
    const mode = getBetaAllowlistMode();
    const key = normalizeTopicKey(topicName);
    const allow = loadBetaAllowlistSet();
    const inAllowlist = key ? allow.has(key) : false;
    return {
        mode,
        inAllowlist,
        allowed: mode === 'enforce' ? (allow.size > 0 && inAllowlist) : true,
        allowlistSize: allow.size,
        loadedWithMode: cachedMode,
    };
}

function resetBetaAllowlistCache() {
    cachedSet = null;
    cachedMode = null;
}

module.exports = {
    ALLOWLIST_PATH,
    normalizeTopicKey,
    getBetaAllowlistMode,
    loadBetaAllowlistSet,
    isTopicAllowedInBeta,
    checkBetaTopicAccess,
    resetBetaAllowlistCache,
};
