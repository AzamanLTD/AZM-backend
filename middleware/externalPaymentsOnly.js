'use strict';

// Phase one has no authority to move money. The public screen-visibility
// setting must never grant that authority. Preserve the legacy handlers
// for a separately reviewed future release.
function externalPaymentsOnly(req, res) {
    return res.status(403).json({
        success: false,
        code: 'EXTERNAL_PAYMENT_REQUIRED',
        message: 'Pay outside Azaman. No money was moved by this request.',
    });
}

module.exports = { externalPaymentsOnly };
