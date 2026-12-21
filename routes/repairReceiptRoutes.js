'use strict';

const uploadReceipt = require('../middleware/receiptImage');
const repairReceipt = require('../services/businessOS/repairReceipt');

module.exports = function register(router, requirePermission, getBusinessProfileId, getPrisma) {
    const path = '/transit/fleet/maintenance/:id/journal/:revision/receipt';
    const guard = [
        (req, res, next) => {
            res.set('Cache-Control', 'private, no-store');
            if (req.adminBusinessScope) return res.status(403).json({ success: false, message: 'Use a workplace account.' });
            next();
        },
        requirePermission('transit.maintenance.manage'),
    ];
    const handle = async (req, res) => {
        try {
            const data = await repairReceipt(getPrisma(req), {
                businessId: await getBusinessProfileId(req), maintenanceId: req.params.id,
                revision: /^[1-9]\d{0,9}$/.test(req.params.revision) ? Number(req.params.revision) : 0,
                userId: req.user.id, file: req.file,
            });
            return res.json({ success: true, ...data });
        } catch (error) {
            if (['WORKPLACE_REQUIRED', 'INVALID_REVISION', 'RECEIPT_UNAVAILABLE', 'RECEIPT_EXISTS'].includes(error.code)) {
                return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            }
            // Storage errors can contain private content. Keep them out of logs and responses.
            return res.status(500).json({ success: false, message: 'Could not confirm the receipt. Refresh the journal.' });
        }
    };
    router.get(path, ...guard, handle);
    router.post(path, ...guard, uploadReceipt, handle);
};
