'use strict';

// Read only the approval flags, never the phones or their enrollment details.
// Every ordinary writer uses the same rule as the user's own history page.
const friendModeFields = {
    requesterId: true,
    addresseeId: true,
    encryptionRequired: true,
    encryptionConsent: { select: { requesterApproved: true, addresseeApproved: true } },
};

// A first approval pauses this sender only. The other member's decision is
// private until the friendship switches both participants to encrypted text.
function approvalPending(friendship, senderId) {
    if (!friendship || friendship.encryptionRequired) return false;
    const consent = friendship.encryptionConsent;
    if (friendship.requesterId === senderId) return consent?.requesterApproved === true;
    if (friendship.addresseeId === senderId) return consent?.addresseeApproved === true;
    return false;
}

function plainWritesPaused(friendship, senderId) {
    return friendship?.encryptionRequired === true || approvalPending(friendship, senderId);
}

module.exports = { friendModeFields, approvalPending, plainWritesPaused };
