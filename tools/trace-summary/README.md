# Local service health

This read-only service summarizes sampled Node HTTP server spans from Jaeger. It runs outside the request path. It does not authorize transactions, measure end-user rendering or count all requests.

## Reproduce on a development machine

Use Go 1.22 or later and Jaeger 2.23.0. From the backend root, run each long-running command in a separate local terminal.

~~~sh
jaeger --config=tools/trace-summary/jaeger-local.yaml
~~~

In tools/trace-summary run the following commands.

~~~sh
go test ./...
go vet ./...
go run .
~~~

From the backend root, follow the Shop, Stay or mobility loopback guide. Add LOCAL_TRACE_LAB=1 to the fixture environment and preload the local tracing module when starting that fixture. For example, in PowerShell after preparing the Shop lab environment, run

~~~powershell
$env:LOCAL_TRACE_LAB = '1'
node -r ./tools/trace-summary/local-tracing.cjs test-support/shop-loopback.cjs
~~~

Exercise the clients in the order in the guide. Read http://127.0.0.1:53121/summary locally. Set LOCAL_TRACE_SUMMARY=1 only in a development backend process to enable the reports.view admin read endpoint at /api/admin/system-health/traces. The local test fixtures do not mount the admin router. Neither admin health nor normal requests depend on the collector. Stop all three processes with Ctrl+C and close the test terminals after the run.

## Interpretation and limits

Jaeger uses volatile memory and binds to loopback on ports 4318, 16685 and 16686. Use synthetic identities only. Raw traces can still contain route identifiers and machine metadata. Never expose the ports or forward them to another machine. The test preload discards inherited tracing destinations, uses 100 percent sampling and sends only to the local OTLP receiver.

The Go service requests up to 100 recent traces over 15 minutes, limits the response to 8 MiB and returns only known categories. Shared location, catalogue and POS endpoints have their own labels. The summary uses nearest-rank p95 in milliseconds, counts 4xx separately from 5xx and ignores client spans, missing statuses and unrecognized routes. A deliberate permission denial counts as a 4xx. Missing categories have no observed samples. Counts can fall as traces leave the window. A failed read returns 503.

This is a diagnostic sample. Production SLOs, recommendation metrics and feature usage require independent counters, latency histograms, retention rules and a reviewed deployment. Compare equal workloads before moving any transactional path into Go.
