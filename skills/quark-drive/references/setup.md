# Setup / 配置

Install the quark-drive directory from /skill/quark-drive.zip in a trusted Skill folder, or read the Skill's resources from MCP. Check the deployment and files before running scripts. Use the same operator and service for the entire job. A dashboard login, OAuth grant and personal token have separate jobs.

For transfers from an app connected through MCP, run `python scripts/quark_drive.py connect --url SERVICE_URL`. The script saves a new secret in ~/.quark-drive/connection.json and prints a public code. Pass that code to quark_transfers_change with action pair_script. Only use a code you just printed yourself. The script can then upload, download and manage transfer records as that app for 24 hours. Repeat to renew. Unlinking the app ends access at once. A live pairing takes priority over config.json. Environment variables take priority over both.

已通过 MCP 连接的应用传输文件时，运行 connect，密钥仅保存在本机，将输出的代码填入 pair_script 即可，有效期 24 小时。只使用自己刚刚生成的代码。解除应用关联后立即失效。其他批量操作仍需个人令牌。

For other bulk work, in the dashboard issue an expiring personal token with only the scopes needed. Inject QUARK_DRIVE_URL (HTTPS origin only, without /mcp) and QUARK_DRIVE_TOKEN together through a secret manager into a trusted local process. Never use command-line credentials, shell history, notebooks, links, source control or chat. Use HTTP only on loopback for local tests. Alternatively use an owner-only ~/.quark-drive/config.json with string fields url and token. Set mode 0600 on Unix. On Windows remove inherited access and allow only your user. QUARK_DRIVE_CONFIG selects another file. Keep state and reports in a private directory outside upload trees (QUARK_DRIVE_STATE, default ~/.quark-drive/state).

From the Skill directory run `python scripts/quark_drive.py status`. Check the phase. Use `python scripts/quark_drive.py call account.info` to check read access. For a JSON operation use `call files.metadata --input request.json` with a JSON object such as `{"fid":"FILE_ID"}` or use --input - for stdin. Operation IDs follow the server's OpenAPI document. Streaming bytes use upload or download. Never use call to obtain grants. A write can take --key with a fresh UUID for exact replay. Reconcile uncertain outcomes first.

Standard output contains one JSON summary. Read local reports privately. Progress and recovery IDs go to stderr. Exit 0 means the command finished, 1 means failure or partial failure, 2 means usage, configuration or invalid response, and 130 means interrupted. A queued task still requires a status check.

从可信部署下载并解压到技能目录，检查文件后执行。通过密钥管理器同时注入服务地址和最小权限的个人令牌，也可使用仅本人可读的配置文件。不要在命令、对话或链接中填写密钥。运行 status 检查连接。报告和断点放在上传目录之外。退出码 0 表示命令完成，1 表示失败或部分失败，2 表示参数、配置或响应有误，130 表示中断。异步任务仍需查询结果。
