param(
  [Parameter(Mandatory)][ValidateSet('install','upgrade','rollback','uninstall')][string]$Action,
  [Parameter(Mandatory)][string]$InstallDir,
  [switch]$PurgeData,
  [switch]$SkipShortcuts,
  [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
  [string]$StartMenuDir = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not [IO.Path]::IsPathRooted($InstallDir)) { throw 'Absolute installation path required' }
$root = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if ($root -notmatch '^[A-Za-z]:\\.+' -or $root.Contains('[') -or $root.Contains(']')) { throw 'Invalid installation path' }
$current = Join-Path $root 'current'
$previous = Join-Path $root 'previous'
$marker = Join-Path $root '.dafeiyu-install'
$identity = 'dafeiyu-pet/windows-x64/1'
$shortcutTitle = -join ([char[]]@(0x5927,0x80A5,0x9C7C,0x684C,0x5BA0))
$appDisplayName = -join ([char[]]@(0x5927,0x80A5,0x9C7C,0x684C,0x9762,0x751F,0x547D,0x4F53))
if ([string]::IsNullOrWhiteSpace($StartMenuDir)) {
  $programs = [Environment]::GetFolderPath('Programs')
  if ($programs) { $StartMenuDir = Join-Path $programs $appDisplayName }
}
function Set-AppShortcut([string]$LinkPath, [string]$TargetExe, [string]$WorkDir, [string]$IconFile) {
  $parent = [IO.Path]::GetDirectoryName($LinkPath)
  if ($parent -and !(Test-Path -LiteralPath $parent)) { $null = [IO.Directory]::CreateDirectory($parent) }
  if (Test-Path -LiteralPath $LinkPath) { Assert-PlainPath $LinkPath }
  $shell = New-Object -ComObject WScript.Shell
  try {
    $sc = $shell.CreateShortcut($LinkPath)
    $sc.TargetPath = $TargetExe
    $sc.WorkingDirectory = $WorkDir
    $sc.Description = $appDisplayName
    $sc.IconLocation = if (Test-Path -LiteralPath $IconFile) { "$IconFile,0" } else { "$TargetExe,0" }
    $sc.Save()
  } finally { $null = [Runtime.InteropServices.Marshal]::ReleaseComObject($shell) }
}
function Sync-AppShortcuts([string]$CurrentDir) {
  if ($SkipShortcuts) { return }
  $exe = Join-Path $CurrentDir 'dafeiyu-pet.exe'
  $icon = Join-Path $CurrentDir 'resources\app\dist\app\assets\app.ico'
  if ($DesktopDir -and (Test-Path -LiteralPath $DesktopDir)) {
    Set-AppShortcut (Join-Path $DesktopDir "$shortcutTitle.lnk") $exe $CurrentDir $icon
  }
  if ($StartMenuDir) {
    Set-AppShortcut (Join-Path $StartMenuDir "$shortcutTitle.lnk") $exe $CurrentDir $icon
  }
}
function Remove-AppShortcutIfOwned([string]$LinkPath, [string]$ExpectedExe) {
  if (!(Test-Path -LiteralPath $LinkPath)) { return }
  Assert-PlainPath $LinkPath
  $shell = New-Object -ComObject WScript.Shell
  try {
    $sc = $shell.CreateShortcut($LinkPath)
    if ($sc.TargetPath -ieq $ExpectedExe) { Remove-Item -LiteralPath $LinkPath -Force }
  } finally { $null = [Runtime.InteropServices.Marshal]::ReleaseComObject($shell) }
}
function Remove-AppShortcuts([string]$CurrentDir) {
  if ($SkipShortcuts) { return }
  $exe = Join-Path $CurrentDir 'dafeiyu-pet.exe'
  if ($DesktopDir) { Remove-AppShortcutIfOwned (Join-Path $DesktopDir "$shortcutTitle.lnk") $exe }
  if ($StartMenuDir) {
    Remove-AppShortcutIfOwned (Join-Path $StartMenuDir "$shortcutTitle.lnk") $exe
    if ((Test-Path -LiteralPath $StartMenuDir) -and !(Get-ChildItem -LiteralPath $StartMenuDir -Force)) {
      [IO.Directory]::Delete($StartMenuDir)
    }
  }
}

function Assert-PlainPath([string]$Path) {
  if ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Links are not allowed' }
}
function Get-BundleFiles([string]$Path) {
  Assert-PlainPath $Path
  foreach ($item in Get-ChildItem -LiteralPath $Path -Force) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link in bundle' }
    if ($item.PSIsContainer) { Get-BundleFiles $item.FullName } else { $item.FullName }
  }
}
function Get-PayloadDigest([string]$Path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($Path)
  try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','') }
  finally { $stream.Dispose(); $sha.Dispose() }
}
function Test-BundleVersion([string]$Path) {
  $files = @(Get-BundleFiles $Path)
  $manifest = Get-Content -LiteralPath (Join-Path $Path 'release-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($manifest.name -cne 'dafeiyu-pet' -or $manifest.schemaVersion -ne 2 -or
      $manifest.arch -ne 'x64' -or $manifest.platform -ne 'win32' -or $manifest.sandboxEnforced -ne $true -or
      $manifest.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid bundle' }
  $checks = @{}
  foreach ($property in $manifest.checksums.PSObject.Properties) { $checks.Add($property.Name, $property.Value) }
  foreach ($key in 'dafeiyu-pet.exe','resources/app/package.json','resources/app/dist/app/electron/main/app-main.js','resources/app/dist/native/desktop-observer.exe') {
    if (!$checks.ContainsKey($key)) { throw "Missing required file: $key" }
  }
  foreach ($file in $files) {
    $rel = $file.Substring($Path.Length + 1).Replace('\','/')
    if ($rel -eq 'release-manifest.json') { continue }
    if (!$checks.ContainsKey($rel) -or (Get-PayloadDigest $file) -ne $checks[$rel]) {
      throw "Unknown file or checksum mismatch: $rel"
    }
    $checks.Remove($rel)
  }
  if ($checks.Count) { throw 'Missing bundle files' }
  $pkg = Get-Content -LiteralPath (Join-Path $Path 'resources/app/package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($pkg.name -ne $manifest.name -or $pkg.version -ne $manifest.version) { throw 'Version mismatch' }
  return [version]$manifest.version
}
function Move-Slot([string]$From, [string]$To) {
  [IO.Directory]::Move($From,$To)
}
function Remove-Slot([string]$Path) {
  if ([IO.Path]::GetDirectoryName($Path) -ine $root) { throw 'Invalid slot' }
  $null = Test-BundleVersion $Path
  foreach ($file in Get-BundleFiles $Path) { Remove-Item -LiteralPath $file -Force }
  foreach ($dir in Get-ChildItem -LiteralPath $Path -Directory -Recurse -Force | Sort-Object FullName -Descending) {
    if (!$dir.GetFileSystemInfos().Length) { [IO.Directory]::Delete($dir.FullName) }
  }
  [IO.Directory]::Delete($Path)
}
foreach ($base in @($current,$previous)) {
  if ($PSScriptRoot -ieq $base -or $PSScriptRoot.StartsWith($base + '\',[StringComparison]::OrdinalIgnoreCase)) {
    throw 'Run maintenance from a separate extracted release'
  }
}
if ($root.StartsWith($PSScriptRoot + '\',[StringComparison]::OrdinalIgnoreCase) -or $root -eq $PSScriptRoot) {
  throw 'Cannot install into source'
}
if (Test-Path -LiteralPath $root) { Assert-PlainPath $root }
if (Test-Path -LiteralPath $marker) {
  Assert-PlainPath $marker
  if ((Get-Content -LiteralPath $marker -Raw).Trim() -cne $identity) { throw 'Wrong installation marker' }
} elseif ($Action -ne 'install' -or (Test-Path -LiteralPath $current) -or (Test-Path -LiteralPath $previous)) {
  throw 'No verified installation here'
}
$oldVersion = if (Test-Path -LiteralPath $current) { Test-BundleVersion $current }
$prevVersion = if (Test-Path -LiteralPath $previous) { Test-BundleVersion $previous }
if ($Action -eq 'uninstall') {
  if ($prevVersion) { Remove-Slot $previous }
  if ($oldVersion) { Remove-Slot $current }
  Remove-AppShortcuts $current
  Remove-Item -LiteralPath $marker
  if (!(Get-ChildItem -LiteralPath $root -Force)) { [IO.Directory]::Delete($root) }
  if ($PurgeData) {
    $data = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'dafeiyu-pet'
    if (Test-Path -LiteralPath $data) {
      $null = Get-BundleFiles $data
      if (!(Test-Path -LiteralPath (Join-Path $data 'userData') -PathType Container)) { throw 'Unrecognized profile' }
      Remove-Item -LiteralPath $data -Force -Recurse
    }
  }
  Write-Output 'UNINSTALLED'
  exit 0
}
$stage = Join-Path $root ('.stage-' + [guid]::NewGuid().ToString('N'))
$park = Join-Path $root ('.saved-' + [guid]::NewGuid().ToString('N'))
if ($Action -eq 'rollback') {
  if (!$prevVersion -or !$oldVersion) { throw 'Two valid versions required' }
  Move-Slot $current $park
  try {
    Move-Slot $previous $current
    Move-Slot $park $previous
  } catch {
    if (Test-Path -LiteralPath $current) { Move-Slot $current $previous }
    Move-Slot $park $current
    throw
  }
  Sync-AppShortcuts $current
  Write-Output "ROLLED_BACK version=$prevVersion"
  exit 0
}
$version = Test-BundleVersion $PSScriptRoot
if ($Action -eq 'upgrade' -and (!$oldVersion -or $version -le $oldVersion)) { throw 'Expected newer version' }
if ($oldVersion -and $version -lt $oldVersion) { throw 'Use rollback to downgrade' }
$null = [IO.Directory]::CreateDirectory($root)
if (!(Test-Path -LiteralPath $marker)) { Set-Content -LiteralPath $marker -Value $identity -Encoding ascii }
Copy-Item -LiteralPath $PSScriptRoot -Destination $stage -Recurse -Force
if ((Test-BundleVersion $stage) -ne $version) { throw 'Invalid staged copy' }
if ($prevVersion) { Move-Slot $previous $park }
$moved = $false
try {
  if ($oldVersion) { Move-Slot $current $previous; $moved = $true }
  Move-Slot $stage $current
} catch {
  if ($moved) { Move-Slot $previous $current }
  if ($prevVersion) { Move-Slot $park $previous }
  throw
}
if ($prevVersion) { Remove-Slot $park }
Sync-AppShortcuts $current
Write-Output "INSTALLED version=$version dir=$current"
