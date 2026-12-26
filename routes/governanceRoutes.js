const express = require('express');
const router = express.Router();
require('../middleware/wholeNumberParams').wholeNumberParams(router, 'id');
const authMiddleware = require('../middleware/authMiddleware');
const gov = require('../controllers/governanceController');

const { protect } = authMiddleware;
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');

router.get('/',                    protect, gov.listProposals);
router.get('/stats',               protect, gov.getGovernanceStats);
router.post('/',                  protect, gov.createProposal);
router.get('/:id',               protect, gov.getProposal);
router.post('/vote',             protect, gov.castVote);
router.post('/:id/finalize',     protect, gov.finalizeProposal);
router.post('/:id/execute',      protect, requireEffectivePermission('platform.settings'), gov.executeProposal);

module.exports = router;
