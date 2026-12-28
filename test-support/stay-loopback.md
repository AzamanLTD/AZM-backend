# Local housekeeping handoff test

This follows one checkout clean through both clients: the portal assigns it, the app finishes it, the portal sends it back after inspection, the app does it again, and the portal passes it. Use three PowerShell terminals, one per repository, with dependencies installed and the backend Prisma client generated. Leave ports 55484 and 53118 free. No external database or account is needed.

In the backend, install the test socket adapter outside the checkout (shared with the restaurant handoff test) and start the fixture.

~~~powershell
$lab = Join-Path $env:TEMP 'azm-floor-lab24'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund @electric-sql/pglite-socket@0.3.4
$env:NODE_PATH = Join-Path $lab 'node_modules'
$env:STAY_LAB = '1'
node test-support/stay-loopback.cjs
~~~

Wait for READY. In the business portal terminal, set the server once.

~~~powershell
$env:VITE_API_URL = 'http://127.0.0.1:53118'
$env:STAY_LAB = '1'
~~~

Then run these six steps in order.

| Step | Repository | Command |
| --- | --- | --- |
| 1. Create and assign | Portal | `$env:STAY_STEP = 'assign'; node node_modules/vitest/vitest.mjs run src/test/stay-loopback.test.js` |
| 2. Finish | App | `flutter test --no-pub --dart-define=STAY_LAB=true --dart-define=STAY_STEP=finish test/work/stay_loopback_test.dart` |
| 3. Fail the inspection | Portal | `$env:STAY_STEP = 'fail'; node node_modules/vitest/vitest.mjs run src/test/stay-loopback.test.js` |
| 4. Clean again | App | `flutter test --no-pub --dart-define=STAY_LAB=true --dart-define=STAY_STEP=rework test/work/stay_loopback_test.dart` |
| 5. Pass the inspection | Portal | `$env:STAY_STEP = 'pass'; node node_modules/vitest/vitest.mjs run src/test/stay-loopback.test.js` |
| 6. See it closed | App | `flutter test --no-pub --dart-define=STAY_LAB=true --dart-define=STAY_STEP=closed test/work/stay_loopback_test.dart` |

To exercise mobile inspection instead of the portal at step 5, run `flutter test --no-pub --dart-define=STAY_LAB=true --dart-define=STAY_STEP=inspect test/work/stay_loopback_test.dart` in the app. This checks that the cleaner cannot approve the task, rejects a stale completion time, and confirms that the supervisor can approve the latest clean. Continue with step 6.

The steps run once per server. To repeat them, stop the fixture with Ctrl+C and start it again. It also exits after twenty minutes. Close the test terminals to clear their environment settings.

## Switching between two jobs

This portal step needs no app step. It uses its own two hotels, so it runs on a fresh server or after the six steps above, once per server.

~~~powershell
$env:STAY_STEP = 'switch'; node node_modules/vitest/vitest.mjs run src/test/stay-loopback.test.js
~~~

User 5 is a supervisor who inspects at the first hotel and a housekeeper at the second, may change rooms at both, and each hotel has a room 301. The step reads each hotel in turn, opens a clean at each, then tries to change the other hotel's room from each job: its status, its details, a new clean, and assigning, ticking, finishing or inspecting its clean. The server must refuse every one and leave the rooms and cleans of both hotels as they were. The right to inspect must not follow the person to the second hotel. The same work at the right hotel then changes that hotel only. Naming a hotel where the person has no job is refused.

The portal client sends the selected workplace in the x-azaman-business header. The fixture checks this header and injects only a test identity. Without a selected workplace the server resolves the earliest job. The automated handoff runs this step last. This checks API behaviour and does not exercise a workplace picker.

The app's switch is not part of this step, and `work-handoffs.ps1` does not run it.

## What it covers

The real Business OS routes, token check, rights check and services run against the current schema in an in-memory database. The two housekeepers hold the default rights of their role; the supervisor is also given the inspect right. The tests use each client's own service code, not its screens.

The fixture replaces sign-in: it signs a short-lived local token for the test user named in `x-lab-user`. It serves only the routes in this handoff, refuses connections outside this machine and refuses to load installers.

## What it cannot prove

It uses one database connection, so it cannot prove concurrent transaction isolation. The photo is an address only: no file is taken, uploaded or stored. Screens, notifications, live updates and real sign-in are not covered.
