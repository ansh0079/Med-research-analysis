#!/usr/bin/env node
'use strict';

/**
 * Pass/fail check of six live searches, taken from the 2026-12-27 review of the top 12 results.
 * Usage: node scripts/check-six-searches.js [baseUrl]
 * Read-only. Live PubMed/OpenAlex results move, so do not run it back-to-back to compare changes.
 */

const BASE = process.argv[2] || 'https://signalmd.co';

const CASES = [
    {
        query: 'alcoholic hepatitis',
        guideline: /alcohol.*liver disease/i,
        landmarks: { STOPAH: /prednisolone or pentoxifylline/i },
    },
    {
        query: 'ACLF',
        guideline: /EASL.*acute-on-chronic liver failure/i,
        landmarks: {},
    },
    {
        query: 'rheumatoid arthritis',
        guideline: /(EULAR|American College of Rheumatology|APLAR).*rheumatoid arthritis|rheumatoid arthritis.*(NICE|management)/i,
        present: { 'ACR treatment guideline': /American College of Rheumatology Guideline for the Treatment of Rheumatoid/i },
        offTopic: /interstitial lung/i,
        landmarks: {},
    },
    {
        query: 'SGLT2 inhibitors in heart failure with preserved ejection fraction',
        guideline: /heart failure/i,
        offTopic: /(?<!or )reduced ejection fraction(?!.*preserved)/i,
        landmarks: { DELIVER: /mildly reduced or preserved ejection fraction\.?$|DELIVER trial/i, 'EMPEROR-Preserved': /empagliflozin in heart failure with a preserved/i },
    },
    {
        query: 'temperature control after cardiac arrest',
        guideline: /temperature control after cardiac arrest|post-?cardiac arrest care/i,
        offTopic: /pa?ediatric|children/i,
        landmarks: { TTM2: /hypothermia versus normothermia after out-of-hospital/i },
    },
    {
        query: 'albumin dose in spontaneous bacterial peritonitis',
        guideline: /(ascites|spontaneous bacterial peritonitis).*(hepatorenal|guidance|guideline)/i,
        landmarks: { 'Sort 1999': /intravenous albumin on renal impairment/i },
    },
];

const isGuideline = (a) => (a.pubtype || []).some((t) => /guideline/i.test(t))
    || /guideline|guidance|consensus|recommendations/i.test(a.title || '');

async function run() {
    let failed = 0;
    const report = (query, name, ok) => {
        if (!ok) failed += 1;
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${query} :: ${name}`);
    };
    for (const c of CASES) {
        const res = await fetch(`${BASE}/api/search?q=${encodeURIComponent(c.query)}&limit=${process.env.LIMIT || 12}`);
        if (!res.ok) { report(c.query, `HTTP ${res.status}`, false); continue; }
        const articles = (await res.json()).articles || [];
        const first = articles[0] || {};
        report(c.query, 'first result is the right guideline', isGuideline(first) && c.guideline.test(first.title || ''));
        const has = (re) => articles.some((a) => re.test(a.title || ''));
        for (const [name, re] of Object.entries(c.present || {})) report(c.query, name, has(re));
        if (c.offTopic) report(c.query, 'no side subject in top 5', !articles.slice(0, 5).some((a) => c.offTopic.test(a.title || '')));
        for (const [name, re] of Object.entries(c.landmarks)) report(c.query, `landmark ${name}`, has(re));
        await new Promise((r) => setTimeout(r, 8000));
    }
    console.log(`\n${failed} failed`);
    process.exit(failed ? 1 : 0);
}

run().catch((err) => { console.error(err); process.exit(1); });
