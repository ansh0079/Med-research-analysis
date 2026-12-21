'use strict';

/**
 * Which spaced-repetition card an answered question belongs to. Exactly one, or none.
 *
 * A study-outline node keeps its own card, because due reviews are targeted by outline node. A curated bank id
 * (`curated:<set>:<position>`) is only a position and shifts when a question is withdrawn, so those questions are
 * scheduled by claim.
 */
function reviewCardNodeId(attempt = {}) {
    const outline = String(attempt.outlineNodeId || '').trim();
    const claim = String(attempt.claimKey || '').trim();
    if (outline && !(claim && outline.startsWith('curated:'))) return outline;
    return claim ? `claim:${claim}` : null;
}

module.exports = { reviewCardNodeId };
