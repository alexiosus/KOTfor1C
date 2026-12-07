<#
.SYNOPSIS
Records Windows and VS Code CPU/memory usage while VS Code starts or reloads.
.EXAMPLE
.\tools\Measure-KotStartup.ps1 -Seconds 60
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 600)]
    [int]$Seconds = 60,
    [string]$OutputPath = (Join-Path $PWD "artifacts/kot-startup-load-$(Get-Date -Format 'yyyyMMdd-HHmmss').csv")
)

$ErrorActionPreference = 'Stop'
$outputFile = $OutputPath
if (-not [System.IO.Path]::IsPathRooted($outputFile)) { $outputFile = Join-Path $PWD.Path $outputFile }
$outputFile = [System.IO.Path]::GetFullPath($outputFile)
if (Test-Path -LiteralPath $outputFile) { throw "Output file already exists: $outputFile" }
$null = New-Item -ItemType Directory -Path ([System.IO.Path]::GetDirectoryName($outputFile)) -Force
Write-Host 'Preparing Windows counters...'
$logicalProcessors = (Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
$previousCpu = @{}

function Read-Processes {
    foreach ($currentProcess in @(Get-CimInstance Win32_PerfRawData_PerfProc_Process)) {
        if ($currentProcess.IDProcess -eq 0) { continue }
        [pscustomobject]@{
            Id = $currentProcess.IDProcess
            ParentId = [uint32]$currentProcess.CreatingProcessID
            Name = $currentProcess.Name -replace '#\d+$', ''
            CpuMs = [double]$currentProcess.PercentProcessorTime / 10000
            WorkingSet = [long]$currentProcess.WorkingSet
            CounterTimeMs = [double]$currentProcess.Timestamp_Sys100NS / 10000
        }
    }
}

$null = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
$null = Get-CimInstance Win32_OperatingSystem
$baseline = @(Read-Processes)
if ($baseline.Count -eq 0) { throw 'Windows returned no process counters.' }
foreach ($currentProcess in $baseline) { $previousCpu[$currentProcess.Id] = $currentProcess.CpuMs }
$previousCounterMs = $baseline[0].CounterTimeMs
$clock = [System.Diagnostics.Stopwatch]::StartNew()
$previousSampleMs = 0.0
Write-Host 'Ready. Start or reload VS Code now. CPU percentages use the whole machine (0-100%).'
Write-Host 'Seconds  System CPU  Code CPU  Code+children CPU  Code RAM MB  Available RAM MB'

while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
    Start-Sleep -Milliseconds 1000
    $systemCpu = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
    $memory = Get-CimInstance Win32_OperatingSystem
    $processes = @(Read-Processes)
    if ($processes.Count -eq 0) { throw 'Windows returned no process counters.' }
    $codeProcesses = @($processes | Where-Object { $_.Name -in @('Code', 'Code - Insiders') })
    $codeFamily = [System.Collections.Generic.HashSet[uint32]]::new()
    foreach ($codeProcess in $codeProcesses) { $null = $codeFamily.Add($codeProcess.Id) }
    do {
        $addedChild = $false
        foreach ($currentProcess in $processes) {
            if ($codeFamily.Contains($currentProcess.ParentId) -and $codeFamily.Add($currentProcess.Id)) { $addedChild = $true }
        }
    } while ($addedChild)
    $sampleMs = $clock.Elapsed.TotalMilliseconds
    $counterMs = $processes[0].CounterTimeMs
    $elapsedMs = $counterMs - $previousCounterMs
    if ($elapsedMs -le 0) { $elapsedMs = [Math]::Max(1, $sampleMs - $previousSampleMs) }
    $cpuDeltaMs = 0.0
    $familyCpuDeltaMs = 0.0
    $workingSet = 0L
    $currentCpu = @{}
    $processLoads = foreach ($currentProcess in $processes) {
        $deltaMs = 0.0
        if ($previousCpu.ContainsKey($currentProcess.Id)) {
            $deltaMs = [Math]::Max(0, $currentProcess.CpuMs - $previousCpu[$currentProcess.Id])
        }
        $currentCpu[$currentProcess.Id] = $currentProcess.CpuMs
        if ($codeFamily.Contains($currentProcess.Id)) { $familyCpuDeltaMs += $deltaMs }
        if ($currentProcess.Name -in @('Code', 'Code - Insiders')) {
            $cpuDeltaMs += $deltaMs
            $workingSet += $currentProcess.WorkingSet
        }
        if ($deltaMs -gt 0) {
            [pscustomobject]@{
                Name = $currentProcess.Name
                Id = $currentProcess.Id
                ParentId = $currentProcess.ParentId
                CpuPercent = [Math]::Round($deltaMs / $elapsedMs / $logicalProcessors * 100, 2)
            }
        }
    }
    $topProcesses = @($processLoads | Sort-Object CpuPercent -Descending | Select-Object -First 5)
    $row = [pscustomobject]@{
        Timestamp = (Get-Date).ToString('o')
        ElapsedSeconds = [Math]::Round($sampleMs / 1000, 1)
        SampleDurationSeconds = [Math]::Round($elapsedMs / 1000, 2)
        SystemCpuPercent = [double]$systemCpu.PercentProcessorTime
        VSCodeCpuPercent = [Math]::Round($cpuDeltaMs / $elapsedMs / $logicalProcessors * 100, 1)
        VSCodeFamilyCpuPercent = [Math]::Round($familyCpuDeltaMs / $elapsedMs / $logicalProcessors * 100, 1)
        VSCodeWorkingSetMB = [Math]::Round($workingSet / 1MB, 1)
        AvailableMemoryMB = [Math]::Round([double]$memory.FreePhysicalMemory / 1024, 1)
        VSCodeProcessCount = $codeProcesses.Count
        VSCodeFamilyProcessCount = $codeFamily.Count
        LogicalProcessors = $logicalProcessors
        TopCpuProcesses = ConvertTo-Json -InputObject $topProcesses -Compress
    }
    $csvRow = [ordered]@{}
    foreach ($property in $row.PSObject.Properties) {
        $csvRow[$property.Name] = if ($property.Value -is [System.IFormattable]) {
            $property.Value.ToString($null, [System.Globalization.CultureInfo]::InvariantCulture)
        } else {
            $property.Value
        }
    }
    [pscustomobject]$csvRow | Export-Csv -LiteralPath $outputFile -NoTypeInformation -Encoding UTF8 -Append
    Write-Host ('{0,7:N1}  {1,9:N1}%  {2,7:N1}%  {3,16:N1}%  {4,11:N1}  {5,16:N1}' -f
        $row.ElapsedSeconds, $row.SystemCpuPercent, $row.VSCodeCpuPercent, $row.VSCodeFamilyCpuPercent,
        $row.VSCodeWorkingSetMB, $row.AvailableMemoryMB)
    $previousCpu = $currentCpu
    $previousSampleMs = $sampleMs
    $previousCounterMs = $counterMs
}

Write-Output $outputFile
