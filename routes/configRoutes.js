// routes/configRoutes.js
// =============================================================================
// Public configuration the app reads before sign-in. Mounted at /api/config
// (src/routes/index.js).
//
//   GET /launch-edition   { success, launchEdition, lockedFeatures, moneyPhase }
//                         launchEdition false: nothing is locked. Fails closed in
//                         the app: if this call fails the app keeps its build
//                         default. moneyPhase: how money is taken, 1 to 3
//                         (services/moneyPhase.js); without an answer, 1.
//   GET /money-actions    { success, actions: { payrollDisburse, … } }
//                         which money actions of a business the server runs
//                         now. A page offers one only when it reads true.
// =============================================================================
const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/earlyAccessController');
const { moneyActions } = require('../services/moneyActions');
const { moneyPhase } = require('../services/moneyPhase');

router.get('/launch-edition', ctrl.launchEdition);
router.get('/money-actions', async (req, res) => {
    const phase = await moneyPhase(req.app.get('prisma'));
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, actions: moneyActions(undefined, phase) });
});

module.exports = router;
