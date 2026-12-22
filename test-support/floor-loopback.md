# Local restaurant handoff test

Use three PowerShell terminals, one per repository, with dependencies installed and the backend Prisma client generated. Leave ports 55483 and 53117 free. No external database or account is needed.

In the backend, install the test socket adapter outside the checkout and start the fixture.

~~~powershell
$lab = Join-Path $env:TEMP 'azm-floor-lab24'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund @electric-sql/pglite-socket@0.3.4
$env:NODE_PATH = Join-Path $lab 'node_modules'
$env:FLOOR_LAB = '1'
node test-support/floor-loopback.cjs
~~~

Wait for READY. The server creates the schema in memory, seats two synthetic guests using the QR join service and checks duty changes. It binds only to loopback. It substitutes test identities for login and uses one database connection. It cannot prove concurrent transaction isolation, device notifications or authentication.

In the business portal, claim the first table.

~~~powershell
$env:VITE_API_URL = 'http://127.0.0.1:53117'
$env:FLOOR_LAB = '1'
$env:FLOOR_RETURN = '0'
node node_modules/vitest/vitest.mjs run src/test/floor-loopback.test.js
~~~

In the Flutter repository, verify the claim, release the table, check that exactly one worker is alerted and claim it as worker four.

~~~powershell
flutter test --no-pub --dart-define=FLOOR_LAB=true test/work/floor_loopback_test.dart
~~~

Back in the portal, check worker four's claim and take the table again.

~~~powershell
$env:FLOOR_RETURN = '1'
node node_modules/vitest/vitest.mjs run src/test/floor-loopback.test.js
~~~

Repeat the last two commands in alternation. Stop the fixture with Ctrl+C when finished. It also exits after twenty minutes. Close the test terminals to clear their environment settings.
