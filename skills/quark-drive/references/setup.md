# Setup / 配置

Install the quark-drive directory from /skill/quark-drive.zip in a trusted Skill folder, or read the Skill's resources from MCP. Check the deployment and files before running scripts. Use the same operator and service for the entire job. A dashboard login, OAuth grant and personal token have separate jobs.

For transfers from an app connected through MCP, run `python scripts/quark_drive.py connect --url SERVICE_URL`. The script saves a new secret in ~/.quark-drive/connection.json and prints a public code. Pass that code to quark_transfers_change with action pair_script. The script can then upload, download and manage transfer records as that app for 30 days. Repeat to renew. Unlinking the app ends access at once. A live pairing takes priority over config.json. Environment variables take priority over both.

已通过 MCP 连接的应用传输文件时，运行 connect，密钥仅保存在本机，将输出的代码填入 pair_script 即可，有效期 30 天。解除应用关联后立即失效。其他批量操作仍需个人令牌。

For other bulk work, in the dashboard issue an expiring personal token with only the scopes needed. Inject QUARK_DRIVE_URL (HTTPS origin only, without /mcp) and QUARK_DRIVE_TOKEN together through a secret manager into a trusted local process. Never use command-line credentials, shell history, notebooks, links, source control or chat. Use HTTP only on loopback for local tests. Alternatively use an owner-only ~/.quark-drive/config.json with string fields url and token. Set mode 0600 on Unix. On Windows remove inherited access and allow only your user. QUARK_DRIVE_CONFIG selects another file. Keep state and reports in a private directory outside upload trees (QUARK_DRIVE_STATE, default ~/.quark-drive/state).

From the Skill directory run `python scripts/quark_drive.py status`. Check the phase. Use `python scripts/quark_drive.py call account.info` to check read access. For a JSON operation use `call files.metadata --input request.json` with a JSON object such as `{"fid":"FILE_ID"}` or use --input - for stdin. Operation IDs follow the server's OpenAPI document. Streaming bytes use upload or download. Never use call to obtain grants. A write can take --key with a fresh UUID for exact replay. Reconcile uncertain outcomes first.

Standard output contains one JSON summary. Read local reports privately. Progress and recovery IDs go to stderr. Exit 0 means the command finished, 1 means failure or partial failure, 2 means usage, configuration or invalid response, and 130 means interrupted. A queued task still requires a status check.

从可信部署下载并解压到技能目录，检查文件后执行。通过密钥管理器同时注入服务地址和最小权限的个人令牌，也可使用仅本人可读的配置文件。不要在命令、对话或链接中填写密钥。运行 status 检查连接。报告和断点放在上传目录之外。退出码 0 表示命令完成，1 表示失败或部分失败，2 表示参数、配置或响应有误，130 表示中断。异步任务仍需查询结果。

Use `find` to browse from the top level or specify --parent-fid. Use --single-page for one page, --all for all pages (the default), and --page-size 1–100 for page size. Keyword search always traverses every page. The report keeps distinct full FIDs, including files with matching suffixes. Only combine by fingerprint when aggregating. An empty result still produces a report. Failed traversal publishes none. Check total, file_list (up to five examples), check_all_link and browse_hint.

For rename keep parent_fid and skip in the approved input. Correct indexed errors in NEEDS_REWORK before previewing again. For local organization run `init --base-dir DIR` and repeat --proposal-file in `check --task-dir TASK_DIR --proposal-file a.json --proposal-file b.json`. Use the online check for actual folder paths.

用 `find` 从根目录浏览，或用 --parent-fid 指定目录。--single-page 只取一页，--all 取全部页（默认），--page-size 可设为 1 至 100。关键词搜索始终遍历全部页。报告按完整 FID 去重，汇总时才按指纹合并。空结果也生成报告，遍历失败则不发布。查看 total、最多五条 file_list 示例、check_all_link 和 browse_hint。

重命名时保留已确认的 parent_fid 和 skip。收到 NEEDS_REWORK 后按索引修正并重新预览。整理前用 `init --base-dir DIR` 创建本地工作目录，运行 `check --task-dir TASK_DIR --proposal-file a.json --proposal-file b.json` 可一次检查多个方案。实际目录路径需在线核实。
