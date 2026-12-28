# Run from PowerShell 7 with the .NET 10 SDK and Inno Setup 6 on PATH.
[CmdletBinding(DefaultParameterSetName = 'BuildAndPack')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Stage')][ValidateNotNullOrEmpty()][string]$StageOnly,
    [Parameter(Mandatory, ParameterSetName = 'Pack')][ValidateNotNullOrEmpty()][string]$PackOnly
)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$dist = Join-Path $root "dist"
$phase = $PSCmdlet.ParameterSetName
$work = switch ($phase) {
    'Stage' { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($StageOnly) }
    'Pack' { (Resolve-Path -LiteralPath $PackOnly).Path }
    'BuildAndPack' { Join-Path $dist ([Guid]::NewGuid().ToString("N")) }
}
$files = Join-Path $work "app"
$core = Join-Path $files "core"
$icons = Join-Path $root "..\src\web\pwa"
$icon = Join-Path $work "logo.ico"
$version = (Get-Content (Join-Path $root "VERSION") -Raw).Trim()
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Expected a numeric client version" }

function New-ClientStage {
    if ((Test-Path -LiteralPath $files) -and (Get-ChildItem -LiteralPath $files -Force)) {
        throw "The staging app directory must be empty"
    }
    New-Item -ItemType Directory -Force $core | Out-Null
    & "$PSScriptRoot\build-core.ps1" $core
    if (!(Test-Path "$core\ka-client.exe") -or !(Test-Path "$core\codex.exe")) { throw "Missing client core" }

    # ICO can wrap the original website PNGs without re-encoding the logo.
    $writer = [System.IO.BinaryWriter]::new([System.IO.File]::Create($icon))
    try {
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]2)
        $offset = 6 + 2 * 16
        $images = [ordered]@{ "favicon.png" = 64; "icon-192.png" = 192 }
        foreach ($item in $images.GetEnumerator()) {
            $length = (Get-Item (Join-Path $icons $item.Key)).Length
            $writer.Write([byte[]]@($item.Value, $item.Value, 0, 0))
            $writer.Write([uint16]1)
            $writer.Write([uint16]32)
            $writer.Write([uint32]$length)
            $writer.Write([uint32]$offset)
            $offset += $length
        }
        foreach ($file in $images.Keys) { $writer.Write([IO.File]::ReadAllBytes((Join-Path $icons $file))) }
    } finally {
        $writer.Dispose()
    }

    dotnet publish "$root\platform\windows\Tray.csproj" -c Release -o $files "-p:ApplicationIcon=$icon" "-p:Version=$version"
    if ($LASTEXITCODE) { throw "WinForms build failed" }
    Remove-Item "$files\*.pdb" -ErrorAction SilentlyContinue
}

try {
    if ($phase -ne 'Pack') { New-ClientStage }
    foreach ($file in @($icon, "$files\AI KaRiLaA.exe", "$core\ka-client.exe", "$core\ka-io.exe", "$core\codex.exe")) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing staging file $file" }
    }
    if ($phase -ne 'Stage') {
        # Signers can replace the staged binaries between calls. Pack them verbatim.
        New-Item -ItemType Directory -Force $dist | Out-Null
        ISCC.exe "/DVersion=$version" "/DIcon=$icon" "/DFiles=$files" "/DDestination=$dist" "$root\platform\windows\setup.iss"
        if ($LASTEXITCODE) { throw "Installer build failed" }
    }
} finally {
    if ($phase -eq 'BuildAndPack' -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
