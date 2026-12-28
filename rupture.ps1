# Run from any target repository. All switches after the script are passed to Rupture.
$ErrorActionPreference = 'Stop'
$project = 'rupture-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
$compose = @('compose', '--project-name', $project, '--file', (Join-Path $PSScriptRoot 'compose.yaml'))
$previousRoot = $env:RUPTURE_PROJECT
$previousHome = $env:RUPTURE_DATA
$env:RUPTURE_PROJECT = (Get-Location).ProviderPath
if (-not $env:RUPTURE_DATA) { $env:RUPTURE_DATA = Join-Path $HOME '.rupture' }
$exitCode = 1
try {
    [void](New-Item -ItemType Directory -Path $env:RUPTURE_DATA -Force)
    docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Start Docker Desktop with Linux containers first.' }
    docker image inspect rupture:local --format '{{.Id}}' 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0 -or $env:RUPTURE_REBUILD -eq '1') {
        docker @compose build rupture
        if ($LASTEXITCODE -ne 0) { throw 'Failed to build Rupture.' }
    }
    docker @compose up -d --wait worker1 worker2 worker3
    if ($LASTEXITCODE -ne 0) { throw 'Failed to start isolated workers.' }
    $options = @('run','--rm','--no-deps')
    if ([Console]::IsOutputRedirected -or [Console]::IsInputRedirected -or $args -contains '--print' -or $args -contains 'doctor') { $options += '-T' }
    docker @compose @options rupture @args
    $exitCode = $LASTEXITCODE
} finally {
    docker @compose down --volumes --remove-orphans 2>&1 | Out-Null
    $env:RUPTURE_PROJECT = $previousRoot
    $env:RUPTURE_DATA = $previousHome
}
exit $exitCode
