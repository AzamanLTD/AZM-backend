'use strict';

/**
 * A coach company on real PostgreSQL behind the real routes, for the ride
 * suites: the app with its notices caught, sign-in for anybody, and seeds.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./factories');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function rideWorld() {
    const w = { notices: [], db: null, app: null };
    let seq = 0;
    const n = () => { seq += 1; return `${Date.now().toString(36)}${seq}`.toUpperCase(); };

    w.start = async () => {
        process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'ab'.repeat(32);
        w.db = new PrismaClient();
        w.app = express();
        w.app.use(express.json());
        w.app.set('prisma', w.db);
        w.app.set('logger', { info() {}, warn() {}, error() {} });
        w.app.set('notificationService', { sendNotification: async (notice) => { w.notices.push(notice); return { id: 'n' }; } });
        w.app.use('/api/business-os', require('../../routes/businessOSRoutes'));
        w.app.use('/api/marketplace', require('../../routes/marketplaceRoutes'));
        w.app.use('/api/business', require('../../routes/businessRoutes'));
        await w.db.globalSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
    };
    w.stop = async () => {
        await w.db.$executeRawUnsafe('TRUNCATE TABLE "User", "BusinessProfile" RESTART IDENTITY CASCADE');
        await w.db.globalSettings.updateMany({ data: { rideCounterSmsEnabled: false } });
        await w.db.$disconnect();
    };
    /** A fresh company: { owner, biz }. */
    w.company = (businessName = 'Volta Coaches') => seedBusiness(w.db, { owner: { availableBalance: 0 }, businessName });
    w.person = (over = {}) => seedUser(w.db, { availableBalance: 0, ...over });
    w.staff = async (biz, permissions, over = {}) => {
        const user = await w.person();
        const employee = await w.db.businessEmployee.create({
            data: { businessProfileId: biz.id, userId: user.id, title: 'Staff', role: 'STAFF', status: 'ACTIVE', permissions, ...over },
        });
        return { ...user, employee };
    };
    w.map = (seats) => ({
        rows: Math.ceil(seats / 4), cols: 4,
        layout: Array.from({ length: seats }, (_, i) => ({ seatId: `S${i + 1}`, row: Math.floor(i / 4), col: i % 4, type: 'SEAT' })),
    });
    w.vehicle = async (biz, { seats = 0, ...over } = {}) => {
        const vehicle = await w.db.transitVehicle.create({
            data: { businessProfileId: biz.id, type: 'BUS', make: 'Toyota', model: 'Coaster', licensePlate: `GT ${n().slice(-6)}`, capacity: seats || 4, ...over },
        });
        if (seats) await w.db.transitSeatMap.create({ data: { vehicleId: vehicle.id, ...w.map(seats) } });
        return vehicle;
    };
    w.trip = (biz, vehicle, over = {}) => w.db.transitTrip.create({
        data: {
            businessProfileId: biz.id, vehicleId: vehicle.id, routeName: 'Accra to Kumasi', origin: 'Accra', destination: 'Kumasi',
            departureAt: new Date(Date.now() + 2 * DAY), arrivalAt: new Date(Date.now() + 2 * DAY + 5 * HOUR),
            fareUsdc: 0, fareGhs: '120.00', availableSeats: vehicle.capacity, ...over,
        },
    });
    /** A live booking with seats, counted off the trip. customer null: a counter ticket. */
    w.booking = async (trip, customer, seatIds, over = {}) => {
        const booking = await w.db.transitBooking.create({
            data: {
                businessProfileId: trip.businessProfileId, vehicleId: trip.vehicleId, tripId: trip.id, customerId: customer ? customer.id : null,
                bookingRef: `TB-${n()}`, status: 'CONFIRMED', pickupAddress: trip.origin, dropoffAddress: trip.destination,
                scheduledAt: trip.departureAt, amountUsdc: 0, currency: 'GHS', amountGhs: (120 * seatIds.length).toFixed(2), ...over,
            },
        });
        await w.db.transitBookingSeat.createMany({ data: seatIds.map((seatId) => ({ bookingId: booking.id, tripId: trip.id, seatId })) });
        await w.db.transitTrip.update({ where: { id: trip.id }, data: { availableSeats: { decrement: seatIds.length } } });
        return booking;
    };
    w.counter = (trip, seatIds, { name = 'Ama', phone = '+233240000009', ...over } = {}) => w.booking(trip, null, seatIds, {
        metadata: { channel: 'COUNTER', paidBy: 'CASH', buyer: { name, phone } }, ...over,
    });

    const auth = (user) => `Bearer ${jwt.sign({ id: user.id, username: user.username, role: user.role, tokenVersion: user.tokenVersion || 0 }, process.env.JWT_SECRET)}`;
    const send = (method, user, path, body) => {
        const call = request(w.app)[method](path).set('Authorization', auth(user));
        return body === undefined ? call : call.send(body);
    };
    for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
        w[method] = (user, path, body) => send(method, user, path.startsWith('/api') ? path : `/api/business-os${path}`, body);
    }
    /** The notices one person got, as titles. */
    w.toldTo = (user) => w.notices.filter((x) => x.userId === user.id);
    return w;
}

module.exports = { rideWorld, HOUR, DAY };
