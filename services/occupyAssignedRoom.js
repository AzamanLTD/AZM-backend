'use strict';

const { dayStayToCome } = require('./hotelRoomAvailability');
const { timeWords } = require('./reservationView');

const notReady = (words) => Object.assign(new Error(words), { code: 'RESERVATION_NOT_CHECKIN_READY', httpStatus: 409 });

// Use the same transaction as the reservation transition. A walk-in, room
// move or other check-in can claim the room between the read and the write.
async function occupyAssignedRoom(tx, reservation, checkedInAt) {
    const { serviceItemId: id, businessProfileId } = reservation;
    if (!id) return;
    const scope = { id, businessProfileId };
    const room = await tx.hotelRoom.findFirst({ where: scope, select: { id: true } });
    // Other reservation types also use serviceItemId for their products.
    if (!room && reservation.metadata?.paidStay !== true) return;
    if (room) {
        // A night guest who comes early finds the room let for the day.
        const forTheDay = reservation.dayStay ? null : await dayStayToCome(tx, { businessProfileId, roomId: id, except: reservation.id, now: checkedInAt });
        if (forTheDay) {
            throw notReady(`This room is let for the day until ${timeWords(forTheDay.endDatetime)}. Check the guest in after that, or give them another room.`);
        }
        const claim = await tx.hotelRoom.updateMany({
            where: { ...scope, status: 'AVAILABLE', currentReservationId: null },
            data: {
                status: 'OCCUPIED', currentReservationId: reservation.id,
                checkedInAt, checkoutDueAt: reservation.endDatetime,
            },
        });
        if (claim.count === 1) return;
    }
    throw notReady('The assigned room is not ready. Check the room before trying again.');
}

module.exports = { occupyAssignedRoom };
