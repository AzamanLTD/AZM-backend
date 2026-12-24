'use strict';

const { isAdminLookingIn } = require('../services/testingBusiness');
const { testingOwnerId } = require('../services/businessActor');
const uploadReceipt = require('../middleware/receiptImage');
const { attach, view, correct } = require('../services/businessOS/repairReceipt');

const REFUSALS = [
    'WORKPLACE_REQUIRED', 'INVALID_REVISION', 'INVALID_VERSION', 'INVALID_REASON',
    'OWNER_REQUIRED', 'RECEIPT_UNAVAILABLE', 'RECEIPT_EXISTS', 'RECEIPT_CHANGED',
];
const whole = (text) => (/^[1-9]\d{0,9}$/.test(text) ? Number(text) : 0);

module.exports = function register(router, requirePermission, getBusinessProfileId, getPrisma) {
    const guard = [
        (req, res, next) => {
            res.set('Cache-Control', 'private, no-store');
            if (isAdminLookingIn(req)) return res.status(403).json({ success: false, message: 'Use a workplace account.' });
            next();
        },
        requirePermission('transit.maintenance.manage'),
    ];
    const handle = (act, extra) => async (req, res) => {
        try {
            const data = await act(getPrisma(req), {
                businessId: await getBusinessProfileId(req), maintenanceId: req.params.id,
                revision: whole(req.params.revision), userId: req.user.id,
                asOwner: (await testingOwnerId(getPrisma(req), req)) !== null, ...extra(req),
            });
            return res.json({ success: true, ...data });
        } catch (error) {
            if (REFUSALS.includes(error.code)) {
                return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            }
            // Storage errors can contain private content. Keep them out of logs and responses.
            return res.status(500).json({ success: false, message: 'Could not confirm the receipt. Refresh the journal.' });
        }
    };
    router.get('/transit/fleet/maintenance/:id/journal/:revision/receipt', ...guard, handle(view, req => ({
        version: req.query.version === undefined ? undefined : whole(req.query.version),
    })));
    router.post('/transit/fleet/maintenance/:id/journal/:revision/receipt', ...guard, uploadReceipt, handle(attach, req => ({ file: req.file })));
    router.post('/transit/fleet/maintenance/:id/journal/:revision/receipt/correction', ...guard, uploadReceipt, handle(correct, req => ({
        file: req.file, username: req.user.username,
        expectedVersion: whole(req.body.expectedVersion), reason: req.body.reason,
    })));
};
