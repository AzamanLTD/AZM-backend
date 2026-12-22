# Local chat test

This runs direct and group chat between several signed-in profiles against the real chat routes and live sockets, with an in-memory database. It needs the backend dependencies installed and the Prisma client generated. Leave ports 55489 and 53123 free. No external database or account is needed.

Install the two test packages outside the checkout, then run the checks.

~~~powershell
$lab = Join-Path $env:TEMP 'azm-chat-lab'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund @electric-sql/pglite-socket@0.3.4 socket.io-client@4
$env:NODE_PATH = Join-Path $lab 'node_modules'
$env:CHAT_LAB = '1'
$env:CHAT_STEP = 'check'
node test-support/chat-loopback.cjs
~~~

The run makes two rounds on one server, prints one line per check and stops the server itself. `CHAT_ROUNDS` changes the number of rounds. Each round ends its friendships and makes new groups, so rounds do not depend on each other.

| Line | Meaning |
| --- | --- |
| PASS | The server did what it must do. |
| FAIL | It did not. The run exits with 1. |
| GAP | A fault known today is still there. It does not fail the run and is never counted as a pass. |
| CLOSED | A known fault is gone. Change that line from `gap` to `check` so it cannot come back. |

To keep the server up for a client instead, set `$env:CHAT_STEP = 'serve'`, wait for READY, and stop it with Ctrl+C. It also exits after twenty minutes. A client names its profile in the `x-lab-user` header. A socket client first asks `GET /lab/token` with that header and connects with the token.

## Profiles

| Profile | Part |
| --- | --- |
| 1, 2, 3 | Friends and group members. 1 is the group admin. |
| 4 | A signed-in stranger with a group of their own, connected throughout. |
| 5 | A banned account. |

## What it covers

- Friend request, acceptance and refusal of messages before acceptance.
- Direct and group text over REST and over sockets, replies, unread counts and direct read receipts.
- Picture, voice note and document uploads. A picture is sent in both kinds of chat and read back byte for byte. The voice note is sent in a direct chat; the document is uploaded but not sent.
- Direct edits over REST and sockets, group edits over sockets, the fifteen-minute limit on direct edits, and deletion of direct messages.
- Forwarding between direct and group chats, and what must not be forwarded.
- Opening a socket: no token, a forged or superseded token, and a banned or deleted account are refused.
- Isolation: reading, writing, live rooms, search, stars, mutes, other groups' admins and removed members. A sender named in the request is ignored.

## Known gaps

These were seen on the current code.

| Gap | Where |
| --- | --- |
| A star is stored on the message, so it shows for both people. | `controllers/messageActionController.js`, `toggleStar` |
| Group read marks are never saved or announced, and the read list answers 503 for members. The code uses a `GroupReadCursor` table that is not in the schema. | `services/chatSocketService.js`, `services/groupChatSocketService.js`, `controllers/groupChatController.js` |

## How it stays local

The fixture replaces sign-in with short-lived local tokens and mounts only the chat routes, without money transfers between friends. It refuses connections and name lookups outside this machine, and refuses to load installers. Upload writes go to a temporary folder that is removed on exit; other writes inside the checkout through the synchronous file calls and write streams are refused.

## What it cannot prove

The app uses one database connection here, so concurrent transactions are not tested. Files are stored on local disk, not with the storage provider. Uploaded test files are tiny, so size limits are not tested. Push alerts are not sent: no profile has a device. Real sign-in, request limits on REST routes, several server instances, the native `/ws` bridge, trade and business chat, calls, typing, reactions, disappearing messages and the app's own screens are not covered.
