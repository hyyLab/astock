# 注册自动化推送的 Windows 计划任务（当前用户，每日触发）。
#   PowerShell 执行：  powershell -ExecutionPolicy Bypass -File scripts\register-auto-push-tasks.ps1
#   卸载：              powershell -ExecutionPolicy Bypass -File scripts\register-auto-push-tasks.ps1 -Unregister
#
# 选 Windows 计划任务而非 node-cron：无常驻进程、零新增依赖、错过触发可 StartWhenAvailable 补跑，
# 脚本内还有交易日历 + 时点窗口二次闸门，补跑落在窗外只会写日志、不会误推。
# 若需要「用户未登录也运行」，请自行给 Register-ScheduledTask 加 -User/-Password（本脚本不处理凭据）。

param(
  [switch]$Unregister,
  [string]$Bun = "bun"
)

$ErrorActionPreference = "Stop"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$logs = Join-Path $repo "logs"
New-Item -ItemType Directory -Force -Path $logs | Out-Null

$tasks = @(
  @{
    Name = "astock-push-morning"
    At   = "09:26"
    Args = "run auto:push -- --job morning"
    Desc = "astock 9:26 晨报：候选开盘价判定 + 追涨标记 + 大盘情绪 → Telegram"
  },
  @{
    Name = "astock-push-close"
    At   = "15:10"
    Args = "run auto:push -- --job close"
    Desc = "astock 15:10 收盘预案：持仓 C3 四分支明日预案 + 大盘情绪 → Telegram"
  },
  @{
    Name = "astock-candidates-snapshot"
    At   = "15:20"
    Args = "run picks:tomorrow"
    Desc = "astock 辅助任务（非推送）：生成次日 9:26 晨报要用的候选快照 data/tomorrow-picks/<asOf>.json"
  }
)

if ($Unregister) {
  foreach ($t in $tasks) {
    try {
      Unregister-ScheduledTask -TaskName $t.Name -Confirm:$false
      Write-Host "已删除任务 $($t.Name)"
    } catch {
      Write-Host "跳过 $($t.Name)：$($_.Exception.Message)"
    }
  }
  return
}

foreach ($t in $tasks) {
  $action = New-ScheduledTaskAction -Execute $Bun -Argument $t.Args -WorkingDirectory $repo
  $trigger = New-ScheduledTaskTrigger -Daily -At $t.At
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
  Register-ScheduledTask -TaskName $t.Name -Action $action -Trigger $trigger `
    -Settings $settings -Description $t.Desc -Force | Out-Null
  Write-Host "已注册 $($t.Name)：每日 $($t.At) → $Bun $($t.Args)（工作目录 $repo）"
}

Write-Host ""
Write-Host "提示："
Write-Host "  1) 计划任务环境变量需包含 TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID（不写入 .env 文件）；"
Write-Host "     也可在任务动作里用 PowerShell 包装设置后调用。"
Write-Host "  2) 首次验收：bun run auto:push -- --job morning --dry-run --force"
Write-Host "  3) 日志：logs/auto-push-<date>.jsonl；任务历史：任务计划程序 / Get-ScheduledTaskInfo。"
Write-Host "  4) 节假日：维护 data/holidays.json = { ""holidays"": [""YYYY-MM-DD""] }，以上交所公告为准。"
