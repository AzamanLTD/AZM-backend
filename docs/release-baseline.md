# Supported production baseline for the release chain

This records what the release chain (`npm run release`) actually requires, measured
rather than assumed. It exists because two different questions get conflated:

1. "Does the release chain install this feature?" — yes, for every overlay it
   ships, on a database already carrying the base schema.
2. "Can the release chain build a database from nothing?" — **no**, and it never
   could.

## The baseline

The chain runs against a database whose **base schema is already provisioned at
the release commit** — i.e. every table Prisma declares in `prisma/schema.prisma`.
The owner must also have applied the payment participant migration
(`20261227180000_payment_participants`) and the Shop acceptance migration
(`20261227210000_shop_acceptance`). The release chain checks the payment
participant migration and stops if it is incomplete. It cannot safely infer
historical participants or remove an existing foreign key on its own.

On an empty disposable test database, `pushTestSchema` creates the Prisma
tables, columns and indexes and then installs the two checks and the payment
insert trigger from those migrations. The fixture leaves every currency check
and money-settings trigger to the release chain. Never use that test helper
to upgrade an existing database.

## Current disposable database verification

On 28 December 2026 the baseline test passed all five assertions on local
PostgreSQL 16. Both release runs completed. The second reported zero additions
and zero failures. The final order checks included `shop_acceptance_state`
alongside all three currency checks. The test also verified the three
money-settings triggers and the cedi columns. This exercise covers an empty
fixture with the prerequisites installed. Historical data migration and
production readiness require separate verification.

## Historical evidence before the payment participant migration

On a clean disposable database created empty and provisioned to the baseline with a
single `prisma db push`, the complete `npm run release` chain was run twice:

| Run | Exit | Result |
|---|---|---|
| 1 | 0 | all installers applied |
| 2 | 0 | `added: 0, already present: 74, dropped obsolete: 0, failed: 0` |

No `does not exist` error appears in either run's output, so the chain has no
hidden dependency on a table an earlier installer forgot to create **at this
baseline**.

After both runs, the objects this branch owns are present and singular:

- `BusinessOrder`: `ck_businessorder_currency_shape`, `ck_businessorder_currency_allowed`,
  `ck_businessorder_amount_present`
- `AdminMoneySettingRevision`: `admin_money_setting_revision_no_update`,
  `admin_money_setting_revision_no_delete`, `admin_money_setting_revision_no_truncate`

This is enforced by `__tests__/release-chain-baseline.pg.test.js`.

## Known limitation: the chain cannot bootstrap from empty

Standing up the chain against a genuinely empty database fails, and it fails
honestly:

```
node infra/install-business-os-overlay.js
  -> relation "BusinessProfile" does not exist
```

`BusinessProfile` has no installer; it arrives with the base schema. So the chain
is **additive on top of the base schema**, not a from-scratch provisioner. Anyone
reading "the release chain installs production DDL" should read it with that
qualifier. Making the chain self-bootstrapping would mean installers for the base
domain tables, which is a larger change than a money-contract PR and is not claimed
here.

## What this does not prove

- The chain is not proven against the **actual production database**; that needs an
  operator run.
- `infra/verify-authority-boundary.js` runs last in the chain and reports
  `TRIGGER_MISSING` / `ACTIVATION_FUNCTION_MISSING` for the activation boundary on a
  database where activation was never provisioned. It does not fail the chain
  (exit 0), so a green `npm run release` is **not** evidence that activation is
  provisioned.
