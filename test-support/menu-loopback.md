# Local sold-out dish round trip

This follows one dish from the portal to the public restaurant menu: the portal puts fried rice on the menu and marks it sold out, the signed-out menu shows it sold out, the portal puts it back on sale, and the menu shows it on sale again. To exercise both clients together from the backend after installing the local adapter, run the following command in a fresh PowerShell process. Adjust the paths to your worktrees.

~~~powershell
$env:NODE_PATH = Join-Path $env:TEMP 'azm-floor-lab24/node_modules'
powershell.exe -NoProfile -File test-support/work-handoffs.ps1 -Portal ../release-businessPortal -App ../app-review-2 -Cases menu -Rounds 2
~~~

The owner also switches the restaurant to table service only, then restores takeaway. A waiter cannot make that change. The signed-out Flutter client reads the same service choices as the welcome after each write. This verifies ordering availability separately from dish stock.

The runner checks the signed-out Flutter menu at both scopes after each change. Invalid flags must return 400 and leave the dish sold out. The test uses the actual clients and server with synthetic local accounts.

For manual runs, use one PowerShell terminal per repository, with dependencies installed and the backend Prisma client generated. Leave ports 55494 and 53128 free. No external database or account is needed.

In the backend, install the test socket adapter outside the checkout (shared with the shop, restaurant floor and hotel tests) and start the fixture.

~~~powershell
$lab = Join-Path $env:TEMP 'azm-floor-lab24'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund @electric-sql/pglite-socket@0.3.4
$env:NODE_PATH = Join-Path $lab 'node_modules'
$env:MENU_LAB = '1'
node test-support/menu-loopback.cjs
~~~

Wait for READY. In the business portal terminal, set the server once, then run the two steps in order.

~~~powershell
$env:VITE_API_URL = 'http://127.0.0.1:53128'
$env:MENU_LAB = '1'
$env:MENU_STEP = 'soldout'; node node_modules/vitest/vitest.mjs run src/test/menu-loopback.test.js
$env:MENU_STEP = 'restore'; node node_modules/vitest/vitest.mjs run src/test/menu-loopback.test.js
~~~

Each step reads the public menu itself, so the portal steps are a complete round trip. An app test can read the same menu after each one. The steps run once per server. To repeat them, stop the fixture with Ctrl+C and start it again. It also exits after twenty minutes. Close the test terminals to clear their environment settings.

## What a client reads

`GET /api/business/BIZ-MENU-LAB/menu`, with no sign-in. `?locationId=menu-lab-branch` gives the branch's menu. The answer is `{ success, locationId, sections, uncategorised }`. Fried rice is in `sections[0].products`, in the section named Mains; `uncategorised` is empty. Find the dish by name, because its id is new on every run.

| Field | After `soldout` | After `restore` |
| --- | --- | --- |
| `soldOut` | `true` | `false` |
| `stockState` | `"SOLD_OUT"` | `"UNTRACKED"` |
| `isAvailable` | `false` | `true` |
| `restockExpected` | `false` | `null` |
| `isActive` | `true` | `true` |
| `priceGhs` | `"45.00"` | `"45.00"` |

`stockLeft`, `restockEta` and `priceUsdc` are `null` throughout. Light soup, at `"60.00"`, stays on sale. The dish stays on the menu when it is sold out; it is not removed.

## What it covers

The real product, menu section, public menu and sold-out routes, token check, rights check and services run against the current schema in an in-memory database. The steps check that a signed-out caller, a waiter with the default rights of the role and another restaurant's owner cannot mark the dish, and that a refusal changes nothing. The manager also holds only the default rights of the role. The portal side uses the portal's own service code and the functions its Products page reads the answers with, not its screens.

The fixture replaces sign-in: it signs a short-lived local token for the test user named in `x-lab-user`, and a request without that header stays signed out. It serves only the routes in this round trip, without the server's rate limits, refuses connections outside this machine and refuses to load installers.

## What it cannot prove

Live updates are not covered: the menu is read again after each change. Refusing an order for a sold-out dish, a dish that runs out by counted stock, the kitchen's own sold-out button, serving hours, screens and real sign-in are not covered either.

## Order-time availability

With the same local lab environment, run `node test-support/menu-loopback.cjs order-check`. It uses a disposable database on loopback port 55495 and no HTTP listener. It checks both product lock modes through Prisma before a dish sells out, while unavailable, and after restoration. A single connection cannot prove how concurrent transactions wait.
