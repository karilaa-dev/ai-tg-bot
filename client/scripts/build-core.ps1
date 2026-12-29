param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$vendor = Join-Path $root '..\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc'
if (!(Test-Path "$vendor\bin\codex.exe")) { throw 'Run bun install --frozen-lockfile in the project root first.' }
New-Item -ItemType Directory -Force $Destination | Out-Null
$out = (Resolve-Path $Destination).Path
Push-Location $root
try {
    blood load .
    if ($LASTEXITCODE) { throw "Blood dependency loading failed" }
    blood test
    if ($LASTEXITCODE) { throw 'Blood tests failed' }
    blood build --release -o "$out\ka-client.exe"
    if ($LASTEXITCODE) { throw 'Blood build failed' }
    Set-Location io
    go build -mod=readonly -trimpath -o "$out\ka-io.exe" .
    if ($LASTEXITCODE) { throw 'I/O helper build failed' }
    Copy-Item "$vendor\bin\*" $out -Recurse -Force
    foreach ($item in "codex-resources", "codex-path", "codex-package.json") {
        if (Test-Path "$vendor\$item") { Copy-Item "$vendor\$item" $out -Recurse -Force }
    }
    $env:KARILAA_TEST_CLIENT = "$out\ka-client.exe"
    go test -count=1 ./...
    if ($LASTEXITCODE) { throw 'Packaged client test failed' }
} finally {
    Remove-Item Env:\KARILAA_TEST_CLIENT -ErrorAction SilentlyContinue
    Pop-Location
}
