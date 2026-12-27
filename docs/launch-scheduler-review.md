# Launch scheduler review

The inventory covers literal registrations in server.js and src/workers/index.js. It counts code paths, including conditional registrations, rather than deployed processes. Phase one records payments. The runtime setting cannot enable held-money operations until a later release raises HIGHEST.

## Defer until this release supports holds

Every tick was already blocked by the release ceiling.

- `payout-batch`
- `smart-route`
- `azm-auction`

## Preserve recovery and due obligations

Verify outstanding balances, deadlines and recovery duties before considering retirement. A hidden entry point is insufficient.

- `trade-milestones`
- `trade-escrow-release`
- `storefront-stake-daily`
- `storefront-stake-unstake`
- `withdrawal-recon`
- `deposit-recon`
- `escrow-expiry`
- `vault`
- `susu`
- `onchain-sweep`
- `custody-recovery`
- `proof-of-reserves`
- `transit-settlements`
- `susu-cycle-v2`
- `susu-reminder`
- `por-expiry`
- `susu-initiation`

## Preserve privacy and cleanup

These limit retention or clean stored content.

- `account-events-old`
- `stories-expire`
- `disappearing-msg`
- `stored-files`
- `forgotten-files`
- `account-deletion`
- `sms-code-cleanup`
- `item-interest-tidy`

## Preserve merchant and customer workflows

Bookings, availability, support and retry delivery must continue. The two webhook handlers use different entry points.

- `no-show-sweep`
- `transit-reminders`
- `vehicle-papers`
- `invoice-repeats`
- `sold-out-for-today`
- `transit-booking-expiry`
- `order-expiry`
- `stay-expiry`
- `reservation-reminder`
- `hotel-room-repair`
- `support-desk`
- `webhook-retry`
- `webhook-delivery-retry`

## Keep pending a usage check

Check consumers, feature settings and pending promises first. Test businesses support owner testing. Keep expiry and reconciliation even when new participation ends.

- `leaderboard`
- `analytics`
- `cfo`
- `savings`
- `testing-businesses`
- `expired-ads`
- `item-figures`
- `item-pairs`
- `store-rewards-expiry`
- `store-rewards-draw`
- `store-rewards-reconcile`

## Operational checks

At continuous uptime the omitted schedules represent up to 1,440 smart route, 720 batch and 288 auction intervals per day per independent scheduler. BullMQ uses a queue and worker per registered name. Local timing requires explicit single-instance configuration. Neither count predicts memory saved. No cleanup of Redis keys is performed. Check persisted schedules and waiting work after all old instances drain, before enabling a later phase. Never flush shared queues.

Review other timers separately. The oracle and gateway start rate refreshes outside the registry (default intervals of ten and five minutes). Identify all rate consumers before removing either. Operation sampling, activity flushing, the treasury retry and scheduler recovery probes have separate lifecycle requirements.

For comparable traffic windows before and after rollout, compare instance RSS, heap after collection, CPU, database query volume, Redis connections, failed jobs and request latency. Record handler duration, runs and rows changed per job over a full weekly cycle. Check monthly obligations separately. Investigate persistent growth after quiet periods. Do not infer a memory leak from one sample. Confirm missed booking deadlines, delayed deletions and stuck retries stay at zero. Roll back the code if recovery or scheduled delivery regresses.
