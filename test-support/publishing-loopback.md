# Local story and storefront publishing test

This follows a shop story (create, read, view, remove) and a storefront page (draft, save, publish, read) between separate users: the shop owner, a manager, a customer, the owner of another shop and a cashier. It needs one PowerShell terminal in this repository, with dependencies installed and the Prisma client generated. Leave ports 55490 and 53124 free. No external database or account is needed.

Install the test socket adapter outside the checkout (shared with the other handoff tests), then run the check.

~~~powershell
$lab = Join-Path $env:TEMP 'azm-floor-lab24'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund @electric-sql/pglite-socket@0.3.4
$env:NODE_PATH = Join-Path $lab 'node_modules'
$env:PUBLISHING_LAB = '1'
node test-support/publishing-loopback.cjs check
~~~

The check starts the server, makes every request over HTTP, prints the result and stops. The exit code is 0 only when every PASS line passed.

To point a client at the same server, leave out `check`. Wait for READY, use `http://127.0.0.1:53124`, and send `x-lab-user` with a number from the table. Without that header a request is signed out. Stop it with Ctrl+C; it also exits after twenty minutes.

| User | Who |
| --- | --- |
| 1 | Owner of `publishing-lab` |
| 2 | Manager there, with the default rights of the role |
| 3 | Customer who follows the shop and is the owner's friend |
| 4 | Owner of `other-lab` |
| 5 | Cashier at `publishing-lab`, with the default rights of the role |

## What it covers

- Stories: an uploaded picture reaches the customer's feed and the shop's stories with the same bytes, a view counts for that viewer only, nobody but the author can remove it, and removal takes it from both reads.
- Story refusals: only the shop's owner and staff holding `marketing.publish` can post in its name, a business that does not exist is refused, and a file that is not a supported photo or video is refused whatever type it claims. A refused story leaves no file. A personal story sent as `application/octet-stream`, as the app sends it, still works.
- Storefront: only people with the storefront right reach the draft, a saved draft stays private, an old copy can be neither saved nor published, a published page is read by the customer and by a signed-out visitor, a second publish replaces the first, a theme that needs a stake is refused, and one owner cannot act for another shop.

The real routes, token check, rights check and services run against the current schema in an in-memory database. The two themes, the friendship and the follow are put in directly.

The fixture replaces sign-in: it signs a short-lived local token for the test user. It serves only the routes used here, refuses connections from its own code to outside this machine and refuses to load installers. Cloud storage is off, so the upload service saves to a local file; those writes go to a temporary folder that is removed on exit.

## Story removal

A shop owner can remove a staff story linked to that shop. Staff personal stories stay under their author's control. Original local uploads stop serving when the story disappears, unless a stored highlight still references them. This check covers access to the local URL. Physical deletion and cloud storage retention require separate handling.

## Run the Studio clients together

Use the adapter above and matching client worktrees with dependencies already installed. Run this from the backend root in a new PowerShell session. Flutter must be on PATH. The runner starts and stops the disposable server itself. The second argument is optional for a portal-only run.

~~~powershell
$env:NODE_PATH = Join-Path $env:TEMP 'azm-floor-lab24/node_modules'
node test-support/studio-client.cjs ../release-businessPortal ../app-review-2
~~~

The portal uses its own API client to save as manager, reject a stale edit, publish two versions and restore the first. The customer and signed-out visitor see only the published subtitle. A different owner cannot restore that revision. The Flutter client reads the restored page, sees a conflicting edit, refreshes and publishes the new revision. The portal then checks both public views and the four author entries. Versions already stored by older releases remain unchanged.

The default `work-handoffs.ps1` suite also runs the full Studio sequence. To run just that handoff, pass `-Cases studio` with both `-Portal` and `-App`. Each round launches its own disposable database. The Studio runner manages its own server lifecycle and does not use the optional trace recorder from the other handoffs.

The fixture applies the repository's inventory reservation and size stock migrations inside the disposable database. The public product listing reads reserved quantities when an item runs low. Generating only the Prisma tables leaves this path incomplete and can break the next price query on the local socket.

## What it cannot prove

It uses one database connection, so it cannot prove concurrent saves or publishes; old copies are tested one after the other. The standalone check omits the clients. Neither run covers full screens, real sign-in, cloud storage, the Redis cache, live updates, boosts, story expiry, product stories, rate limits, account deletion holds or the other middleware mounted before the routers.
