param([Parameter(Mandatory)][ValidateSet('normal','denied','timeout','wire','invalid','stderr','silence','slow','order','delay','stale','banner','warning','controller','button','held')][string]$Scenario,
      [Parameter(Mandatory)][int]$Judge)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
try {
    $root=(Resolve-Path "$PSScriptRoot/../..").Path
    $me=Get-Process -Id $PID
    $node="$env:PROBE_HOST_HOME\AppData\Local\Programs\nodejs\node.exe"
    $expectedParent=if ($Scenario -eq 'controller') { $me.Path } else { $node }
    if ($me.Parent.Id -ne $Judge -or $me.Parent.Path -ine $expectedParent -or
        (Get-FileHash $node).Hash -cne '5C976096E04E5C2C1F091938926234CC9FBEBFE9787DDD149351B3B0ECC707B5' -or
        (Get-FileHash $me.Path).Hash -cne 'F2833E07A5A7D59153FFC63DB83BD6B62F6C63FFD8B5B5099A2FEADF6B605336') { throw 'identity' }
    foreach ($path in "$root/local-data","$root/local-data/runs") {
        if ((Test-Path -LiteralPath $path) -and ((Get-Item -Force -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'redirect'
        }
    }
    $base=(New-Item -ItemType Directory -Path "$root/local-data/runs/$([guid]::NewGuid().ToString('N'))").FullName
    $envBlock=@{
      PROBE_PEER=$me.Path
      SystemRoot='C:\Windows'; WINDIR='C:\Windows'; SystemDrive='C:'; ComSpec='C:\Windows\System32\cmd.exe'
      Path='C:\Windows\System32;C:\Windows'; ProgramData='C:\ProgramData'; PROCESSOR_ARCHITECTURE='AMD64'
    }
    foreach ($key in 'TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA') {
        $envBlock[$key]=(New-Item -ItemType Directory "$base/$key").FullName
    }
    $block=($envBlock.Keys | Sort-Object | ForEach-Object { "$_=$($envBlock[$_])" }) -join [char]0
    Add-Type -AssemblyName System.Windows.Forms
    $refs=@((Get-ChildItem "$PSHOME/ref/*.dll").FullName) + @("$PSHOME/System.Windows.Forms.dll","$PSHOME/System.Windows.Forms.Primitives.dll","$PSHOME/System.Drawing.Common.dll","$PSHOME/System.Private.Windows.Core.dll")
    Add-Type -Path "$PSScriptRoot/Preflight.cs","$PSScriptRoot/JobFixture.cs" -ReferencedAssemblies $refs
    $values=[ProbePreflight]::Exercise($Scenario,$node,$root,($block+[char]0),$Judge,$me.Path).Split(',')
    $record=[ordered]@{scenario=$Scenario;outer=$true;outside=$true;resumed=($Scenario -ne 'denied')
       total=[int]$values[0]; interval=[int]$values[1]; elapsed=[int]$values[2]; consoles=[int]$values[3]; clean=$true}
    if ($Scenario -eq 'held') { $record.counts=[int[]]$values[4..7] }
    $record | ConvertTo-Json -Compress
} catch {
    $e=$_.Exception.GetBaseException()
    $reason=if ($e.Message -cmatch '^[a-zA-Z0-9-]+$') { $e.Message } else { $e.GetType().Name }
    $code=if ($e -is [ComponentModel.Win32Exception]) { $e.NativeErrorCode } else { 0 }
    "BLOCKED $reason $code"
    exit 1
}
