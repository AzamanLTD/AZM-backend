# Stay event likes and discovery

A scheduled hotel poster has one story identity. Anyone signed in with an active
account can like an eligible event once and remove that like. A like never
changes attendance, reserves a place, issues a ticket or creates a payment.

## Discovery

`GET /api/stories/events/discovery` requires sign-in. The response has
`success` and an ordered `events` list of up to four `{hotel, story}` pairs.
Use the supplied order and open the exact story within its linked hotel.
A business has at most one poster on this rail. The full events grid remains
available separately.

The server considers public scheduled Stay events whose posters are still
visible and whose end is in the future. It excludes suspended, paused, unlisted
and testing venues. It considers the first 20 live and then, if needed, the
first 20 upcoming candidates. Within each group, higher like counts come first.
Earlier starts and then lower story IDs break ties. RSVPs, paid placement,
the author's identity and the viewer's browsing history never affect the order.

Each eligible poster has `likeCount` and `liked` for the signed-in viewer.
The same fields accompany eligible posters returned by
`GET /api/marketplace/business/:id/stories`. Missing fields mean voting is
unavailable. The client should omit the control. Responses are private and
must never be cached across accounts.

## Write and recovery

`PUT /api/stories/:id/like` takes a boolean `liked` and the exact
`expectedStartsAt` ISO UTC timestamp seen on that poster. The authenticated
session supplies the member identity. The response contains `success`,
`storyId`, `liked` and `likeCount`. Repeating the same request is safe.
A changed start returns 409 and an unavailable poster returns 404. On an
uncertain result, refresh the poster before showing a new state.

The schema change is `20270105190000_stay_event_likes`. Existing tables
need no backfill. The user export includes the member's own liked story IDs
and timestamps. Erasing an account removes its likes and deleting a poster
cascades to its votes. Public read paths expose no list of voters.

## Event door access

Before the first shift with the updated server, the hotel owner should grant
**Admit event guests** (`hotel.events.admit`) to each employee responsible for
the door, including existing publishers who also check passes. No staff role
receives this right by default. An owner or existing full-access employee can
continue to work the door. An employee with role assignments needs this right
in the stored staff permissions and across the whole hotel in the active
assignments. Event posters have no outlet identifier. A grant limited to one
outlet cannot open the hotel-wide report.

Both `GET /api/stories/events/attendance` and `POST /api/stories/:id/admit`
require the chosen hotel in `x-azaman-business` and the matching
`businessProfileId` in the query or body. On a 403 `EVENT_PERMISSION` with
`requiredPermission` set to `hotel.events.admit`, clear attendance information
and refresh workplace access. The report contains counts only. A scan
confirms entry only after a successful response. No admission code belongs in
logs. Administrator impersonation cannot operate the door.

Guest RSVPs and pass generation are unchanged. Staff still need
`marketing.publish` to publish or reschedule an event. The door right grants
neither operation.
