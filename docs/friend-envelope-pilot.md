# Encrypted friend delivery pilot

This path is closed by default. No migration or flag change is part of this release. Ordinary direct messages continue to use the existing server-readable service. Do not represent them as end-to-end encrypted.

## What crosses the network

After explicit enrollment a native client can register its public device information. A key bundle for a friendship requires the accepted pair and block checks. The same key directory can still serve eligible personal conversations. Keys belong to one active device per account in this phase.

A client submits one encrypted packet and a local delivery identifier to the friendship message route. It must retry the same packet until the matching acknowledgement arrives. An invalid or disabled packet must fail without resubmission as ordinary text. Both legacy socket senders reject mixed requests. The existing delivery event carries the envelope and public sender binding. The notification preview is generic. The server can still see the accounts, friendship, devices, timing and approximate message size. Retention settings still apply. The server cannot verify that the recipient actually read the message.

## Before general use

Validate both platforms on physical devices, device loss and revocation, key replenishment and user verification, simultaneous first contact, delayed first contact, duplicates, account switching, expiry, local erasure and restoration. Validate native key storage and platform backup exclusions. Validate older clients, notification previews, quotes, edits, search, forwarding, attachments, linked devices, groups and abuse reporting. Require independent review before activation. Do not purge existing messages or financial records as part of this work.
