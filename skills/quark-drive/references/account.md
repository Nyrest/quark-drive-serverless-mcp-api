# Account / 账号

Check `account.status` first. If disconnected or expired, open the dashboard URL from `account.connect`. Only enter authorization codes in the dashboard. If Quark confirms an existing login, show the nickname and stop. To switch accounts, first unbind in Quark. A new authorization code can be entered in Settings → Quark Drive to replace the connection.

After login, read `account.status` again. Show `msg` and the complete title and table from [Membership benefits](membership-benefits.md) in the user's language. If Quark supplied `skill_vip_url`, add a “View all membership benefits” link immediately below it. Then continue the task. Use `account.info` for live capacity and membership, and `account.upgrade_link` for a fresh link. Leave unknown expiry blank.

For `account.unbind_guide`, show the QR code in Settings → Quark Drive or generate it locally from `revokeUrl`. Use only the standalone Quark Drive app. Show the manual path and warning. Unbinding invalidates all Drive authorizations on this device until authorized again. For `account.decommission`, separately explain the effect, ask for approval, submit the reviewed generation and confirmation, then check the result.

先查 `account.status`。未连接或已失效时，打开 `account.connect` 返回的控制台链接。授权码只在控制台输入。若夸克确认已登录，显示昵称并停止登录流程。切换账号前请先在夸克中解绑。已拿到新授权码时，可在设置 → 夸克网盘中替换当前连接。

登录成功后再次查询状态。显示 `msg` 和[会员权益](membership-benefits.md)中的完整中文标题和表格。如有 `skill_vip_url`，紧接表格显示“查看完整会员权益”链接，再继续原任务。容量和会员状态查 `account.info`，新链接用 `account.upgrade_link` 获取。到期时间未知时留空。

解绑时展示设置 → 夸克网盘中的二维码，也可用 `revokeUrl` 在本地生成。仅用夸克网盘独立端 App 扫码或打开链接，不要使用普通浏览器。若无法扫码，打开夸克网盘 App → 我的 → 登录授权管理 → 网盘 Skill 授权，进入后即可解除绑定。解绑后该设备上的网盘授权都将失效，需重新授权才能恢复。停用服务并撤销授权需另行说明影响、确认并复查结果。
