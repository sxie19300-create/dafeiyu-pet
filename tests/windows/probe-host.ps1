param([Parameter(Mandatory)][ValidateSet('Check','Build','Unit','Integration')][string]$Mode,
      [switch]$ManualStop)
# Integration stops on incomplete evidence. No Electron launch path yet.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = (Resolve-Path "$PSScriptRoot/../..").Path
Set-Location -LiteralPath $root
function Assert-Plain([string]$path) {
    if ((Test-Path -LiteralPath $path) -and
        ((Get-Item -Force -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected link'
    }
}
Assert-Plain 'local-data'
Assert-Plain 'local-data/tools'
$stateDir = (New-Item -ItemType Directory -Force 'local-data/tools').FullName
Assert-Plain "$stateDir/stage.lock"
$lock = [IO.File]::Open("$stateDir/stage.lock", 'OpenOrCreate', 'ReadWrite', 'None')
try {
foreach ($stage in 'integration','unit','build','check') {
    Assert-Plain "$stateDir/$stage.txt"
    Set-Content "$stateDir/$stage.txt" 'pending'
    if ($Mode -eq $stage) { break }
}
Assert-Plain 'dist'
$dir = "$HOME\AppData\Local\Programs\nodejs"
$pnpm = "$dir\node_modules\pnpm\pnpm.exe"
$pwsh = "$HOME\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe"
function Assert-Hash([string]$path, [string]$hash) {
    if ((Get-FileHash -LiteralPath $path).Hash -cne $hash) { throw "Tool drift: $([IO.Path]::GetFileName($path))" }
}
if ($PSVersionTable.PSVersion.ToString() -ne '7.7.0' -or [Environment]::ProcessPath -ine $pwsh -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') { throw 'Unexpected host' }
Assert-Hash $pwsh 'F2833E07A5A7D59153FFC63DB83BD6B62F6C63FFD8B5B5099A2FEADF6B605336'
Assert-Hash "$dir\node.exe" '5C976096E04E5C2C1F091938926234CC9FBEBFE9787DDD149351B3B0ECC707B5'
Assert-Hash $pnpm '19ACB40343170A98E3C610C1C2C379D0A6F0721EA6C4DD6D1737429FAD63A12E'
Assert-Hash 'C:\Windows\System32\cmd.exe' '15CD209C995B7D3009C91CA40892D5B8F1FB162F3E5F10716642EA278E8E0D7B'
Assert-Hash 'pnpm-lock.yaml' '614F79E10E873B25E7EA54F24A6A39C82E3E9BDA90A1E494E3E79CA2F35CC93E'
foreach ($file in '.npmrc','pnpm-workspace.yaml','.pnpmfile.cjs','pnpmfile.cjs') {
    if (Test-Path -LiteralPath $file) { throw 'Unexpected local configuration' }
}
foreach ($folder in '.', 'node_modules/.bin', 'C:\Windows\System32', 'C:\Windows') {
    foreach ($ext in 'com','exe','cmd','bat') {
        if (Test-Path -LiteralPath "$folder/node.$ext") { throw 'Unexpected Node shadow' }
    }
}
function Get-ProbeDigest([string[]]$paths) {
    foreach ($path in $paths) { Assert-Plain $path }
    $files = Get-ChildItem -LiteralPath $paths -Recurse -Force | Sort-Object FullName
    $rows = foreach ($file in $files) {
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected source link' }
        if ($file.PSIsContainer) { continue }
        $file.FullName.Substring($root.Length) + '=' + (Get-FileHash -LiteralPath $file.FullName).Hash
    }
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes(($rows -join "`n"))))
}
$inputs = @('electron','src','tests','package.json','pnpm-lock.yaml','tsconfig.probe.json',
    'tsconfig.renderer.json','vite.probe.config.ts')
$source = Get-ProbeDigest $inputs
if ($Mode -ne 'Check' -and (Get-Content "$stateDir/check.txt" -Raw).Trim() -cne $source) { throw 'Check required' }
if ($Mode -eq 'Build' -and (Test-Path -LiteralPath 'dist/probe')) {
    $old = (Resolve-Path -LiteralPath 'dist/probe').Path
    if ($old -ine (Join-Path $root 'dist/probe')) { throw 'Unexpected output path' }
    $null = Get-ProbeDigest @($old)
    $backup = Join-Path $stateDir ('previous-' + [guid]::NewGuid().ToString('N'))
    Move-Item -LiteralPath $old -Destination $backup
}
if ($Mode -eq 'Build') {
    New-Item -ItemType Directory -Path 'dist/probe/renderer/assets' | Out-Null
}
if ($Mode -in 'Unit','Integration') {
    $build = Get-ProbeDigest @('dist/probe')
    if ((Get-Content "$stateDir/build.txt" -Raw).Trim() -cne "$source/$build") { throw 'Build required' }
}
if ($Mode -eq 'Integration') {
    if ((Get-Content "$stateDir/unit.txt" -Raw).Trim() -cne "$source/$build") { throw 'Unit required' }
    & "$PSScriptRoot/runtime.ps1"
    Add-Type -Path "$PSScriptRoot/Preflight.cs"
    [ProbePreflight]::Job()
    [ProbePreflight]::Displays()
}
$psi = [Diagnostics.ProcessStartInfo]::new($pnpm)
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.WorkingDirectory = $root
$psi.Environment.Clear()
if ($Mode -eq 'Integration' -and $ManualStop) { $psi.Environment['PROBE_MANUAL_STOP']='1' }
$psi.Environment["PROBE_HOST_HOME"] = $HOME
$psi.Environment["PROBE_HOST_ID"] = [string]$PID
$psi.Environment['SystemRoot'] = 'C:\Windows'
$psi.Environment['WINDIR'] = 'C:\Windows'
$psi.Environment['SystemDrive'] = 'C:'
$psi.Environment['ComSpec'] = 'C:\Windows\System32\cmd.exe'
$psi.Environment['ProgramData'] = 'C:\ProgramData'
$psi.Environment['PROCESSOR_ARCHITECTURE'] = 'AMD64'
$psi.Environment['Path'] = "C:\Windows\System32;C:\Windows;$dir"
$psi.Environment['PATHEXT'] = '.COM;.EXE;.BAT;.CMD'
foreach ($key in 'USERPROFILE','TEMP','TMP','LOCALAPPDATA','APPDATA') {
    Assert-Plain "$stateDir/$key"
    foreach ($config in '.npmrc','pnpm/config.yaml','pnpm/config/rc','pnpm/config/config.yaml','.config/pnpm/config.yaml') {
        if (Test-Path -LiteralPath "$stateDir/$key/$config") { throw 'Unexpected profile configuration' }
    }
    $psi.Environment[$key] = (New-Item -Force -ItemType Directory "$stateDir/$key").FullName
}
$psi.ArgumentList.Add('run')
$psi.ArgumentList.Add(@{ Check='probe:check'; Build='probe:build'; Unit='probe:test'; Integration='probe:integration' }[$Mode])
$p = [Diagnostics.Process]::Start($psi)
try {
    if (!$p.WaitForExit(120000)) { $p.Kill($true); throw 'Tool timed out' }
    if ($p.ExitCode -ne 0) { throw "Stage failed: $Mode" }
} finally { $p.Dispose() }
if ((Get-ProbeDigest $inputs) -cne $source) { throw 'Inputs changed' }
if ($Mode -eq 'Check') {
    Set-Content "$stateDir/check.txt" $source
} elseif ($Mode -eq 'Build') {
    foreach ($file in 'electron/preload/index.cjs','electron/main/ipc.js','renderer/index.html') {
        if (!(Test-Path -LiteralPath "dist/probe/$file" -PathType Leaf)) { throw 'Missing output' }
    }
    $build = Get-ProbeDigest @('dist/probe')
    Set-Content "$stateDir/build.txt" "$source/$build"
} elseif ($Mode -eq 'Unit') {
    if ((Get-ProbeDigest @('dist/probe')) -cne $build) { throw 'Outputs changed' }
    Set-Content "$stateDir/unit.txt" "$source/$build"
} else {
    throw 'No release: live desktop acceptance is incomplete'
}
"$Mode passed. Input SHA-256 $source"
} finally { $lock.Dispose() }
