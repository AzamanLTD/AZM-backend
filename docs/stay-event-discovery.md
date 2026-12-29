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
