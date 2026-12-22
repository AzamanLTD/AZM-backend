# Local operations stack

Prometheus reads API metrics, evaluates alert rules and sends alerts to Alertmanager. Alertmanager posts them to the local Go receiver. Grafana shows the same recorded values that the alerts use. All processes run natively on one Windows machine and listen on loopback only.

This stack is for a development machine. It is not a deployed monitoring service, and it sends no metrics or alerts outside the machine.

| Process | Address | Configuration |
| --- | --- | --- |
| API metrics | http://127.0.0.1:53122/metrics | Provided by the Node process |
| Alert receiver | http://127.0.0.1:53125/alerts | Provided by the Go service |
| Prometheus | http://127.0.0.1:53130 | prometheus/prometheus.yml |
| Alertmanager | http://127.0.0.1:53131 | alertmanager/alertmanager.yml |
| Grafana | http://127.0.0.1:53132 | grafana/grafana.ini |

## Enable collection locally

Set `OPERATIONS_ENABLED=1` in the environment of a local backend before it starts. By default the exporter and the client reporting route are absent and the operations read returns 404 to authorised admins. The local Jaeger diagnostic sample has a separate switch. Neither requires a browser to remain open.

The backend counts completed or interrupted API requests except preflight, health panel polling and telemetry reports. Labels come from fixed route groups. A shared endpoint such as station locations appears under Locations, even when the caller runs a Fuel business. Groups describe HTTP traffic only. They cannot measure socket delivery, completed purchases or distinct people. Raw paths, prompts, message contents and account identifiers are excluded from the counters.

Admins with reports.view can read GET /api/admin/system-health/operations. Each process keeps thirty ten-second buckets, including the current partial bucket, and up to sixty one-minute totals. The snapshot is process-local and restarts empty. A load-balanced fleet needs shared aggregation before these local readings can be presented as fleet totals. P95 is a bucket upper bound and is unknown above ten seconds. Alerts use the observed one-second boundary. Prometheus estimates rates from scrapes and interpolates percentiles, so readings may differ near thresholds. CPU usage measures a percentage of one logical core and can exceed 100. CPU and event loop measurements begin after ten seconds.

Flutter builds with CLIENT_TELEMETRY enabled may submit six aggregate counters per batch to POST /api/telemetry/client. Active authentication and a limit of six reports per minute per account apply. The panel receives only sums, with null when there are no reports. Delivery is best effort. The counts are untrusted observations from participating clients and cannot establish a business outcome or authorise an action.

The Go receiver keeps only the latest state per alert and area in memory. Run `go test ./...` then `go run .` from tools/alert-receiver. GET http://127.0.0.1:53125/summary lists active keys since startup. Resolutions and repeated deliveries are deduplicated by the incident start time. No external notification is sent. A missed resolution can leave the local list stale. Consult Prometheus for the current rule state.

## Exercise a complete local alert cycle

With the four loopback ports free and prometheus and alertmanager on PATH, run these commands from the backend root. The test uses its own temporary storage, synthetic Express routes and faster evaluation and delivery intervals. It stops its own processes on completion. It does not require a database or an admin session.

~~~powershell
$bin = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
go -C tools/alert-receiver build -o "$($bin.FullName)/receiver.exe" .
$env:PATH = "$($bin.FullName);$env:PATH"
node tools/operations-stack/smoke.cjs
~~~

## Check the files

The first check needs only Node and the installed backend dependencies. It starts nothing. Run it from the backend root.

~~~powershell
node --test tools/operations-stack/config.test.cjs
~~~

The remaining checks need the programs described in the next section. Run them before the first start and after every change to the rules or configuration. `promtool test rules` is the only check here that evaluates the alert expressions.

~~~powershell
Set-Location tools/operations-stack
promtool check config prometheus/prometheus.yml
promtool test rules prometheus/tests/azaman.rules.test.yml
amtool check-config alertmanager/alertmanager.yml
~~~

To check the live metrics format, run this in Command Prompt while the API is running. PowerShell can alter piped text.

~~~bat
curl.exe -s http://127.0.0.1:53122/metrics | promtool check metrics
~~~

## Start

The operator installs the Windows builds of Prometheus 3.x (includes promtool), Alertmanager 0.28 or later (includes amtool) and Grafana 11.5 or later. Download them from the official projects, compare the published SHA-256 checksums and put the Prometheus and Alertmanager programs on PATH. If the Grafana installer registers a Windows service, stop and disable that service so that it does not run with its default settings.

Use new terminals without backend secrets in their environment. Start the API and the Go receiver first. Then run each block in its own PowerShell terminal from tools/operations-stack.

### Prometheus

~~~powershell
$data = "$env:LOCALAPPDATA\AzamanOperations\prometheus"
New-Item -ItemType Directory -Force $data | Out-Null
prometheus --config.file=prometheus/prometheus.yml "--storage.tsdb.path=$data" --storage.tsdb.retention.time=15d --storage.tsdb.retention.size=2GB --web.listen-address=127.0.0.1:53130 --web.external-url=http://127.0.0.1:53130 '--web.cors.origin=http://127\.0\.0\.1:53130'
~~~

### Alertmanager

~~~powershell
$data = "$env:LOCALAPPDATA\AzamanOperations\alertmanager"
New-Item -ItemType Directory -Force $data | Out-Null
alertmanager --config.file=alertmanager/alertmanager.yml "--storage.path=$data" --data.retention=120h --web.listen-address=127.0.0.1:53131 --web.external-url=http://127.0.0.1:53131 '--cluster.listen-address='
~~~

The empty cluster address turns off the peer port, which otherwise listens on every network interface.

### Grafana

Set `$grafanaHome` to the folder that contains Grafana's `conf` and `public` folders.

~~~powershell
$grafanaHome = 'C:\Program Files\GrafanaLabs\grafana'
$data = "$env:LOCALAPPDATA\AzamanOperations\grafana"
New-Item -ItemType Directory -Force $data | Out-Null
$env:GF_PATHS_DATA = $data
$env:GF_PATHS_LOGS = "$data\log"
$env:GF_PATHS_PLUGINS = "$data\plugins"
$env:GF_PATHS_PROVISIONING = (Resolve-Path grafana/provisioning).Path
$env:AZM_OPERATIONS_DASHBOARDS = (Resolve-Path grafana/dashboards).Path
$config = (Resolve-Path grafana/grafana.ini).Path
$secret = Read-Host 'Grafana admin password, at least 12 characters' -AsSecureString
if ($secret.Length -ge 12) {
    $env:GF_SECURITY_ADMIN_PASSWORD = (New-Object System.Net.NetworkCredential('', $secret)).Password
    & "$grafanaHome\bin\grafana.exe" server --homepath $grafanaHome --config $config
} else { Write-Warning 'Password too short. Grafana was not started.' }
~~~

Sign in as admin and open Azaman, then Azaman operations. The password variable applies only when Grafana first creates its database. Later changes are made in Grafana.

### Confirm the listeners

Every row from the first command must show 127.0.0.1. The second command must return nothing.

~~~powershell
Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 53122,53125,53130,53131,53132 | Select-Object LocalAddress,LocalPort
Get-NetTCPConnection -State Listen -LocalPort 9094 -ErrorAction SilentlyContinue
~~~

Stop each process with Ctrl+C. Restart Prometheus or Alertmanager after editing its configuration, because the commands leave Prometheus remote reload off.

## Alerts

Values are calculated separately for each area over 5 minutes and evaluated every 15 seconds.

| Alert | Condition | Severity |
| --- | --- | --- |
| AzamanApiDown | The metrics endpoint cannot be read for 1 minute | critical |
| AzamanHighErrorRate | At least 20 requests and at least 5% return 5xx | critical |
| AzamanHighLatency | At least 20 requests and p95 is at least 1 second | warning |

The error and latency alerts have no extra waiting period after the condition is met. Responses in the 4xx class and requests aborted by the client count as requests but not as server errors. Alertmanager waits 10 seconds to group a new alert, checks for group changes every minute and repeats an unresolved alert about every 4 hours. AzamanApiDown suppresses the other two alerts.

### API down

1. Open http://127.0.0.1:53130/targets and read the scrape error.
2. A refused connection means that the API process or its metrics listener is stopped. A timeout can mean a blocked event loop. An unsupported content type or a limit error means that the process is running but the metrics response is wrong.
3. Check the API terminal for the cause before restarting it.

### High error rate

1. Find the affected area on the dashboard and check whether other areas rose at the same time. Several areas together suggest a shared dependency.
2. Compare the start time with process uptime and recent code changes.
3. Read the API logs and the local traces for that area. See ../trace-summary/README.md.

### High latency

1. Compare the affected area with the event-loop, CPU and memory panels. A busy event loop can slow every area.
2. If the process measures are normal, use the traces to look for slow database or provider calls.

### Test delivery

With Alertmanager and the receiver running, this sends one synthetic latency alert for the area named other. The receiver accepts only the three known alert names, so the test appears as a real alert until it resolves. It expires after 2 minutes. The receiver should then get a resolved message within about another minute.

~~~powershell
$now = [DateTime]::UtcNow
$alert = @{ labels = @{ alertname = 'AzamanHighLatency'; area = 'other'; severity = 'warning'; service = 'azaman-api' }; annotations = @{ summary = 'Local delivery test' }; startsAt = $now.ToString('o'); endsAt = $now.AddMinutes(2).ToString('o') }
Invoke-RestMethod -Method Post -ContentType 'application/json' -Uri http://127.0.0.1:53131/api/v2/alerts -Body (ConvertTo-Json -InputObject @($alert) -Depth 4)
~~~

## Metrics contract

- The endpoint must send `Content-Type: text/plain; version=0.0.4`. Prometheus 3 rejects a missing or unknown type.
- The API must export every area and status class from zero at startup, including the histograms. Prometheus cannot count the first events of a series that appears with a value already above zero.
- Allowed labels are `area`, `status_class` and `le`. Area comes from a fixed list in code. Never use a path, identifier, name, phone number or error message as a label value.
- Prometheus drops other labels and metrics before storage. It cannot detect an unsafe value inside `area`, so the API must enforce that list. Adding a metric means updating the keep list in prometheus.yml and config.test.cjs.
- Counts are extrapolated from 15-second samples. A true count next to a threshold can fall on either side.
- The p95 is interpolated within histogram buckets. It cannot exceed 10 seconds, the largest finite bucket.

## Retention

| Data | Kept for | Folder under %LOCALAPPDATA%\AzamanOperations |
| --- | --- | --- |
| Metrics and alert history | 15 days or 2 GB, whichever comes first | prometheus |
| Silences and notification state | 5 days | alertmanager |
| Grafana accounts and preferences | Until deleted | grafana |

Prometheus removes data in blocks, so usage can briefly pass these limits. Allow some spare disk space. To erase everything, stop the processes and delete the AzamanOperations folder. There is no backup.

## Security

- Keep every listener on 127.0.0.1. Do not add a firewall rule, tunnel or proxy for these ports.
- Prometheus and Alertmanager have no login. Any program or user on this machine can read metrics, send alerts or create silences. Do not use this setup on a shared machine.
- Alertmanager's API allows cross-origin browser requests. A web page open on this machine may be able to reach it, subject to the browser's local network protections. Stop Alertmanager when it is not needed.
- The Prometheus command restricts cross-origin reads. Do not add `--web.enable-lifecycle` or `--web.enable-admin-api`.
- Grafana requires a login. Update checks, usage reports, automatic plugin downloads, public dashboards, snapshots and email are off.
- Alert messages contain the area, alert name, measured value and local addresses. They contain no customer data as long as the metrics contract holds.

## Operator choices

- Program versions and installation. Nothing in this folder downloads software.
- Retention. Change the time and size flags in the Prometheus command.
- Thresholds. Change the rule, its promtool cases, the dashboard line and config.test.cjs together.
- Extra waiting time. Adding `for: 2m` to the error or latency alert reduces brief alerts but delays detection.
- Automatic start. These commands run only while their terminals are open. Running them as Windows services needs a separate decision about accounts and log rotation.
- A real notification channel. Email, chat or paging sends data outside the machine and needs approval first.

This stack cannot report its own failure. If Prometheus, Alertmanager, the receiver or the machine stops, no alert is sent. Production monitoring needs a check that runs elsewhere, along with authentication, encrypted transport and a reviewed retention period.

## Check the mobile and admin clients together

Run the following in a fresh PowerShell session with Node and Flutter on PATH. Use matching worktrees of all three repositories with their dependencies already available.

~~~powershell
.\test-support\operations-loopback.ps1 -Admin ..\admin-service-health -App ..\app-review-2 -Rounds 2
~~~

Each round opens a temporary server at 127.0.0.1 port 53135. The Flutter test advances the one-minute timer, sends a batch using the real API client and checks HTTP 204. The admin test reads it using its own API client and checks all six values. The lab substitutes disposable identities and skips global middleware. It measures neither real frame timing nor sign-in. The runner closes the server after each round.
