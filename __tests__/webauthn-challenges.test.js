// =============================================================================
// Passkey challenges are kept in src/lib/webauthnChallenges, not in Express
// app settings. On Express 5 req.app.delete(key) throws: every passkey
// registration and sign-in failed at its clean-up, and the 5-minute expiry
// timers threw where nothing catches them, so the process stopped. Any
// visitor asking for sign-in options could take the server down.
// =============================================================================

const fs = require('fs');
const path = require('path');
const express = require('express');
const challenges = require('../src/lib/webauthnChallenges');

describe('why the app settings could not hold challenges', () => {
    test('on this Express, app.delete with no handler throws', () => {
        expect(() => express().delete('webauthn:challenge:1')).toThrow();
    });

    test('the passkey controller never uses app settings or timers for challenges', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'webauthnController.js'), 'utf8');
        expect(source).not.toMatch(/app\.delete\(/);
        expect(source).not.toMatch(/app\.(set|get)\(`webauthn:challenge/);
        expect(source).not.toMatch(/setTimeout\(/);
    });
});

describe('the challenge store', () => {
    const now = 1_000_000;
    beforeEach(() => challenges._clear());

    test('a challenge is kept, then forgotten', () => {
        challenges.remember('k1', 'abc', now);
        expect(challenges.recall('k1', now + 1000)).toBe('abc');
        challenges.forget('k1');
        expect(challenges.recall('k1', now + 2000)).toBeUndefined();
    });

    test('a challenge expires after five minutes, with no timer', () => {
        challenges.remember('k2', 'def', now);
        expect(challenges.recall('k2', now + challenges.TTL_MS - 1)).toBe('def');
        expect(challenges.recall('k2', now + challenges.TTL_MS)).toBeUndefined();
    });

    test('forgetting what is not there never throws', () => {
        expect(() => challenges.forget('never-kept')).not.toThrow();
    });

    test('expired challenges are dropped as new ones arrive', () => {
        for (let i = 0; i < 1000; i += 1) challenges.remember(`old-${i}`, 'x', now);
        challenges.remember('fresh', 'y', now + challenges.TTL_MS + 1);
        expect(challenges._size()).toBe(1);
        expect(challenges.recall('fresh', now + challenges.TTL_MS + 2)).toBe('y');
    });

    test('a new challenge never walks the ones still good', () => {
        // Thousands still good, none expired: each new one looks at the first and stops.
        for (let i = 0; i < 5000; i += 1) challenges.remember(`live-${i}`, 'x', now + i);
        const before = challenges._looked();
        for (let i = 0; i < 5000; i += 1) challenges.remember(`more-${i}`, 'x', now + 5000 + i);
        expect(challenges._size()).toBe(10000);
        expect(challenges._looked() - before).toBe(5000);
    });

    test('a key kept again lives from then, and its old place does not stop the clean-up', () => {
        challenges.remember('a', '1', now);
        challenges.remember('b', '2', now + 10);
        challenges.remember('a', '3', now + 20);
        // b expires first now, then a.
        challenges.remember('c', '4', now + challenges.TTL_MS + 15);
        expect(challenges.recall('b', now + challenges.TTL_MS + 15)).toBeUndefined();
        expect(challenges.recall('a', now + challenges.TTL_MS + 15)).toBe('3');
        expect(challenges._size()).toBe(2);
    });

    test('the store is capped: past the cap the oldest challenge goes', () => {
        for (let i = 0; i < challenges.MOST; i += 1) challenges.remember(`k-${i}`, 'x', now);
        challenges.remember('one-more', 'y', now);
        expect(challenges._size()).toBe(challenges.MOST);
        expect(challenges.recall('k-0', now)).toBeUndefined();
        expect(challenges.recall('one-more', now)).toBe('y');
    });
});
