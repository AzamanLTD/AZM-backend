// __tests__/helpers/stayHotel.js
// A hotel with its rooms, staff and guests on a disposable PostgreSQL, and the
// real routes in front of it. The signed-in person is global.__STAY_USER__
// (set with as()); what people were told is kept in `sent`. The test file mocks
// the two sign-in middlewares; rights are checked for real.
'use strict';

const express = require('express');
const { PrismaClient } = require('@prisma/client');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../../config/permissionTemplates');

const DAY = 86400000;
// When this file was read: names stay apart between test files, a pinned clock or not.
const born = Date.now();
let seq = 0;

/** A date `n` days from today, as people send it. */
const day = (n) => new Date(Math.floor(Date.now() / DAY) * DAY + n * DAY).toISOString().slice(0, 10);

function createWorld() {
    const db = new PrismaClient();
    const sent = [];
    const app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.set('notificationService', { sendNotification: async (n) => { sent.push(n); } });
    app.use('/api/reservations', require('../../routes/reservationRoutes'));
    app.use('/api/stays', require('../../routes/stayRoutes'));
    app.use('/api/marketplace', require('../../routes/marketplaceRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSHotelStaffRoutes'));

    const madeUsers = [];
    const madeHotels = [];
    const as = (user) => { global.__STAY_USER__ = user ? { id: user.id, username: user.username } : null; };

    async function person(name) {
        seq += 1;
        const stamp = `${born}${seq}`;
        const user = await db.user.create({
            data: { username: `${name}${stamp}`, email: `${name}${stamp}@t.test`, password: 'x', kycStatus: 'VERIFIED', azamanId: `AZM-${stamp.slice(-9)}` },
        });
        madeUsers.push(user.id);
        return user;
    }

    async function hotel({ category = 'HOSPITALITY', ...profileData } = {}) {
        seq += 1;
        const owner = await person('owner');
        const profile = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `Test hotel ${seq}`, bizId: `BIZ-ST-${seq}-${String(born).slice(-6)}`, category, kybStatus: 'VERIFIED', isVerified: true, ...profileData },
        });
        madeHotels.push(profile.id);
        const room = (roomNumber, data = {}) => db.hotelRoom.create({
            data: { businessProfileId: profile.id, roomNumber, roomType: 'STANDARD', floor: 1, capacity: 2, basePriceUsdc: 0, basePriceGhs: '300.00', amenities: [], imageUrls: [], ...data },
        });
        const staff = async (role, permissions = EMPLOYEE_ROLE_TEMPLATES[role].permissions) => {
            const user = await person(role.toLowerCase());
            const employee = await db.businessEmployee.create({ data: { businessProfileId: profile.id, userId: user.id, role, permissions } });
            return { ...user, employeeId: employee.id };
        };
        const booking = (guest, room, from, to, data = {}) => {
            seq += 1;
            return db.reservation.create({
                data: {
                    reservationRef: `ST-${born}-${seq}`, businessProfileId: profile.id, customerId: guest ? guest.id : null, serviceItemId: room?.id ?? null,
                    status: 'CONFIRMED', startDatetime: new Date(day(from)), endDatetime: new Date(day(to)), amountUsdc: 0, currency: 'GHS', amountGhs: 300 * (to - from), ...data,
                },
            });
        };
        return { owner, profile, room, staff, booking };
    }

    async function close() {
        as(null);
        if (madeHotels.length) {
            const where = { businessProfileId: { in: madeHotels } };
            await db.dineInTab.deleteMany({ where });
            await db.hotelHousekeepingTask.deleteMany({ where });
            await db.reservation.deleteMany({ where });
            await db.hotelRateOverride.deleteMany({ where });
            await db.hotelRoom.deleteMany({ where });
            await db.businessEmployee.deleteMany({ where });
        }
        await db.$disconnect();
    }

    const told = (user) => sent.filter((n) => n.userId === user.id);
    return { db, app, sent, told, as, person, hotel, close };
}

module.exports = { createWorld, day, DAY };
