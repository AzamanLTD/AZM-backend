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

The steps run once per server. To repeat them, stop the fixture with Ctrl+C and start it again. It also exits after twenty minutes. Close the test terminals to clear their environment settings.

## What it covers

The real Business OS routes, token check, rights check and services run against the current schema in an in-memory database. The two housekeepers hold the default rights of their role; the supervisor is also given the inspect right. The tests use each client's own service code, not its screens.

The fixture replaces sign-in: it signs a short-lived local token for the test user named in `x-lab-user`. It serves only the routes in this handoff, refuses connections outside this machine and refuses to load installers.

## What it cannot prove

It uses one database connection, so it cannot prove concurrent transaction isolation. The photo is an address only: no file is taken, uploaded or stored. Screens, notifications, live updates and real sign-in are not covered.
