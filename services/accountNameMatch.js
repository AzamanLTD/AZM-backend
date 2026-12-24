'use strict';

// Does the name a network gives for an account belong to this business or its
// owner? Networks shorten names ("KOFI M"), drop middle names and write in
// capitals; shops add "Ltd" and "Enterprise". So names are compared by words:
// case, accents, order, titles and company endings do not count, and one
// letter stands for a word that begins with it.

const TITLES = ['mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'rev', 'hon', 'madam', 'alhaji', 'hajia'];
const ENDINGS = ['ltd', 'limited', 'plc', 'llc', 'inc', 'co', 'company', 'enterprise', 'enterprises', 'ent', 'venture', 'ventures', 'gh'];
const NOT_COUNTED = new Set([...TITLES, ...ENDINGS]);

function wordsOf(name) {
    const all = String(name || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
        .replace(/['’.]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    return all.filter((word) => !NOT_COUNTED.has(word));
}

/**
 * True when every word of the shorter name is in the longer one. One word is
 * enough only when both names are that one word: "Mensah" alone says too little
 * about "Kofi Mensah". At least one word must be there in full.
 */
function sameName(a, b) {
    const [short, long] = [wordsOf(a), wordsOf(b)].sort((x, y) => x.length - y.length);
    if (short.length === 0 || (short.length === 1 && long.length !== 1)) return false;
    const left = [...long];
    let inFull = 0;
    // Whole words first, so an initial never takes the place of one.
    for (const word of [...short].sort((x, y) => y.length - x.length)) {
        let at = left.indexOf(word);
        if (at >= 0) {
            if (word.length > 1) inFull += 1;
        } else {
            at = left.findIndex((other) => (word.length === 1 || other.length === 1) && other[0] === word[0]);
        }
        if (at < 0) return false;
        left.splice(at, 1);
    }
    return inFull > 0;
}

module.exports = { sameName, wordsOf };
