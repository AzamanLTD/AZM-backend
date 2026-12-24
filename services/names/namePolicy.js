'use strict';
// =============================================================================
// Which names make people think someone is Azaman. Pure functions, no database.
//
// Azaman handles money, so a stranger called "Azaman Support" is a ready-made
// scam. The Admin and Dev badges are worked out by the server; this file keeps
// names from doing the same job. Who may still use such a name (staff) is
// decided in ./nameGuard.
//
// A name is compared in a folded form: Unicode NFKC, case, accents, look-alike
// letters (Cyrillic and Greek twins, 0 for o, 1 for l or i, rn for m...),
// doubled letters, invisible characters, spaces, dots, underscores, hyphens.
// Word starts and ends are remembered, because removing the spaces alone makes
// "Fatima Zaman" contain "azaman" and "Brad Minta" contain "admin".
//
// Two kinds of name:
//   PERSON  usernames and display names. A staff word anywhere is refused:
//           "Kofi Admin", "support_ama".
//   THING   groups, businesses, shared savings and the like. "Youth Support
//           Group" and "Accra Tech Support" are ordinary, so staff words are
//           refused only when the name says nothing else: "Customer Support".
// =============================================================================

const PERSON = 'PERSON';
const THING = 'THING';

const REFUSALS = Object.freeze({
    hidden: { code: 'NAME_HAS_HIDDEN_CHARACTERS', message: 'This name has hidden characters in it. Type it again instead of pasting it.' },
    symbol: { code: 'NAME_HAS_BADGE_SYMBOL', message: 'Names cannot have ticks, badges, shields or crowns. Take the symbol out and try again.' },
    brand: { code: 'NAME_USES_AZAMAN', message: 'Names with Azaman in them are kept for our team. Choose a different name.' },
    person: { code: 'NAME_LOOKS_OFFICIAL', message: 'This name could be mistaken for Azaman staff. Leave out words like admin, support, official or verified.' },
    thing: { code: 'NAME_LOOKS_OFFICIAL', message: 'This name could be mistaken for Azaman. Add who or what it is for, and leave out the word verified.' },
});

// ── Characters that are refused as they are ─────────────────────────────────
// An emoji, or several joined by a zero-width joiner, or a flag of tags: here
// the invisible characters are part of the picture.
const EMOJI = /\p{Extended_Pictographic}[\uFE0E\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F\p{Emoji_Modifier}]*)*(?:[\u{E0020}-\u{E007F}]+)?/gu;
// Control, format (zero-width and direction-changing) and private-use
// characters, line separators, blanks that are not spaces, spare variation
// selectors. An icon font draws private-use characters as its own symbols.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\u2028\u2029\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0\u{E0100}-\u{E01EF}]/u;
// Persian spelling needs one zero-width character between two Arabic letters,
// where it cannot help a name look like ours.
const PERSIAN_JOIN = /(?<=\p{Script=Arabic})\u200C(?=\p{Script=Arabic})/gu;
const HIDDEN_ALL = new RegExp(HIDDEN.source, 'gu');
// Ticks, badges and medals, shields, crowns.
const BADGE_SYMBOL = new RegExp('['
    + '\u2713\u2714\u2705\u2611\u237B\u221A\uAA9C\u{1F5F8}\u{1F5F9}\u{1FBB1}'
    + '\u{1F3C5}\u{1F396}\u{1F3F5}\u{1F4DB}\u{1F530}'
    + '\u{1F6E1}\u26E8\u26C9\u26CA'
    + '\u{1F451}\u2654\u2655\u265A\u265B'
    + ']', 'u');

// ── Folding ─────────────────────────────────────────────────────────────────
// Each letter with the Cyrillic, Greek, small-capital and special Latin letters
// drawn like it (or, where there is no twin, sounding like it). Before the case
// is lost: capital Н and Ν look like H and N, small ν like v.
const TWINS = {
    a: 'аαᴀɑ', b: 'вьβʙɓ', c: 'сϲᴄ', d: 'ԁдδᴅđɖɗð', e: 'еєεᴇɛəǝ', f: 'фꜰƒ',
    g: 'ɡɢɣ', h: 'һʜħ', i: 'іιɪıɩ', j: 'јᴊ', k: 'кκᴋƙ', l: 'ӏӀлλʟł', m: 'мμᴍ',
    n: 'нипηɴŋ', o: 'оοᴏøɔ', p: 'рρᴘ', q: 'ԛ', r: 'гʀ', s: 'ѕσςꜱ', t: 'тτᴛ', u: 'υᴜ', v: 'ѵνᴠʋ',
    w: 'ԝωᴡ', x: 'хχ', y: 'уγʏ', z: 'зζᴢ', ss: 'ß', ae: 'æ', oe: 'œ',
    A: 'АΑ', B: 'ВΒ', C: 'СϹ', D: 'ДĐ', E: 'ЕΕƐ', H: 'Η', I: 'ІΙ', J: 'Ј', K: 'КΚ', L: 'ЛŁ', M: 'МΜ',
    N: 'НИПΝ', O: 'ОΟØƆ', P: 'РΡ', R: 'Г', S: 'Ѕ', T: 'ТΤ', X: 'ХΧ', Y: 'УΥ', Z: 'ЗΖ',
};
const LOOKALIKES = new Map(Object.entries(TWINS).flatMap(([letter, list]) => [...list].map((c) => [c, letter])));
// Letters in dark circles and squares, and the letters flags are made of.
for (const start of [0x1F150, 0x1F170, 0x1F1E6]) {
    for (let i = 0; i < 26; i += 1) LOOKALIKES.set(String.fromCodePoint(start + i), String.fromCharCode(97 + i));
}

function unmask(raw) {
    const bare = raw.normalize('NFKC').replace(HIDDEN_ALL, '').normalize('NFD').replace(/\p{M}/gu, '');
    // Between Latin letters и is a drawn n; in a Cyrillic word it is an i.
    const text = /\p{Script=Latin}/u.test(bare) ? bare : bare.replace(/[\u0438\u0418]/g, 'i');
    return [...text].map((c) => LOOKALIKES.get(c) || c).join('');
}

// The words of a name, lower case: split at anything but letters, digits and
// the signs that stand in for letters, and where the case steps up ("AzamanPay").
// Letters written one by one are one word again ("S.u.p.p.o.r.t").
function wordsOf(raw) {
    const parts = unmask(raw)
        .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
        .toLowerCase()
        .split(/[^\p{L}\p{N}@$!|]+/u)
        .filter(Boolean);
    const words = [];
    let spelled = false;
    for (const part of parts) {
        const single = [...part].length === 1;
        if (single && spelled) words[words.length - 1] += part;
        else words.push(part);
        spelled = single;
    }
    return words;
}

const STAND_INS = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '|': 'i' };
const squeeze = (s) => s.replace(/(.)\1+/gu, '$1');
/** One word with look-alikes made the same. l and i count as one letter. */
const fold = (word) => squeeze([...word].map((c) => STAND_INS[c] || c).join('').replace(/rn/g, 'm')).replace(/l/g, 'i');

// A digit may be a letter ("adm1n") or a number on the end ("admin1"), so a
// name is read with the outer digits kept and with them dropped.
const READINGS = [(w) => w, (w) => w.replace(/^[^\p{L}]+/u, ''), (w) => w.replace(/[^\p{L}]+$/u, ''),
    (w) => w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '')];

function readings(words) {
    const seen = new Set();
    const out = [];
    for (const trim of READINGS) {
        const read = words.map((plain) => ({ plain, folded: fold(trim(plain)) })).filter((w) => w.folded);
        const key = read.map((w) => w.folded).join(' ');
        if (read.length && !seen.has(key)) { seen.add(key); out.push(read); }
    }
    return out;
}

// The words run together, with the places where a word starts and ends.
function join(words, { squeezeSeams }) {
    let text = '';
    const starts = new Set();
    const ends = new Set();
    for (const { folded } of words) {
        const seam = squeezeSeams && text && text.endsWith(folded[0]);
        starts.add(seam ? text.length - 1 : text.length);
        text += seam ? folded.slice(1) : folded;
        ends.add(text.length);
    }
    return { text, starts, ends };
}

function* placesOf(text, part) {
    for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) yield at;
}

// ── The brand ───────────────────────────────────────────────────────────────
const BRAND = 'azaman';
// Surnames that only begin the same way. Checked on what was typed, before 1
// is read as i, so "Azaman1" is not one of them.
const OTHER_SURNAME = /^\p{L}*azaman(?:i|u|ov|ova|ian)$/u;
// Zaman is a common surname, and in a username the first name runs into it.
const NAME_THEN_ZAMAN = new RegExp(`^(?:${[
    'abida', 'aisha', 'ama', 'amina', 'anika', 'arifa', 'asma', 'ayesha', 'fahima', 'farhana', 'farida', 'fariha', 'fatema', 'fatima',
    'habiba', 'hafsa', 'halima', 'hamida', 'hamza', 'hasina', 'hena', 'hiba', 'hina', 'huma', 'isa', 'issa', 'jamila',
    'khadija', 'laila', 'layla', 'leila', 'lubna', 'maria', 'mariya', 'mina', 'mirza', 'mona', 'moosa', 'musa', 'mustafa', 'mustapha', 'nabila',
    'nadia', 'nadira', 'naima', 'nana', 'nasima', 'nazma', 'rabeya', 'rabia', 'rafia', 'raza', 'reza', 'rima', 'rita', 'rukhsana', 'sabina',
    'sadia', 'safia', 'saima', 'salma', 'samira', 'sana', 'sara', 'sarah', 'shaila', 'shaima', 'shakila', 'sharmila', 'sofia',
    'sultana', 'sumaiya', 'tania', 'tahmina', 'yahya', 'zara', 'zakia',
].join('|')})zaman|^(?:gaza|raza|plaza)man`);
// After a split brand ("Aza Manpay"), the rest of the word that still reads as us.
const BRAND_TAIL = new RegExp(`^(?:${['pay', 'app', 'gh', 'ghana', 'bank', 'money', 'momo', 'wallet', 'team', 'ltd', 'tech', 'hq', 'help', 'care', 'support',
    'admin', 'staff', 'official'].map(fold).join('|')})`);

function usesBrand(words) {
    for (const { plain, folded } of words) {
        if (folded.includes(BRAND) && !OTHER_SURNAME.test(plain) && !NAME_THEN_ZAMAN.test(plain)) return true;
    }
    // Split over several words it must begin a word and end one: "Aza Man" is
    // the brand; "Reza Zaman", "Gaza Man" and "Azam Ansah" are not.
    const { text, starts, ends } = join(words, { squeezeSeams: false });
    for (const at of placesOf(text, BRAND)) {
        const end = at + BRAND.length;
        const inOneWord = ![...starts].some((s) => s > at && s < end);
        if (!inOneWord && starts.has(at) && (ends.has(end) || BRAND_TAIL.test(text.slice(end)))) return true;
    }
    return false;
}

// ── Staff words ─────────────────────────────────────────────────────────────
const foldAll = (list) => [...new Set(list.map(fold))];

// Read as staff wherever they stand as a word of their own.
const STAFF_WORDS = foldAll([
    'admin', 'admins', 'administrator', 'administrators', 'administrateur', 'moderator', 'moderators', 'moderateur', 'support', 'official', 'officials',
    'officiel', 'staff', 'verified', 'treasury', 'helpdesk', 'helpcenter', 'helpcentre', 'helpline', 'callcenter', 'callcentre',
    'customercare', 'customerservice', 'customerservices', 'customersuccess', 'customerrelations', 'clientservice', 'clientservices',
    'azmteam', 'azmpay', 'azmapp', 'azmghana', 'azmgh', 'devteam', 'developerteam',
]);
// Read as staff inside a longer word too ("kofiadmin"), but not in the ordinary
// words that hold them: badminton, supporters, unofficial, officially. Written
// in the folded alphabet, where l is i and doubled letters are one.
const STAFF_INSIDE = [
    /(?<!b)admin|admin(?!t)/u, /moderat(?:or|eur)/u, /suport(?!er|ive|ing|ed)/u, /(?<!un)ofici[ae]i(?!y)/u, /(?<!un)verified/u, /treasury/u,
    /heip(?:desk|cent|iine)/u, /customer(?:care|service)/u,
];
// "kofistaff", but not the surnames that end the same way.
const ENDS_IN_STAFF = /staf$/u;
const STAFF_SURNAME = /^(?:wag|fal|lang|long|bicker|flag|di|tip|half)staff$/u;
// Read as staff only when the whole name says nothing else: "Security Team".
const ROLE_ALONE = foldAll([
    'help', 'security', 'billing', 'payment', 'payments', 'refund', 'refunds', 'kyc', 'fraud', 'compliance', 'verification', 'system', 'systems',
    'root', 'mod', 'mods', 'operator', 'accounts', 'accountmanager', 'moolre',
]);
const FILLERS = foldAll([
    'the', 'our', 'your', 'my', 'and', 'for', 'team', 'desk', 'center', 'centre', 'dept', 'department', 'unit', 'office', 'service', 'services',
    'care', 'line', 'agent', 'agents', 'manager', 'member', 'members', 'rep', 'app', 'online', 'live', 'chat', 'message', 'messages', 'alert', 'alerts',
    'ghana', 'gh', 'africa', 'main', 'general', 'new', 'real', 'true', 'customer', 'customers', 'client', 'user', 'users', 'account', 'mobile', 'money',
    'momo', 'mtn', 'pay', 'wallet', 'bank', 'azm',
]);
// A group called "Staff" describes the people in it, and "System" is a business
// word, so these alone claim nothing for a group or a business.
const THING_CLAIMS = STAFF_WORDS.filter((w) => w !== 'staf').concat(foldAll(['systemadmin', 'systemmessage']));
const PERSON_CLAIMS = STAFF_WORDS.concat(ROLE_ALONE);
const THING_FILLERS = FILLERS.concat(ROLE_ALONE, ['staf']);

/** Is `text` nothing but these words, run together, with at least one claim? */
function onlyClaims(text, claims, fillers) {
    // reached[i]: 0 not reachable, 1 by fillers alone, 2 with a claim.
    const reached = new Array(text.length + 1).fill(0);
    reached[0] = 1;
    for (let i = 0; i < text.length; i += 1) {
        if (!reached[i]) continue;
        // Two words may share the letter where they meet: "supportteam" was
        // squeezed to "suporteam".
        for (const from of i > 0 ? [i, i - 1] : [i]) {
            for (const w of claims) if (text.startsWith(w, from)) reached[from + w.length] = 2;
            for (const w of fillers) {
                if (text.startsWith(w, from)) reached[from + w.length] = Math.max(reached[from + w.length], reached[i]);
            }
        }
    }
    return reached[text.length] === 2;
}

function standsAlone({ text, starts, ends }, claims) {
    return claims.some((claim) => [...placesOf(text, claim)].some((at) => starts.has(at) && ends.has(at + claim.length)));
}

function personClaimsRole(words) {
    if (words.some(({ plain, folded }) => STAFF_INSIDE.some((re) => re.test(folded))
        || (ENDS_IN_STAFF.test(folded) && !STAFF_SURNAME.test(plain))
        || onlyClaims(folded, STAFF_WORDS, FILLERS))) return true;
    const joined = join(words, { squeezeSeams: true });
    return standsAlone(joined, STAFF_WORDS) || onlyClaims(joined.text, PERSON_CLAIMS, FILLERS);
}

function thingClaimsRole(words) {
    // "Verified" is a mark Azaman gives, so nobody writes it into a name.
    if (words.some(({ folded }) => /(?<!un)verified/u.test(folded))) return true;
    const joined = join(words, { squeezeSeams: true });
    return standsAlone(joined, ['verified']) || onlyClaims(joined.text, THING_CLAIMS, THING_FILLERS);
}

// Longer than any name we store. The username routes are public, so what they
// send is cut before any work is done on it.
const LONGEST = 200;

/**
 * Why this name may not be taken, or null when it may.
 * @param {string} raw
 * @param {'PERSON'|'THING'} kind
 * @returns {{code: string, message: string} | null}
 */
function refusalFor(raw, kind = PERSON) {
    const name = typeof raw === 'string' ? raw.slice(0, LONGEST) : '';
    if (!name.trim()) return null;
    if (HIDDEN.test(name.replace(/^[ \r\n\t]+|[ \r\n\t]+$/g, '').replace(EMOJI, '').replace(PERSIAN_JOIN, ''))) return REFUSALS.hidden;
    if (BADGE_SYMBOL.test(name)) return REFUSALS.symbol;
    const read = readings(wordsOf(name));
    if (read.some(usesBrand)) return REFUSALS.brand;
    if (kind === THING) return read.some(thingClaimsRole) ? REFUSALS.thing : null;
    return read.some(personClaimsRole) ? REFUSALS.person : null;
}

module.exports = { PERSON, THING, refusalFor };
