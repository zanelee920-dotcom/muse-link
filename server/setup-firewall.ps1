# Muse Tailchat - Windows 防火墙配置脚本（仅允许 Tailscale 私网 100.64.0.0/10 访问 TCP 8787）
# 注意：需要以管理员身份运行 PowerShell。本脚本不会改动 Tailscale 任何配置。

$RuleName = "Muse Tailchat Relay (Tailscale 100.64.0.0/10 Only)"
$Port = 8787

Write-Host "准备添加 Windows 入站防火墙规则：" -ForegroundColor Cyan
Write-Host "  规则名称 : $RuleName"
Write-Host "  协议端口 : TCP $Port"
Write-Host "  允许来源 : 100.64.0.0/10 (仅 Tailscale CGNAT 私网段)"
Write-Host ""

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "[错误] 请使用“以管理员身份运行”的 PowerShell 执行此脚本。" -ForegroundColor Red
    exit 1
}

$existing = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "[提示] 规则已存在，正在更新来源网段与端口..." -ForegroundColor Yellow
    Set-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Action Allow -Enabled True
    Get-NetFirewallRule -DisplayName $RuleName | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -Protocol TCP -LocalPort $Port
    Get-NetFirewallRule -DisplayName $RuleName | Get-NetFirewallAddressFilter | Set-NetFirewallAddressFilter -RemoteAddress "100.64.0.0/10"
} else {
    New-NetFirewallRule `
        -DisplayName $RuleName `
        -Direction Inbound `
        -Action Allow `
        -Protocol TCP `
        -LocalPort $Port `
        -RemoteAddress "100.64.0.0/10" `
        -Profile Any | Out-Null
}

Write-Host "[完成] 防火墙规则已生效：仅允许 100.64.0.0/10 访问本机 TCP $Port。" -ForegroundColor Green
Write-Host "如需回滚，可执行：Remove-NetFirewallRule -DisplayName `"$RuleName`"" -ForegroundColor DarkGray
