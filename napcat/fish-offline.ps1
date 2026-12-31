# 鱼下线：关闭 watchdog、NapCat、适配器与它的 app-server 子进程（彻底下班），不动主号 QQ；控制台留着（见文末）
# 目录约定：本脚本在 <包根>/napcat/ 下（与 unpacked 同级）
# 参数：-NoPause 结尾不等回车（控制台 spawn 用）；-Actor cli|console 写进操作流水 ops.jsonl
param([switch]$NoPause, [string]$Actor = 'cli')
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$PKG = Split-Path -Parent $PSScriptRoot
# 适配器端口从 config 读（2026-11-29 审计低危⑨）：写死 3200 时改了配置端口，这里就会验错对象——
# 鱼明明下线了，脚本却对旧端口空等 5 秒然后报"端口没释放"的假警告
$port = 3200
try {
    $cfg = Get-Content (Join-Path $PKG 'fish-adapter\config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.listen.port) { $port = [int]$cfg.listen.port }
} catch { }
Write-Host ''
Write-Host '[下线] 正在关闭 watchdog 与 NapCat（按 unpacked 特征精确匹配，不会碰主号 QQ）...'
# 一次进程快照，下面的匹配与进程树都基于它：Windows 的 ParentProcessId 在父死后仍保留，但"先杀父、
# 再按父 pid 找子"会撞上 pid 复用 / 子先一步退出的竞态——同一次快照上先把全家算出来再动手
$all = Get-CimInstance Win32_Process
# 求以 $roots 为根的全部后代 pid（孙辈也要：app-server 自己还会再拉进程）
function Get-Descendants($snapshot, $roots) {
    $tree = @($roots)
    do {
        $kids = @($snapshot | Where-Object { $tree -contains $_.ParentProcessId -and $tree -notcontains $_.ProcessId })
        $tree += @($kids | ForEach-Object { $_.ProcessId })
    } while ($kids.Count -gt 0)
    return @($tree | Where-Object { $roots -notcontains $_ })
}
# watchdog 匹配必须限定鱼缸路径（napcat\watchdog.mjs）：裸 'watchdog' 会误杀别的程序的 watchdog
#（2026-11-29 实锤：鲸鱼挂件的 fox-widget\watchdog.mjs 被当鱼缸的杀了）
$all | Where-Object {
    $_.Name -eq 'node.exe' -and ([string]$_.CommandLine) -match 'napcat[/\\]watchdog\.mjs'
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force
    Write-Host ("  已关 watchdog PID " + $_.ProcessId)
}
$all | Where-Object {
    $_.Name -in @('node.exe','QQ.exe') -and ((([string]$_.CommandLine) + ' ' + ([string]$_.ExecutablePath)) -match 'unpacked')
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force
    Write-Host ("  已关 NapCat PID " + $_.ProcessId + " (" + $_.Name + ")")
}
# 适配器按进程树杀：先杀适配器本体（防它把 app-server 重新拉起），再杀它的全部后代。
# 2026-11-29 审计高危⑤：旧版清 app-server 用的是"全机命令行含 zcode.cjs + app-server 就杀"——
# 那是别的程序（别的 ZCode 会话 / 挂件）的 app-server 也会被连带；鱼的 app-server 是适配器 spawn 的，
# 父子关系就是它的身份，不需要也不该按命令行全局匹配
Write-Host '[下线] 正在关闭适配器（先父后子，防 app-server 被重新拉起）...'
$adapters = @($all | Where-Object {
    $_.Name -eq 'node.exe' -and ([string]$_.CommandLine) -match 'adapter\.mjs' -and ([string]$_.CommandLine) -notmatch 'restart'  # adapter.mjs：相对/绝对命令行都命中；排除 restart-adapter 自身
})
$adapterIds = @($adapters | ForEach-Object { $_.ProcessId })
$adapters | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host ("  已关适配器 PID " + $_.ProcessId)
}
$adapterKids = @(Get-Descendants $all $adapterIds)
if ($adapterKids.Count -gt 0) {
    $all | Where-Object { $adapterKids -contains $_.ProcessId } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host ("  已关适配器子进程 PID " + $_.ProcessId + " (" + $_.Name + ")")
    }
} else {
    Write-Host '  适配器无子进程（patrol 未启用或已退出）'
}
# 等适配器端口释放（最多 5s；契约：停完必须验端口，不留半死状态）
$portFree = $false
$deadline = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $deadline -and -not $portFree) {
    $listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if (-not $listen) { $portFree = $true } else { Start-Sleep -Milliseconds 300 }
}

# 操作流水（ops.jsonl 由脚本自己写，控制台只读）：实质工作做完、端口验完就落账
#（2026-11-23 20:37 的教训：那时最后一步会杀控制台，脚本被连带中断，流水没写、页面还报"下线失败"）
$opsPath = Join-Path $PKG 'fish-adapter\state\ops.jsonl'
try {
    New-Item -ItemType Directory -Force -Path (Split-Path $opsPath) | Out-Null
    $op = [ordered]@{ ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); actor = $Actor; action = 'offline'; ok = $portFree; ms = [int]$sw.ElapsedMilliseconds; stage = 'stopped'; err = $null; detail = @{ portFree = $portFree } }
    [System.IO.File]::AppendAllText($opsPath, ($op | ConvertTo-Json -Compress -Depth 4) + "`n", (New-Object System.Text.UTF8Encoding($false)))
} catch { }

# 控制台不在这里关（2026-12-05 改）。以前这一步把控制台一起停掉——可"上线"接口就挂在控制台上，
# 于是下线之后那个页面立刻失联：开关点下去只会报"执行失败：Failed to fetch"，预检还全是假红，
# 想再上线得先去桌面双击图标把控制台拉回来。现在下线只管鱼，控制台留着，同一个页面点"上线"就能回来；
# 运维页两个关闭按钮：「关闭控制台」只关控制台不动鱼；「下线并关闭控制台」先让鱼下线再退出（若下线失败则控制台保持开启不退出）。
Write-Host ''
Write-Host '[下线] 鱼已彻底下班：NapCat / watchdog / 适配器 / app-server 全部停止。'
Write-Host '[下线] 控制台还开着——在控制台页面上点「上线」就能把她叫回来；想连控制台一起关，用运维页的「下线并关闭控制台」。'
if ($portFree) { Write-Host ('[下线] 端口 ' + $port + ' 已释放。✓ 鱼已下线') }
else { Write-Host ('[下线][警告] 端口 ' + $port + ' 仍被占用——可能有漏网进程，用 netstat -ano | findstr :' + $port + ' 查。') }
if (-not $NoPause) {
    Write-Host '按回车关闭本窗口...'
    Read-Host
} elseif (-not $portFree) {
    exit 1
}
