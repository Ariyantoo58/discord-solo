$ErrorActionPreference = 'Stop'

# The native terminal owns the entire Claude sign-in, including any pasted code.
$cli = Start-Process -FilePath $env:SOLO_CLAUDE_EXECUTABLE -ArgumentList @('auth', 'login', '--claudeai') -WorkingDirectory $env:CLAUDE_CONFIG_DIR -WindowStyle Normal -PassThru
[Console]::Out.WriteLine('started')
$buffer = New-Object 'byte[]' 1
$stop = [Console]::OpenStandardInput().ReadAsync($buffer, 0, 1)
try {
    while (-not $cli.WaitForExit(200)) {
        if ($stop.IsCompleted) {
            $cli.Kill()
            $cli.WaitForExit()
            exit 130
        }
    }
    exit $cli.ExitCode
} finally {
    $cli.Dispose()
}
