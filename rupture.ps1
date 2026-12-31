# Run from any target repository. All switches after the script are passed to Rupture.
$ErrorActionPreference = 'Stop'
$project = 'rupture-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
$compose = @('compose', '--project-name', $project, '--file', (Join-Path $PSScriptRoot 'compose.yaml'))
# Claude sign-in and use stay in the user's unmodified Claude Code installation.
function Invoke-RuptureClaude {
    param([string[]] $Arguments)
    $cli = Get-Command claude.exe -CommandType Application -ErrorAction SilentlyContinue
    if (-not $cli) { throw 'Install Claude Code for Windows to use this command.' }
    & $cli.Source @Arguments
}
if ($args[0] -eq 'claude') {
    $forward = @($args | Select-Object -Skip 1)
    Invoke-RuptureClaude -Arguments $forward
    exit $LASTEXITCODE
}
if ($args[0] -eq 'login' -and $args[1] -eq 'claude') {
    Write-Host 'Signing in to Claude Code. After login, run rupture claude in your repository.'
    Invoke-RuptureClaude -Arguments @('auth','login','--claudeai')
    exit $LASTEXITCODE
}
if ($args[0] -eq 'logout' -and $args[1] -eq 'claude') {
    Write-Host 'Claude sessions are shared with Claude Code. To sign out there, run claude auth logout.'
    exit 0
}

function Invoke-RuptureBuild {
    docker @compose build rupture
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build Rupture.' }
}

function Get-RuptureVersion {
    try { (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw | ConvertFrom-Json).version }
    catch { 'unknown' }
}

# Updates the Rupture installation itself, so it always runs in the script's own directory.
if ($args[0] -eq 'update') {
    if ($args.Count -ne 1) { throw 'Use rupture update with no extra arguments.' }
    git -C $PSScriptRoot rev-parse --is-inside-work-tree 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "The install directory $PSScriptRoot is not a git clone. Update manually." }
    $dirty = git -C $PSScriptRoot status --porcelain
    if ($LASTEXITCODE -ne 0) { throw "Cannot read the git status of $PSScriptRoot. Update manually." }
    if ($dirty) { throw "The install directory $PSScriptRoot has local changes. Update manually." }
    Write-Host "Current: Rupture $(Get-RuptureVersion) ($(git -C $PSScriptRoot rev-parse --short HEAD))"
    git -C $PSScriptRoot pull --ff-only
    if ($LASTEXITCODE -ne 0) { throw 'git pull --ff-only failed. Resolve manually in the install directory.' }
    Write-Host "Updated: Rupture $(Get-RuptureVersion) ($(git -C $PSScriptRoot rev-parse --short HEAD))"
    docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Start Docker Desktop with Linux containers first.' }
    Invoke-RuptureBuild
    exit 0
}

function Invoke-RuptureAccount {
    param([string] $Action, [bool] $NewAccount = $false)
    $run = @('run','--rm','--init','--cap-drop=ALL','--security-opt=no-new-privileges','--mount','type=volume,src=rupture-chatgpt-v1,dst=/home/bun/.rupture-auth')
    if ($Action -eq 'login') {
        Write-Host 'Continue with ChatGPT. Approve ChatGPT plan usage in the browser. This does not change Codex login.'
        $run += @('--publish','127.0.0.1:1455:1455','--env','RUPTURE_LOOPBACK_BIND=docker')
    }
    $run += @('--entrypoint','bun','rupture:local','/app/src/account.ts',$Action)
    if ($NewAccount) { $run += '--new' }
    docker @run | ForEach-Object {
        if ($Action -eq 'login' -and $_.StartsWith('https://auth.openai.com/api/accounts/authorize?', [StringComparison]::Ordinal)) {
            $url = $_
            Write-Host "If the browser did not open, follow this link:`n$url"
            try { Start-Process -FilePath $url } catch { Write-Warning 'Open the link above manually.' }
        } else { Write-Host $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw 'Account operation failed. Check Docker and port 1455.' }
}

if ($args.Count -eq 1 -and $args[0] -in @('--help','-h')) {
    Write-Host @'
rupture [--resume] [--model provider/id] [--print] [prompt]
rupture doctor
rupture update                     Pull the latest Rupture and rebuild the image
rupture login [chatgpt] [--new]    Continue with ChatGPT for Rupture
rupture login status               Check Rupture and Claude Code
rupture logout                     Sign out of ChatGPT in Rupture
rupture login claude               Sign in with the official Claude Code CLI
rupture claude [args]              Open Claude Code using its own account
'@
    exit 0
}
$previousRoot = $env:RUPTURE_PROJECT
$previousHome = $env:RUPTURE_DATA
$env:RUPTURE_PROJECT = (Get-Location).ProviderPath
if (-not $env:RUPTURE_DATA) { $env:RUPTURE_DATA = Join-Path $HOME '.rupture' }
$exitCode = 1
$started = $false
try {
    [void](New-Item -ItemType Directory -Path $env:RUPTURE_DATA -Force)
    docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Start Docker Desktop with Linux containers first.' }
    docker image inspect rupture:local --format '{{.Id}}' 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0 -or $env:RUPTURE_REBUILD -eq '1') {
        Invoke-RuptureBuild
    }
    docker volume create rupture-chatgpt-v1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot open the Rupture account store.' }
    if ($args[0] -in @('login','logout','auth')) {
        $action = $args[0]
        if (($action -in @('login','auth')) -and $args[1] -eq 'status') {
            Invoke-RuptureAccount 'status'
            if (Get-Command claude.exe -ErrorAction SilentlyContinue) {
                $result = & claude.exe auth status --json 2>$null
                try {
                    $state = ($result -join "`n") | ConvertFrom-Json
                    if ($state.loggedIn) { Write-Host "Claude Code · $($state.authMethod) (rupture claude)" }
                    else { Write-Host 'Claude Code · signed-out' }
                } catch { Write-Host 'Claude Code · status unavailable' }
            }
        } elseif ($action -in @('login','logout') -and ($args.Count -eq 1 -or $args[1] -in @('chatgpt','openai','codex','--new'))) {
            Invoke-RuptureAccount $action ($action -eq 'login' -and $args -contains '--new')
        } else {
            throw 'Use rupture login [chatgpt|claude|--new], rupture login status, or rupture logout.'
        }
        exit 0
    }
    $started = $true
    docker @compose up -d --wait account worker1 worker2 worker3
    if ($LASTEXITCODE -ne 0) { throw 'Failed to start isolated workers.' }
    $options = @('run','--rm','--no-deps','--env',"RUPTURE_INSTANCE=$project")
    if ([Console]::IsOutputRedirected -or [Console]::IsInputRedirected -or $args -contains '--print' -or $args -contains 'doctor') { $options += '-T' }
    $next = @($args)
    do {
        docker @compose @options rupture @next
        $exitCode = $LASTEXITCODE
        if ($exitCode -eq 42) {
            $marker = Join-Path $env:RUPTURE_DATA ".login-$project"
            $sessionId = Get-Content -LiteralPath $marker -Raw
            if ($sessionId -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') { throw 'Invalid login session.' }
            Remove-Item -LiteralPath $marker
            Invoke-RuptureAccount 'login'
            $next = @('--session',$sessionId,'--model','chatgpt/auto')
        } elseif ($exitCode -eq 43) {
            Write-Host 'Continue in Claude Code with rupture claude after login.'
            Invoke-RuptureClaude -Arguments @('auth','login','--claudeai')
            $exitCode = $LASTEXITCODE
            break
        }
    } while ($exitCode -eq 42)
} finally {
    if ($started) { docker @compose down --volumes --remove-orphans 2>&1 | Out-Null }
    $env:RUPTURE_PROJECT = $previousRoot
    $env:RUPTURE_DATA = $previousHome
}
exit $exitCode
