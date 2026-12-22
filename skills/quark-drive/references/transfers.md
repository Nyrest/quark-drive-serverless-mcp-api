# Transfers / 传输

Use a private local Python process with transfer scope. Grant transfer.direct only on a trusted machine because direct downloads receive Quark account headers. Otherwise the Worker streams downloads. Upload grants are used directly first. Never request file bytes, credentials or signed URLs through MCP.

Run from the Skill directory. Check local paths first.

```sh
python scripts/quark_drive.py upload --file-path notes.txt
python scripts/quark_drive.py upload "photos/*.jpg" notes.txt --parent-fid FOLDER_ID --policy skip
python scripts/quark_drive.py upload archive --parent-fid FOLDER_ID --policy keep_both
python scripts/quark_drive.py download FILE_ID SECOND_ID --output downloads --workers 4
python scripts/quark_drive.py list --direction upload
python scripts/quark_drive.py list --direction download --state paused
python scripts/quark_drive.py resume JOB_ID
python scripts/quark_drive.py resume JOB_ID --file MOVED_PATH
```

If the user names no folder, omit --parent-fid and let Quark choose. If Quark reports destination_required, ask which folder to use and pass its ID. Pass 0 only if the user chooses the top level. Ask by default on a known collision. Checks cannot prevent races. Review skipped and failed children separately. The upload summary lists the name and fid of the first 20 uploaded items in files, and the report lists all of them. Use that fid directly instead of searching, because new files can take a while to appear in search. Directory success covers the folder itself. The client checks all paths first and reports missing paths and symbolic links. Protect private files before expanding globs. Downloads use numbered names unless the user explicitly approved --overwrite. Keep the partial file and private state. Resume a pending creation using pendingId after an interruption. For an unstarted upload created by the same app or personal token add --file PATH. Never change the source or use another account. Use one process per job. After confirming cleanup use `delete-record JOB_ID` to remove the service record and matching local checkpoint metadata. Cloud files and local files remain.

仅在可信设备授予直连下载权限。客户端先检查全部路径，报告缺失路径及符号链接。用户未指定文件夹时省略 --parent-fid，由夸克选择。收到 destination_required 后再询问并传入目标文件夹 ID。仅当用户明确选择根目录时才填 0。上传结果的 files 列出前 20 项的名称和 fid，完整列表见报告。后续操作直接使用该 fid，新文件可能暂时搜索不到。目录成功不代表全部子项成功。下载默认自动编号，覆盖需确认。保留断点和临时文件，使用相同令牌恢复，每个任务只运行一个进程。删除记录会清除对应的本地断点信息，保留云端文件、本地文件和临时文件。

Resume with either printed ID, pendingId or jobId. Keep the original state directory. If cancellation succeeds, the existing destination stays unchanged and the partial remains. Once the service confirms publishing, cancellation is too late. Resume to finish saving locally even if all bytes have already arrived. A partial created just before a crash may have no identity saved. The client leaves that file alone and starts a fresh partial.

保留原来的状态目录，使用输出的 pendingId 或 jobId 都能恢复任务。取消成功后，原文件和临时文件会保留。服务确认进入最终保存阶段后无法取消。即使所有字节都已下载，也请恢复任务以完成本地保存。若中断时尚未记录临时文件的身份，客户端会保留该文件，另建临时文件。

State filters accept any capitalization and use lowercase on the service. For a moved source, --file checks saved digests. If missing, match name, size and modification time and rebuild hashes locally. A confirmed discarded attempt may restart. Inspect the destination first when the previous outcome is unknown.

Use --output-dir DIR to move a partial download when resuming. Omit it to keep the original location. If the account changes, reconnect the original account and resume the same job. If the file changes, the client discards its partial and restarts once. After a second change, check the file. When no stable validator is available, resumed downloads fetch from byte zero.

For a first download, POST /downloads with `{"fid":"FILE_ID"}`. After `transfer_changed`, the client uses only `{"replaces":"ORIGINAL_JOB_ID"}`. The service gets the file and account from the original job. Keep both records until the replacement finishes. If interrupted, resume the original job or its printed pendingId. The client uses the saved request and key even when the first response was lost. If an older pending replacement has no original job ID, stop and check the file and account before starting again.

状态筛选不区分大小写，发送时使用小写。移动上传源文件后，客户端会核对已保存的摘要。摘要不全时按文件名、大小和修改时间匹配，再在本地重算。仅在确认旧尝试已丢弃时重新开始，结果未知时先检查目标。

恢复下载时用 --output-dir DIR 迁移临时文件，省略则保持原位置。账号变化时请重新连接原账号。文件变化时客户端会丢弃临时文件并重试一次，再次变化则停止。无法确认文件版本时，恢复下载将从头读取。

首次下载向 /downloads 提交 `{"fid":"文件编号"}`。遇到 `transfer_changed` 后，客户端仅提交 `{"replaces":"原任务编号"}`，服务根据原任务确定账号和文件。请保留两条记录直到下载完成。中断后用原任务编号或输出的 pendingId 恢复，即使上次响应丢失也会沿用已保存的请求和幂等键。若旧版断点缺少原任务编号，请停止并核对文件和账号后再下载。

Upload accepts positional paths and --file-path together. Download accepts --fid and --output-dir. Resume accepts --file-path or --output-dir. Resume and delete-record accept --record-id. Python sends agentId only for a detected host. If absent the service keeps quark-drive. The upload start uses this ID in the body and header.

fileNames, fileCount and totalSize describe input paths. Each folder counts once with zero bytes. successCount, failedCount, fids, instantUpload and instantUploadCount describe transfer results. fullPath gives the first successful upload's folder when available. For downloads use fileName and filePath. Lists show up to 20 entries. Read the JSONL report for all files. Progress uses current, total and integer percent. Ctrl+C pauses the active job. Check the destination before resuming any uncertain write.

上传可同时使用位置参数和 --file-path。下载可用 --fid 和 --output-dir。恢复时可用 --file-path 或 --output-dir。恢复和删除记录可用 --record-id。Python 只在识别到宿主时传 agentId，否则服务保留 quark-drive。仅上传开始请求在请求体和请求头中使用该 ID。

fileNames、fileCount 和 totalSize 按输入路径统计，目录算一项，大小记零。successCount、failedCount、fids、instantUpload 和 instantUploadCount 反映传输结果。能查到时，fullPath 显示首个成功上传文件所在的目录。下载文件名和路径见 fileName 和 filePath。列表最多显示 20 项，完整内容见 JSONL 报告。进度包含 current、total 和整数 percent。Ctrl+C 暂停当前任务。写入结果不明时先核实目标。
