// routes/configRoutes.js
// =============================================================================
// Public configuration the app reads before sign-in. Mounted at /api/config
// (src/routes/index.js).
//
//   GET /launch-edition   { success, launchEdition, lockedFeatures }
//                         launchEdition false: nothing is locked. Fails closed in
//                         the app: if this call fails the app keeps its build
//                         default.
//   GET /money-actions    { success, actions: { payrollDisburse, … } }
//                         which money actions of a business the server runs
//                         now. A page offers one only when it reads true.
// =============================================================================
const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/earlyAccessController');
const { moneyActions } = require('../services/moneyActions');

router.get('/launch-edition', ctrl.launchEdition);
router.get('/money-actions', (_req, res) => res.json({ success: true, actions: moneyActions() }));

module.exports = router;
