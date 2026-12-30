# Local shop stock round trip

This follows one product's stock through both clients: the portal stocks it and starts a count, the app sells it, the portal finds its count out of date and counts again, both sell and correct it until it runs out, and the portal receives a delivery the app can sell. Use three PowerShell terminals, one per repository, with dependencies installed and the backend Prisma client generated. Leave ports 55485 and 53119 free. No external database or account is needed.

In the backend, install the test socket adapter outside the checkout (shared with the restaurant and hotel tests) and start the fixture.

~~~powershell
$lab = Join-Path $env:TEMP 'azm-floor-lab24'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund @electric-sql/pglite-socket@0.3.4
$env:NODE_PATH = Join-Path $lab 'node_modules'
$env:SHOP_LAB = '1'
node test-support/shop-loopback.cjs
~~~

Wait for READY. In the business portal terminal, set the server once.

~~~powershell
$env:VITE_API_URL = 'http://127.0.0.1:53119'
$env:SHOP_LAB = '1'
~~~

Then run these six steps in order.

| Step | Repository | Command | Stock after |
| --- | --- | --- | --- |
| 1. Stock it, start a count | Portal | `$env:SHOP_STEP = 'stock'; node node_modules/vitest/vitest.mjs run src/test/shop-loopback.test.js` | 10 |
| 2. Sell three | App | `flutter test --no-pub --dart-define=SHOP_LAB=true --dart-define=SHOP_STEP=sell test/work/shop_loopback_test.dart` | 7 |
| 3. Count again, sell two | Portal | `$env:SHOP_STEP = 'count'; node node_modules/vitest/vitest.mjs run src/test/shop-loopback.test.js` | 4 |
| 4. Correct it, sell out | App | `flutter test --no-pub --dart-define=SHOP_LAB=true --dart-define=SHOP_STEP=correct test/work/shop_loopback_test.dart` | 0 |
| 5. Receive a delivery | Portal | `$env:SHOP_STEP = 'deliver'; node node_modules/vitest/vitest.mjs run src/test/shop-loopback.test.js` | 12 |
| 6. Sell one from the new delivery and retry the receipt | App | `flutter test --no-pub --dart-define=SHOP_LAB=true --dart-define=SHOP_STEP=restocked test/work/shop_loopback_test.dart` | 11 |

The steps run once per server. To repeat them, stop the fixture with Ctrl+C and start it again. It also exits after twenty minutes. Close the test terminals to clear their environment settings.

## Switching between two jobs

This portal step needs no app step. It uses its own two shops, so it runs on a fresh server or after the six steps above, once per server.

~~~powershell
$env:SHOP_STEP = 'switch'; node node_modules/vitest/vitest.mjs run src/test/shop-loopback.test.js
~~~

User 5 is a stock keeper at both shops, with the same rights, and both sell one item under the same barcode. The step reads each shelf in turn, opens a count and an order at each, then tries to change the other shop's stock from each job: a correction, a product edit, a count line, a reconcile, a delivery and a new order. The server must refuse every one and leave the products, counts, orders and stock history of both shops as they were. The same work at the right shop then changes that shop only. Naming a shop where the person has no job is refused.

The portal client sends the selected workplace in the x-azaman-business header. The fixture checks this header and injects only a test identity. Without a selected workplace the server resolves the earliest job. The automated handoff runs this step last. This checks API behaviour and does not exercise a workplace picker.

The app's switch is not part of this step, and `work-handoffs.ps1` does not run it.

## What it covers

The real product, till and Business OS routes, token check, rights check and services run against the current schema in an in-memory database, with the stock reservation triggers and the cedi money checks applied from their SQL files. Along the way the steps check that a retried sale is one sale, that too little cash or too little stock records nothing, that an out-of-date count or correction is refused, and that a cashier and another shop's owner cannot change this shop's stock.

The mobile till reads its shelf from GET /api/business-os/pos/products. The round trip compares its available quantity with the barcode lookup after a sale, at sell-out and after restocking.

The cashier holds the default rights of the role; the stock keeper is also given the stock rights. The tests use each client's own service code, not its screens. The portal's sale posts the same fields as its till page, because the sender is inside the page.

The fixture replaces sign-in: it signs a short-lived local token for the test user named in `x-lab-user`. It opens the cash till switch and adds one tax of 2.5 percent directly in the database. It serves only the routes in this round trip, without the server's rate limits, refuses connections outside this machine and refuses to load installers.

## Trace a received unit across clients

Run the same handoff script with `-Cases serials` to start a fresh shop fixture with two outlets belonging to different businesses. This case also runs in the default sequence. It needs matching portal and Flutter checkouts. The first shop receives two numbered units through the portal serializer. The test checks the response against the entered serials. The same worker then queries the original receipt through the Flutter stock overview. Both clients switch to a different shop and must see no matching receipt. The original shop fixture and this case use the same ports in sequence.

When running the clients separately, start the shop server with `SHOP_SERIALS=1` in addition to `SHOP_LAB=1`. Use portal step `serial-receive` followed by mobile step `serial-lookup`, portal step `serial-dispatch` and mobile step `serial-transfer` before stopping the server. The interaction covers the mobile lookup screen and the purchase order request on the web. The web client dispatches both units. The app accepts one and rejects a second decision for that unit before sending the other one back. The final quantities must be nine and one. This exercise does not prove point-of-sale or customer return tracking.

## What it cannot prove

It uses one database connection, so it cannot prove that two tills selling the last item at the same moment are kept apart. Customer app orders, reserved units above zero, Mobile Money, transfers between branches, variants, offline sales, full till screens, live updates and real sign-in are not covered.
# Automated handoffs

With the socket adapter below available through NODE_PATH, run from the backend in a fresh PowerShell process. Pass the paths to the two client repositories. The runner starts and stops each fixture in turn, waits for its own readiness signal and runs one Flutter process at a time.

~~~powershell
powershell.exe -NoProfile -File test-support/work-handoffs.ps1 -Portal ../release-businessPortal -App ../release-frontend -Rounds 2
~~~

Use `-Cases shop` for Shop alone. The default run covers floor, shop, stay and mobility, including separate fresh fixtures for mobile inspection, overnight station hours the public menu after a dish sells out and returns, and Studio publishing with mobile readback. Use `-Cases inspection`, `-Cases overnight`, `-Cases menu` or `-Cases studio` to isolate those journeys. Studio manages its own server and does not record traces. The optional `-Trace` switch requires the local Jaeger setup in tools/trace-summary. The labs use test identities. Never share their ports with another test run.

The stock and switch runs also read the same store-wide availability route used by the mobile app. The first run looks up the new item by barcode and checks stock, reservations and incoming quantities. The switch run looks up the same barcode at both shops and returns to the first. The shop and count must agree with the selected workplace on every read. The fixture allows this read through the existing business router, which still enforces store-wide stock permission.
