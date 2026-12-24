# Copies the wallpaper from this repo into Wallpaper Engine's project folder.
#
# The repo owns the code and the keys below. Everything else in project.json is WE's
# (workshopid, version, visibility, tags, ratings, preview, the schemecolor property...)
# and WE rewrites it on every Workshop update, so WE's copy is the base and only the
# repo's keys are laid over it. A deploy never orphans the Workshop item.
#
#   .\deploy.ps1            # then hit "Update" in WE's editor to push it to the Workshop
#   .\deploy.ps1 -WhatIf    # show what would be copied

[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$Target = "${env:ProgramFiles(x86)}\Steam\steamapps\common\wallpaper_engine\projects\myprojects\spicy_wallpaper"
)
$ErrorActionPreference = "Stop"
$repo = $PSScriptRoot

$repoKeys = "title", "description", "type", "file", "supportsaudioprocessing", "general"

if (-not (Test-Path $Target)) { throw "No WE project at $Target (pass -Target)" }

$ours = Get-Content "$repo\project.json" -Raw | ConvertFrom-Json -AsHashtable
$merged = Get-Content "$Target\project.json" -Raw | ConvertFrom-Json -AsHashtable
$weProps = $merged.general.properties
foreach ($k in $repoKeys) { $merged[$k] = $ours[$k] }
# WE adds its own properties (schemecolor) to general.properties; keep them.
foreach ($p in $weProps.Keys) {
    if ($p -eq "schemecolor" -and -not $merged.general.properties.Contains($p)) { $merged.general.properties[$p] = $weProps[$p] }
}
$json = ($merged | ConvertTo-Json -Depth 20) -replace "`r`n", "`n"
if ($json -ne ((Get-Content "$Target\project.json" -Raw | ConvertFrom-Json -AsHashtable | ConvertTo-Json -Depth 20) -replace "`r`n", "`n") -and
    $PSCmdlet.ShouldProcess("project.json", "write merged")) {
    [IO.File]::WriteAllText("$Target\project.json", "$json`n")
    Write-Host "updated project.json"
}

# Everything else the wallpaper needs: tracked + new files, minus repo-only stuff.
$skip = '^(\.|linux/|deploy\.ps1$|project\.json$)'
$files = git -C $repo ls-files --cached --others --exclude-standard |
    Where-Object { $_ -notmatch $skip -and (Test-Path "$repo\$_") } | Sort-Object -Unique
foreach ($f in $files) {
    $dst = Join-Path $Target $f
    if ((Test-Path $dst) -and (Get-FileHash "$repo\$f").Hash -eq (Get-FileHash $dst).Hash) { continue }
    if ($PSCmdlet.ShouldProcess($f, "copy")) {
        New-Item -ItemType Directory -Force (Split-Path $dst) | Out-Null
        Copy-Item "$repo\$f" $dst
        Write-Host "copied $f"
    }
}

# Files in WE's folder the repo doesn't have. Not deleted, since that's WE's folder too.
$keep = @($files) + "project.json", "preview.gif"
Get-ChildItem $Target -Recurse -File | ForEach-Object {
    $rel = [IO.Path]::GetRelativePath($Target, $_.FullName) -replace '\\', '/'
    if ($rel -notin $keep) { Write-Warning "only in WE folder: $rel" }
}
