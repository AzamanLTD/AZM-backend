'use strict';

// Who receives a notice meant for the people who run Azaman: every admin whose
// account can be used. Accounts come and go, so no job may name one by id.
async function adminRecipientIds(prisma) {
    const admins = await prisma.user.findMany({
        where: { role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE' },
        orderBy: { id: 'asc' },
        select: { id: true },
    });
    return admins.map((admin) => admin.id);
}

module.exports = { adminRecipientIds };
