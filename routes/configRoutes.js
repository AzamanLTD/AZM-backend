// routes/configRoutes.js
// =============================================================================
// Public configuration the app reads before sign-in. Mounted at /api/config
// (src/routes/index.js).
//
//   GET /launch-edition   { success, launchEdition, lockedFeatures }
//                         launchEdition false: nothing is locked. Fails closed in
//                         the app: if this call fails the app keeps its build
//                         default.
// =============================================================================
const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/earlyAccessController');

router.get('/launch-edition', ctrl.launchEdition);

module.exports = router;
