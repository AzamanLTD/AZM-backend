'use strict';
// The PINs people reach for first, and so the ones anybody tries first. The app
// says the same while a PIN is being chosen (lib/utils/pin_strength.dart).

/** @param {string} pin four digits @returns {string|null} why it is too easy, in words for the person */
function whyEasy(pin) {
    const d = [...pin].map(Number);
    if (d.every((x) => x === d[0])) return 'Four of the same digit is easy to guess. Mix the digits up.';
    // 9 to 0 counts as the next step, as on the pad: 7890.
    const step = (d[1] - d[0] + 10) % 10;
    if ((step === 1 || step === 9) && d.every((x, i) => i === 0 || (x - d[i - 1] + 10) % 10 === step)) {
        return 'A run of digits like 1234 or 4321 is easy to guess. Mix the digits up.';
    }
    if (d[0] === d[2] && d[1] === d[3]) return 'A pair repeated, like 1212, is easy to guess. Mix the digits up.';
    if (/^(19|20)/.test(pin)) return 'A year is easy to guess, most of all a birth year. Choose digits that are not a year.';
    return null;
}

module.exports = { whyEasy };
