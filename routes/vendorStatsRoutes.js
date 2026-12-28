// Historical document coverage only. This router is not mounted in the app.
const express = require('express');
const router = express.Router();
const vendorApplicationController = require('../controllers/vendorApplicationController');
const { protect } = require('../middleware/authMiddleware');
const { isAdmin } = require('../middleware/adminMiddleware');
const { readPapers, savePapers } = require('../middleware/paperUpload');

// ── VENDOR DOCUMENT UPLOAD ───────────────────────────────────────────────────
// POST /api/vendor/upload-docs (multipart: idFront, idBack, selfie, addressProof)
// Kept privately. Answers names to send with /apply, not addresses.
router.post('/upload-docs', protect, readPapers, savePapers);

// ── VENDOR APPLICATION ENDPOINTS ─────────────────────────────────────────────

// Submit vendor application (non-vendors only)
// POST /api/vendor/apply
router.post('/apply', protect, vendorApplicationController.submitApplication);

// Get current application status
// GET /api/vendor/application-status
router.get('/application-status', protect, vendorApplicationController.getApplicationStatus);

// Admin: List all applications (filterable by status)
// GET /api/vendor/applications?status=PENDING&page=1&limit=20
// Each application carries the applicant's account (email, KYC status): it
// needs users.view, as the admin user and KYB lists do, not just any admin.
const { requireEffectivePermission } = require('../middleware/requireEffectivePermission');
router.get('/applications', protect, isAdmin, requireEffectivePermission('users.view'), vendorApplicationController.listApplications);

module.exports = router;
