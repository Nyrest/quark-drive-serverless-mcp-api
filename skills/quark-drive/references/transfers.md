# Transfers / 传输

Use a private local Python process with transfer scope. Grant transfer.direct only on a trusted machine because direct downloads receive Quark account headers. Otherwise the Worker streams downloads. Upload grants are used directly first. Never request file bytes, credentials or signed URLs through MCP.

After confirming local paths and destination, run from the Skill directory.

```sh
python scripts/quark_drive.py upload "photos/*.jpg" notes.txt --parent-fid FOLDER_ID --policy skip
python scripts/quark_drive.py upload archive --parent-fid FOLDER_ID --policy keep_both
python scripts/quark_drive.py download FILE_ID SECOND_ID --output downloads --workers 4
python scripts/quark_drive.py list --direction upload
python scripts/quark_drive.py list --direction download --state paused
python scripts/quark_drive.py resume JOB_ID
python scripts/quark_drive.py resume JOB_ID --file MOVED_PATH
```

Ask which folder to use and pass --parent-fid. Without it Quark usually refuses with destination_required, because it has no default folder for this service. Pass 0 only if the user chooses the top level. Ask by default on a known collision. Checks cannot prevent races. Review skipped and failed children separately. The upload summary lists the name and fid of the first 20 uploaded items in files, and the report lists all of them. Use that fid directly instead of searching, because new files can take a while to appear in search. Directory success covers the folder itself. Symlinks are ignored. Protect private files before expanding globs. Downloads use numbered names unless the user explicitly approved --overwrite. Keep the partial file and private state. Resume a pending creation using pendingId after an interruption. For an unstarted upload created by the same app or personal token add --file PATH. Never change the source or use another account. Use one process per job. After confirming cleanup use `delete-record JOB_ID` for the service record only. Cloud files and local files remain.

仅在可信设备授予直连下载权限。确认本地路径和目标目录后传输。上传前请询问目标文件夹并传入 --parent-fid，未指定时夸克通常会返回 destination_required。仅当用户明确选择根目录时才填 0。上传结果的 files 列出前 20 项的名称和 fid，完整列表见报告。后续操作直接使用该 fid，新文件可能暂时搜索不到。目录成功不代表全部子项成功。下载默认自动编号，覆盖需确认。保留断点和临时文件，使用相同令牌恢复，每个任务只运行一个进程。删除记录不会删除云端或本地文件。

Resume with either printed ID, pendingId or jobId. Keep the original state directory. If cancellation succeeds, the existing destination stays unchanged and the partial remains. Once the service confirms publishing, cancellation is too late. Resume to finish saving locally even if all bytes have already arrived. A partial created just before a crash may have no identity saved. The client leaves that file alone and starts a fresh partial.

保留原来的状态目录，使用输出的 pendingId 或 jobId 都能恢复任务。取消成功后，原文件和临时文件会保留。服务确认进入最终保存阶段后无法取消。即使所有字节都已下载，也请恢复任务以完成本地保存。若中断时尚未记录临时文件的身份，客户端会保留该文件，另建临时文件。

State filters accept any capitalization and use lowercase on the service. For a moved source, --file requires matching size and locally recomputed MD5 and SHA-1. Without both digests, restore the original file or review the destination before a new upload. A confirmed discarded attempt may restart. Inspect the destination first when the previous outcome is unknown.

Omit --output when resuming. A different folder is refused. If the account changes, reconnect the original account and resume the same job. If the file changes, the client discards its partial and restarts once. After a second change, check the file. When no stable validator is available, resumed downloads fetch from byte zero.

For a first download, POST /downloads with `{"fid":"FILE_ID"}`. After `transfer_changed`, the client uses only `{"replaces":"ORIGINAL_JOB_ID"}`. The service gets the file and account from the original job. Keep both records until the replacement finishes. If interrupted, resume the original job or its printed pendingId. The client uses the saved request and key even when the first response was lost. If an older pending replacement has no original job ID, stop and check the file and account before starting again.

状态筛选不区分大小写，发送时使用小写。移动上传源文件后，必须核对大小及重新计算的 MD5 和 SHA-1。若摘要不全，请恢复原文件，或检查目标后再发起新上传。仅在确认旧尝试已丢弃时重新开始，结果未知时先检查目标。

恢复下载请省略 --output，不支持改换目录。账号变化时请重新连接原账号。文件变化时客户端会丢弃临时文件并重试一次，再次变化则停止。无法确认文件版本时，恢复下载将从头读取。

首次下载向 /downloads 提交 `{"fid":"文件编号"}`。遇到 `transfer_changed` 后，客户端仅提交 `{"replaces":"原任务编号"}`，服务根据原任务确定账号和文件。请保留两条记录直到下载完成。中断后用原任务编号或输出的 pendingId 恢复，即使上次响应丢失也会沿用已保存的请求和幂等键。若旧版断点缺少原任务编号，请停止并核对文件和账号后再下载。
