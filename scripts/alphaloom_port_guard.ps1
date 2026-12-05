param(
  [int]$Port = 8000,
  [string]$HostName = "127.0.0.1"
)

$ErrorActionPreference = "Stop"
$baseUrl = "http://${HostName}:$Port"

try {
  $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -TimeoutSec 2
  if ([string]$health.status -eq "ok") {
    Write-Output "ALPHALOOM_RUNNING $baseUrl"
    exit 0
  }
  Write-Output "ALPHALOOM_NOT_READY $Port status=$($health.status)"
  exit 2
} catch {
  # The localized exception text can use a console encoding that callers cannot
  # decode consistently. The exit code and stable ASCII status are sufficient.
}

try {
  $tcp = [System.Net.Sockets.TcpClient]::new()
  $task = $tcp.ConnectAsync($HostName, $Port)
  $listener = $task.Wait(500) -and $tcp.Connected
  $tcp.Close()
} catch {
  $listener = $false
}

if (-not $listener) {
  Write-Output "PORT_FREE $Port"
  exit 1
}

Write-Output "PORT_OCCUPIED_BY_OTHER $Port"
exit 2
