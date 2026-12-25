// __tests__/helpers/dayStay.js
// A hotel that sells rooms for the day, beside helpers/stayHotel.js.
'use strict';

const { day } = require('./stayHotel');

const TIMES = Object.freeze({ checkInTime: '17:00', checkOutTime: '09:00' });

/** Only the date is pinned; everything that waits still runs. */
const RUNNING = [
    'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
    'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
];
/** clock('09:05'): from now on it is that time of `date`. */
const pinned = (date) => (time) => jest.useFakeTimers({ now: new Date(`${date}T${time}:00.000Z`), doNotFake: RUNNING });

/** That time, `n` days from today. */
const at = (time, n = 0) => new Date(`${day(n)}T${time}:00.000Z`);

/** Rooms from 09:00 to 17:00, nights from 17:00 to 09:00. */
const dayHotelIn = (w, more = {}) => w.hotel({ businessMeta: TIMES, dayStayOn: true, dayStayFrom: '09:00', dayStayUntil: '17:00', ...more });

/** What makes a booking a day stay, `n` days from today. */
const forDay = (n = 0, from = '09:00', until = '17:00') => ({ dayStay: true, startDatetime: at(from, n), endDatetime: at(until, n), amountGhs: '120.00' });

module.exports = { TIMES, pinned, at, dayHotelIn, forDay };
