# Moving scheduled workers to BullMQ 6

This change replaces repeat options on Queue.add with one upsertJobScheduler registration per queue. The scheduler ID and job name are both the queue name followed by "-repeat". Manual jobs still use Queue.add. Intervals start at the next aligned boundary. Cron jobs use their existing patterns.

## Rollout checks for the owner

Before enabling distributed workers, check whether the target Redis namespace has BullMQ 5 legacy repeatable jobs. BullMQ 6 does not continue them. Do not run version 5 and version 6 schedulers together against that namespace.

If there are old jobs, inventory each queue, cadence, pending occurrence and last completed run. Stop registrations and workers, let active work finish and use version 5 tooling to retire only the matching legacy schedules. Reconcile outstanding one-off work separately. Do not flush Redis. If the namespace is empty this migration is unnecessary.

First rehearse against disposable Redis with inert handlers. Start two instances, verify one scheduler per queue, restart one and interrupt the connection. Check for duplicate executions or a local fallback during recovery. Verify manual jobs independently. Compare the first due time and the next two executions with the intended schedule. Confirm sensitive reconciliation and expiry jobs have no missed or duplicate effects before enabling real workers.

A rollback also needs a coordinated stop. Retire version 6 scheduler registrations with compatible tooling before restoring the previous workers. Reconcile any missed intervals before reopening the queue.

See [BullMQ repeatable job migration](https://docs.bullmq.io/guide/jobs/repeatable) and [Job Schedulers](https://docs.bullmq.io/guide/job-schedulers).
