// Why a delivery did not arrive, in words that tell the business owner what to
// fix and tell them nothing about what this server can reach: "refused" and
// "nobody answered" read the same for every address.
const { RefusedUrlError } = require('../safeWebFetch');

function deliveryNote(err) {
    if (err && err.answered) return `Your address answered ${err.answered}.`;
    if (err instanceof RefusedUrlError) return 'This address cannot be used. Use a public https address.';
    return 'Your address did not answer.';
}

module.exports = { deliveryNote };
