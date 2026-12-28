'use strict';

const { resolveOutletScope } = require('./outletScope');
const { ALL_PERMISSION_KEYS } = require('../../config/permissionTemplates');

const RIGHT = 'fuel.board.manage';

// Both clients need to know whether to offer the board at all. The board
// routes still determine which stations and actions are actually available.
async function withFuelBoardAccess(prisma, { userId, businessProfileId, permissions }) {
    const scope = await resolveOutletScope(prisma, { userId, businessProfileId });
    const stations = scope.outletsFor(RIGHT);
    const visible = stations === null || stations.length > 0;
    const wildcard = permissions.includes('*');
    if (visible) return wildcard || permissions.includes(RIGHT) ? permissions : [...permissions, RIGHT];
    return (wildcard ? ALL_PERMISSION_KEYS : permissions).filter(key => key !== RIGHT);
}

module.exports = { withFuelBoardAccess, RIGHT };
