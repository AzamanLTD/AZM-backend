# Local Ride and Fuel handoff test

This follows a driver assignment and a change of station hours from the business portal to Work in the app. Use three PowerShell terminals, one per repository, with dependencies installed and the backend Prisma client generated. Leave ports 55486 and 53120 free. No external database or account is needed.

In the backend, install the test socket adapter outside the checkout and start the fixture.

~~~powershell
$lab = Join-Path $env:TEMP 'azm-floor-lab24'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund @electric-sql/pglite-socket@0.3.4
$env:NODE_PATH = Join-Path $lab 'node_modules'
$env:MOBILITY_LAB = '1'
node test-support/mobility-loopback.cjs
~~~

Wait for READY. If the start fails because a port is in use, another run is under way; do not run the steps against it, because they change its data.

Run the four steps in this order, once per start of the fixture.

1. Portal: assign a driver, refuse a clash, save new hours and close the station today.

~~~powershell
$env:VITE_API_URL = 'http://127.0.0.1:53120'
$env:MOBILITY_LAB = '1'
$env:TZ = 'UTC'
$env:MOBILITY_STEP = 'publish'
node node_modules/vitest/vitest.mjs run src/test/mobility-loopback.test.jsx
~~~

2. Flutter: read the journey as the driver and the closed day as the attendant.

~~~powershell
flutter test --no-pub --dart-define=MOBILITY_LAB=true --dart-define=MOBILITY_STEP=published test/work/mobility_loopback_test.dart
flutter test --no-pub --dart-define=MOBILITY_LAB=true --dart-define=MOBILITY_STEP=published test/work/passenger_loopback_test.dart
~~~

The passenger has no workplace. The second test finds tomorrow's Accra to Tamale departure, then checks that the result disappears when restricted to the other operator.

3. The portal checks the driver in, starts the duty and confirms that early completion is refused. It records departure and arrival through the trip status route before finishing the duty and removing the holiday. To keep a 23:00 UTC trip deterministic, this standalone Node 24 process sets its date to 22:00, then 23:00 for departure and 23:30 for arrival. Real timers, authentication checks and database writes still run. The separate overnight fixture uses the normal clock.

~~~powershell
$env:MOBILITY_STEP = 'finish'
node node_modules/vitest/vitest.mjs run src/test/mobility-loopback.test.jsx
~~~

4. Flutter: the journey is gone and the saved hours are back.

~~~powershell
flutter test --no-pub --dart-define=MOBILITY_LAB=true --dart-define=MOBILITY_STEP=finished test/work/mobility_loopback_test.dart
~~~

Finish all four steps on the same Ghana day, because the trip and the holiday are dated today. Stop the fixture with Ctrl+C. It also exits after twenty minutes.

The server creates the schema in memory, binds only to loopback, and refuses outside connections and installers. The real routes, token check, rights and services run. The fixture signs a short-lived token for a test identity in place of login, and does not mount the rate limiters or the other global middleware. It uses one database connection, so it cannot prove concurrent assignments. It does not cover login, notifications, live refresh of an open screen, or devices.

## Overnight opening

For a standalone check, start a fresh server with MOBILITY_OVERNIGHT=1 in addition to MOBILITY_LAB=1. Run the Flutter command with MOBILITY_STEP=overnight before any portal steps. The station has a special opening yesterday from 21:00 until 02:00. The client reads it over HTTP and checks the result at a simulated time after midnight. Stop this fixture before running the standard sequence.
