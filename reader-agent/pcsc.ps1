# Compiles Pcsc.cs (Windows' own C# compiler, nothing to install) and watches the card readers.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'Pcsc.cs'))
[Pcsc]::Run()
