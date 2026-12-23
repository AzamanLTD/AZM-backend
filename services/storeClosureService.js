'use strict';

// =============================================================================
// Holiday and special-hours closures at checkout.
//
// The owner records closures per branch in BusinessLocationHoursException
// (portal: Locations > Holiday hours). They are published to customers
// (services/businessLocationService.getPublicLocations); this module makes
// online checkout keep to them.
//
// Rule: an online order is refused (409 STORE_CLOSED) only when EVERY active
// branch of the business is closed right now by an exception for today
// (Africa/Accra, UTC+0):
//   - isClosed: closed all day;
//   - openTime / closeTime ("HH:mm"): open only inside that window today.
// A branch with no exception today counts as open (regular weekly hours are
// not enforced here), and a business with no branches is never refused.
// When the closure is known to end today, reopensAt ("HH:mm") is sent.
// =============================================================================

const STORE_CLOSED = 'STORE_CLOSED';

const accraNow = (now) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).reduce((acc, p) => ({ ...acc, [p.type]: p.value }), {});
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hhmm: `${parts.hour}:${parts.minute}` };
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// Is this exception closing the branch at `hhmm`? Returns { closed, reopensAt }.
function exceptionClosesAt(exception, hhmm) {
  if (!exception) return { closed: false, reopensAt: null };
  if (exception.isClosed) return { closed: true, reopensAt: null };
  const open = HHMM.test(exception.openTime || '') ? exception.openTime : null;
  const close = HHMM.test(exception.closeTime || '') ? exception.closeTime : null;
  if (!open && !close) return { closed: false, reopensAt: null };
  if (open && hhmm < open) return { closed: true, reopensAt: open };
  if (close && hhmm >= close) return { closed: true, reopensAt: null };
  return { closed: false, reopensAt: null };
}

// null when the business can take an order now; otherwise the refusal.
async function findClosureRefusal(prisma, { businessProfileId, now = new Date() }) {
  if (!prisma?.businessLocation?.findMany) return null;
  const { date, hhmm } = accraNow(now);
  const day = new Date(`${date}T00:00:00.000Z`);
  const locations = await prisma.businessLocation.findMany({
    where: { businessProfileId, isActive: true },
    select: {
      id: true,
      hoursExceptions: {
        where: { date: day },
        select: { isClosed: true, openTime: true, closeTime: true },
      },
    },
  });
  if (!locations.length) return null;
  const reopenings = [];
  for (const location of locations) {
    const verdict = exceptionClosesAt((location.hoursExceptions || [])[0], hhmm);
    if (!verdict.closed) return null;
    if (verdict.reopensAt) reopenings.push(verdict.reopensAt);
  }
  const reopensAt = reopenings.sort()[0] || null;
  return {
    status: 409,
    code: STORE_CLOSED,
    message: reopensAt
      ? `This shop is closed for the holiday until ${reopensAt} today. Nothing was charged.`
      : 'This shop is closed today for a holiday. Nothing was charged.',
    reopensAt,
  };
}

function sendClosureRefusal(res, refusal) {
  if (!refusal) return false;
  res.status(refusal.status).json({
    success: false, code: refusal.code, message: refusal.message, reopensAt: refusal.reopensAt,
  });
  return true;
}

module.exports = { STORE_CLOSED, findClosureRefusal, sendClosureRefusal, exceptionClosesAt, accraNow };
