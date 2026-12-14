param([int]$NodePid, [int]$ParentPid)
$ErrorActionPreference='Stop'
$node=Get-Process -Id $NodePid
$p=Get-Process -Id $ParentPid
$dir="$env:PROBE_HOST_HOME\AppData\Local\Programs\nodejs"
if ($node.Path -ine "$dir\node.exe" -or $node.StartTime -lt $p.StartTime -or
    $node.Parent.Id -ne $ParentPid -or $node.Parent.StartTime -ne $p.StartTime) { throw 'Node identity' }
$worker=$p.Path -ieq "$dir\node.exe"
if ($worker) { $p=$p.Parent }
$viaCmd=$p.Path -ieq 'C:\Windows\system32\cmd.exe'
if ($viaCmd) { $p=$p.Parent }
if (!$p -or $p.Path -ine "$dir\node_modules\pnpm\pnpm.exe") { throw 'Unknown pnpm chain' }
if ($p.Parent.Id -ne [int]$env:PROBE_HOST_ID -or $p.Parent.Path -ine [Environment]::ProcessPath) {
    throw 'Host mismatch'
}
"U0: pwsh -> pnpm -> cmd=$viaCmd -> Node x64, worker=$worker"
