# Run from a new PowerShell process. Each case owns its database and both ports.
# See shop-loopback.md for the disposable socket adapter setup.
param(
    [Parameter(Mandatory)][string]$Portal,
    [Parameter(Mandatory)][string]$App,
    [ValidateSet('floor','shop','serials','stay','mobility','menu','inspection','overnight','studio')][string[]]$Cases = @('floor','shop','serials','stay','inspection','mobility','overnight','menu','studio'),
    [ValidateRange(1,20)][int]$Rounds = 1,
    [switch]$FuelRequests,
    [switch]$Trace
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$portalPath = (Resolve-Path -LiteralPath $Portal).Path
$appPath = (Resolve-Path -LiteralPath $App).Path
$node = (Get-Command node).Source
$flutter = (Get-Command flutter).Source
$env:TZ = 'UTC'
$env:NO_COLOR = '1'
$plans = @{
    floor = @{ port = 53117; steps = 'portal.claim','app.switch','portal.return' }
    menu = @{ port = 53128; steps = 'portal.soldout','app.soldout','portal.restore','app.restore' }
    shop = @{ port = 53119; steps = 'portal.stock','app.sell','portal.count','app.correct','portal.deliver','app.restocked','portal.switch' }
    serials = @{ fixture = 'shop'; port = 53119; steps = 'portal.serial-receive','app.serial-lookup','portal.serial-dispatch','app.serial-transfer' }
    stay = @{ port = 53118; steps = 'portal.assign','app.finish','portal.fail','app.rework','portal.pass','app.closed','portal.switch' }
    inspection = @{ fixture = 'stay'; port = 53118; steps = 'portal.assign','app.finish','portal.fail','app.rework','app.inspect','app.closed' }
    overnight = @{ fixture = 'mobility'; port = 53120; steps = 'app.overnight' }
    mobility = @{ port = 53120; steps = 'portal.publish','app.published','portal.finish','app.finished' }
}
for ($round = 1; $round -le $Rounds; $round++) {
    foreach ($scenario in $Cases) {
        if ($scenario -eq 'studio') {
            # This client owns its server and waits for its shutdown over IPC.
            Write-Host "Round $round. Studio publication and mobile readback."
            $runner = Join-Path $PSScriptRoot 'studio-client.cjs'
            & $node $runner $portalPath $appPath
            if ($LASTEXITCODE -ne 0) { throw "Studio client handoff failed in round $round." }
            continue
        }
        $plan = $plans[$scenario]
        $case = if ($plan.fixture) { $plan.fixture } else { $scenario }
        $fuel = $FuelRequests -and $scenario -eq 'mobility'
        if ($case -eq 'mobility') {
            $env:FUEL_HANDOFF = if ($fuel) { '1' } else { '0' }
            $env:MOBILITY_OVERNIGHT = if ($scenario -eq 'overnight') { '1' } else { '0' }
        }
        if ($case -eq 'shop') {
            $env:SHOP_SERIALS = if ($scenario -eq 'serials') { '1' } else { '0' }
        }
        $key = $case.ToUpperInvariant()
        $env:VITE_API_URL = "http://127.0.0.1:$($plan.port)"
        [Environment]::SetEnvironmentVariable("${key}_LAB", '1', 'Process')
        $log = Join-Path ([IO.Path]::GetTempPath()) ("handoff-" + [guid]::NewGuid())
        $arguments = @("test-support/$case-loopback.cjs")
        if ($Trace) {
            $env:LOCAL_TRACE_LAB = '1'
            $arguments = @('-r','./tools/trace-summary/local-tracing.cjs') + $arguments
        }
        $server = Start-Process -FilePath $node -WorkingDirectory $root -WindowStyle Hidden -PassThru -ArgumentList $arguments -RedirectStandardOutput "$log.out" -RedirectStandardError "$log.err"
        try {
            $deadline = [DateTime]::UtcNow.AddMinutes(2)
            while (!(Select-String -LiteralPath "$log.out" -Pattern '^READY' -Quiet)) {
                if ($server.HasExited -or [DateTime]::UtcNow -gt $deadline) { throw "Could not start $case. Check $log.err" }
                Start-Sleep -Milliseconds 250
            }
            foreach ($item in $plan.steps) {
                if ($server.HasExited) { throw "Fixture exited during $case" }
                $client, $step = $item.Split('.')
                Write-Host "Round $round - $scenario - $client - $step"
                [Environment]::SetEnvironmentVariable("${key}_STEP", $step, 'Process')
                if ($client -eq 'portal') {
                    if ($case -eq 'floor') {
                        $env:FLOOR_RETURN = if ($step -eq 'return') { '1' } else { '0' }
                    }
                    $extension = if ($case -eq 'mobility') {'jsx'} else {'js'}
                    Push-Location $portalPath
                    try {
                        & $node node_modules/vitest/vitest.mjs run "src/test/$case-loopback.test.$extension" | Tee-Object -Variable result
                        if ($LASTEXITCODE -ne 0 -or !($result -match 'Tests\s+[1-9][0-9]* passed')) { throw "$case $item failed or skipped" }
                        if ($fuel -and $step -eq 'finish' -and !($result -match 'Fuel handoff verified')) {
                            throw "Missing portal Fuel cases. Use the matching portal checkout."
                        }
                    } finally { Pop-Location }
                } else {
                    Push-Location $appPath
                    try {
                        $tests = @("test/work/${case}_loopback_test.dart")
                        if ($case -eq 'menu') { $tests = @('test/assistant/menu_loopback_test.dart') }
                        if ($case -eq 'mobility' -and $step -eq 'published') {
                            $tests += 'test/work/passenger_loopback_test.dart'
                        }
                        foreach ($test in $tests) {
                            $extra = @()
                            if ($fuel) { $extra += '--dart-define=FUEL_HANDOFF=true' }
                            & $flutter test --no-pub --reporter expanded @extra "--dart-define=${key}_LAB=true" "--dart-define=${key}_STEP=$step" $test | Tee-Object -Variable result
                            if ($LASTEXITCODE -ne 0 -or !($result -match '\+[1-9][0-9]*(?:\s+~\d+)?:\s+All tests passed')) { throw "$test $item failed or skipped" }
                            if ($fuel -and $test -like '*/mobility_loopback_test.dart' -and !($result -match 'Fuel handoff verified')) {
                                throw "Missing mobile Fuel cases. Use the matching app checkout."
                            }
                        }
                    } finally { Pop-Location }
                }
            }
        } finally {
            if ($case -eq 'mobility') { Remove-Item Env:FUEL_HANDOFF -ErrorAction SilentlyContinue }
            if ($case -eq 'mobility') { Remove-Item Env:MOBILITY_OVERNIGHT -ErrorAction SilentlyContinue }
            if ($case -eq 'shop') { Remove-Item Env:SHOP_SERIALS -ErrorAction SilentlyContinue }
            if ($case -eq 'floor') { Remove-Item Env:FLOOR_RETURN -ErrorAction SilentlyContinue }
            if (!$server.HasExited) { $server.Kill(); $server.WaitForExit() }
            [Environment]::SetEnvironmentVariable("${key}_LAB", $null, 'Process')
            [Environment]::SetEnvironmentVariable("${key}_STEP", $null, 'Process')
        }
    }
}
