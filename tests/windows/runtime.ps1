# Phase 0 only. Run from the repository root. Never executes Electron.
param([switch]$Extract)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$base = Join-Path $root 'local-data'
$runtime = Join-Path $base 'runtime'
$name = 'electron-v44.2.0-win32-x64.zip'
$manifest = Join-Path $base 'verified-source/v44.2.0/SHASUMS256.txt'
$index = Join-Path $base 'verified-source/v44.2.0/runtime.json'
function Assert-PlainPath([string]$path) {
    $item = Get-Item -Force -LiteralPath $path
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link' }
}
foreach ($dir in '','staging','verified-source','verified-source/v44.2.0') {
    Assert-PlainPath (Join-Path $base $dir)
}
Assert-PlainPath $manifest
Assert-PlainPath (Join-Path $base "staging/$name")
if (!$Extract) { Assert-PlainPath $index }
$source = [IO.File]::ReadAllBytes($manifest)
if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($source)) -cne
    'E1D6CD036F52EAA19E2454AE66E3E9630EFDEE4240647DE8F8647824718370CA') { throw 'Release list drift' }
$lines = @([Text.Encoding]::ASCII.GetString($source) -split '\r?\n' |
    Where-Object { $_ -cmatch ('(?:^|\s)\*?' + [regex]::Escape($name) + '$') })
if ($lines.Count -ne 1 -or $lines[0] -cnotmatch ('^([a-fA-F0-9]{64})[ \t]+\*?' + [regex]::Escape($name) + '$')) {
    throw 'Invalid release entry'
}
$expected = $Matches[1]
$file = [IO.File]::Open((Join-Path $base "staging/$name"), 'Open', 'Read', 'Read')
try {
    if ((Get-FileHash -InputStream $file).Hash -ine $expected) { throw 'ZIP mismatch' }
    $file.Position = 0
    $zip = [IO.Compression.ZipArchive]::new($file, 'Read', $true)
    if ($Extract) {
        if (Test-Path -LiteralPath $index) { throw 'Index already exists' }
        New-Item -ItemType Directory -Path $runtime | Out-Null
    }
    Assert-PlainPath $runtime
    $paths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $records = foreach ($entry in $zip.Entries) {
        $rel = $entry.FullName
        if ($rel -cnotmatch '^[a-zA-Z0-9_.-]+(/[a-zA-Z0-9_.-]+)*$' -or
            $rel -match '(^|/)\.{1,2}(/|$)|\.(?:/|$)' -or !$paths.Add($rel) -or
            (($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000 -or
            ($entry.ExternalAttributes -band 0x400)) { throw 'Invalid ZIP entry' }
        $dest = Join-Path $runtime $rel
        $parent = Split-Path $dest
        if ($Extract -and !(Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory $parent | Out-Null }
        while ($parent -ne $runtime) {
            Assert-PlainPath $parent
            [void]$directories.Add($parent)
            $parent = Split-Path $parent
        }
        if ($Extract) { [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $false) }
        Assert-PlainPath $dest
        $inputStream = $entry.Open()
        try { $hash = (Get-FileHash -InputStream $inputStream).Hash } finally { $inputStream.Dispose() }
        if ((Get-FileHash -LiteralPath $dest).Hash -cne $hash) { throw 'Runtime mismatch' }
        [ordered]@{ path=$rel; bytes=$entry.Length; sha256=$hash }
    }
    $all = @(Get-ChildItem -LiteralPath $runtime -Force -Recurse)
    if ($all.Count -ne $paths.Count + $directories.Count) { throw 'Unexpected files' }
    foreach ($required in 'electron.exe','resources/default_app.asar','ffmpeg.dll','resources.pak','version') {
        if (!$paths.Contains($required)) { throw 'Incomplete runtime' }
    }
    if ([IO.File]::ReadAllText("$runtime/version").Trim() -cne '44.2.0') { throw 'Wrong runtime' }
    $json = ConvertTo-Json -InputObject $records -Compress
    if ($Extract) { Set-Content -LiteralPath $index -Value $json -NoNewline }
    if ([IO.File]::ReadAllText($index) -cne $json) { throw 'Index drift' }
    "Verified $($records.Count) files against $expected"
    (Get-FileHash $index).Hash
} finally {
    if (Get-Variable zip -ErrorAction SilentlyContinue) { $zip.Dispose() }
    $file.Dispose()
}
