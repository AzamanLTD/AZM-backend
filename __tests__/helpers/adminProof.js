// The note an administrator holds after confirming it is them
// (services/signIn/adminProof), for tests of what lies behind it. That the acts
// refuse without one is tested in sign-in-doors.pg.test.js and
// grave-acts-ask-again.test.js.
const jwt = require('jsonwebtoken');
const { make } = require('../../services/signIn/adminProof');

const proofOf = (user) => make({ id: user.id, tokenVersion: user.tokenVersion ?? 0 }).proof;

/** The header for a request by `user` ({ id, tokenVersion }) after a yes. */
const proofFor = (user) => ({ 'X-Admin-Proof': proofOf(user) });

/** For a stand-in `protect`: this request's person has already said yes. */
const proved = (req) => { req.headers['x-admin-proof'] = proofOf(req.user); };

/** Both headers for a request with this sign-in, after its person said yes. */
const asProved = (token) => ({ Authorization: `Bearer ${token}`, ...proofFor(jwt.decode(token)) });

module.exports = { proofFor, proved, asProved };
