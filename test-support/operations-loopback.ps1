# Run from a fresh PowerShell process with Flutter and Node on PATH.
param(
    [Parameter(Mandatory)][string]$Admin,
    [Parameter(Mandatory)][string]$App,
    [ValidateRange(1,10)][int]$Rounds = 1
)
$ErrorActionPreference = 'Stop'
$adminRoot = (Resolve-Path -LiteralPath $Admin).Path
$appRoot = (Resolve-Path -LiteralPath $App).Path
$node = (Get-Command node).Source
$flutter = (Get-Command flutter).Source
$env:OPERATIONS_LAB = '1'
$env:VITE_API_URL = 'http://127.0.0.1:53135'
$env:NO_COLOR = '1'
for ($n = 1; $n -le $Rounds; $n++) {
    $server = Start-Process -FilePath $node -ArgumentList 'operations-loopback.cjs' -WorkingDirectory $PSScriptRoot -PassThru -WindowStyle Hidden
    try {
        $ready = $false
        for ($i = 0; $i -lt 60; $i++) {
            if ($server.HasExited) { throw 'Operations server failed to start. Check port 53135.' }
            $listener = Get-NetTCPConnection -State Listen -LocalPort 53135 -LocalAddress 127.0.0.1 -ErrorAction SilentlyContinue
            if ($listener.OwningProcess -eq $server.Id) { $ready = $true; break }
            Start-Sleep -Milliseconds 200
        }
        if (!$ready) { throw 'Operations server did not open its local port.' }
        Push-Location $appRoot
        try {
            & $flutter test --no-pub --dart-define=OPERATIONS_LAB=true test/services/operations_loopback_test.dart
            if ($LASTEXITCODE -ne 0) { throw 'App report failed.' }
        } finally { Pop-Location }
        if ($server.HasExited) { throw 'Operations server expired.' }
        Push-Location $adminRoot
        try {
            & $node node_modules/vitest/vitest.mjs run src/lib/readers/operations-loopback.test.js --maxWorkers=1
            if ($LASTEXITCODE -ne 0) { throw 'Admin read failed.' }
        } finally { Pop-Location }
        Write-Output "Operations round $n passed."
    } finally {
        if (!$server.HasExited) { $server.Kill(); $server.WaitForExit() }
        $server.Dispose()
    }
}
