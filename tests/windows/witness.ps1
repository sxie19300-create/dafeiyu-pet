param([Parameter(Mandatory)][int]$Judge)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$members=[Collections.Generic.List[Diagnostics.Process]]::new()
$controller=$null
try {
    $me=Get-Process -Id $PID
    $node="$env:PROBE_HOST_HOME\AppData\Local\Programs\nodejs\node.exe"
    $runner=$me.Parent
    if ($runner.Id -ne $Judge -or $runner.Path -ine $node) { throw 'runner' }
    $info=[Diagnostics.ProcessStartInfo]::new($me.Path)
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $info.RedirectStandardInput=$true
    $info.RedirectStandardOutput=$true
    $info.WorkingDirectory=(Resolve-Path "$PSScriptRoot/../..").Path
    $info.Environment.Clear()
    foreach ($key in 'PROBE_HOST_HOME','SystemRoot','WINDIR','SystemDrive','ComSpec','ProgramData','PROCESSOR_ARCHITECTURE','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA') {
        $info.Environment[$key]=[Environment]::GetEnvironmentVariable($key)
    }
    $info.Environment['PATH']='C:\Windows\System32;C:\Windows'
    foreach ($arg in '-NoLogo','-NoProfile','-NonInteractive','-File',"$PSScriptRoot/job-control.ps1",'-Scenario','controller','-Judge',"$PID") {
        $info.ArgumentList.Add($arg)
    }
    $controller=[Diagnostics.Process]::Start($info)
    $line=$controller.StandardOutput.ReadLineAsync()
    if (!$line.Wait(8000) -or $line.Result -cnotmatch '^[1-9][0-9]{0,9}/[0-9]{16,20}(,[1-9][0-9]{0,9}/[0-9]{16,20}){1,3}$') { throw 'handshake' }
    $ids=[Collections.Generic.HashSet[int]]::new()
    foreach ($item in $line.Result.Split(',')) {
        $procId,$born=$item.Split('/')
        if (!$ids.Add([int]$procId)) { throw 'duplicate' }
        $proc=Get-Process -Id ([int]$procId)
        $members.Add($proc)
        $expected=if ($members.Count -le 2) { $node } else { 'C:\Windows\System32\conhost.exe' }
        if (!$proc.Handle -or $proc.StartTime.ToFileTimeUtc() -ne [long]$born -or $proc.HasExited -or $proc.Path -ine $expected) { throw 'identity' }
    }
    if ($members[0].Parent.Id -ne $controller.Id -or $members[1].Parent.Id -ne $members[0].Id) { throw 'parent' }
    $clock=[Diagnostics.Stopwatch]::StartNew()
    $controller.StandardInput.WriteLine('observed')
    $controller.StandardInput.Flush()
    if (!$controller.WaitForExit(5000) -or $controller.ExitCode -ne 79) { throw 'exit' }
    foreach ($proc in $members) {
        $remaining=[Math]::Max(0,5000-[int]$clock.ElapsedMilliseconds)
        if (!$proc.WaitForExit($remaining)) { throw 'survivor' }
    }
    if ($runner.HasExited -or $clock.ElapsedMilliseconds -gt 5000) { throw 'control' }
    [ordered]@{ scenario='controller'; knownExited=$members.Count; elapsed=$clock.ElapsedMilliseconds; controlAlive=$true } | ConvertTo-Json -Compress
} catch {
    'BLOCKED witness 0'
    exit 1
} finally {
    foreach ($proc in $members) { $proc.Dispose() }
    if ($controller) {
        $controller.StandardInput.Close()
        if (!$controller.HasExited) { [void]$controller.WaitForExit(11000) }
        $controller.Dispose()
    }
}
