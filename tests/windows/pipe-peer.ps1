param([Parameter(Mandatory)][ValidateSet('wire','invalid','stderr','silence','slow','order','delay','stale','banner','warning')][string]$Scenario)
$ErrorActionPreference='Stop'
$WarningPreference='Stop'
$ProgressPreference='SilentlyContinue'
$InformationPreference='SilentlyContinue'
try {
    if ($PSVersionTable.PSVersion.ToString() -ne '7.7.0' -or ![Environment]::Is64BitProcess) { throw 'version' }
    Add-Type -Path "$PSScriptRoot/PipeVectors.cs"
    [PipeVectors]::Run($Scenario)
} catch {
    [Console]::Error.WriteLine('fixture-failure')
    exit 1
}
