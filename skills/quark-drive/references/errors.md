# Recovery / 恢复

Read notices on both success and failure. Preserve the final text and safe Quark link. The summary includes notices and a private noticeReport path. Never copy credential-bearing links into chat.

成功和失败时都要检查提示，保留最后一条提示的文字及安全的夸克链接。摘要中的 notices 和本地 noticeReport 路径可供核对。不要将含凭据的链接复制到对话中。

Preserve error code, upstream code, request ID, recovery and notices. For unauthorized check token expiry. For forbidden review scopes. For account_changed reconnect the original account. If a storage host is refused, verify it in Advanced before trusting it. For 429 wait and retry with jitter. For 32003 or 32004 stop and review capacity and size. Never split to bypass a restriction.

On confirmation_required show the preview, wait for explicit consent, then repeat the exact fields with confirmationId using the same principal. An expired or changed proposal needs a fresh preview. For conflict or network failure inspect job state first. If inspect_destination appears, check for completed uploads before creating another. Never repeat an uncertain mutation with a fresh key. Keep private reports out of chat.

保留错误码、上游码、请求编号、恢复建议和提示。检查令牌、权限及原账号。限流时等待，容量或大小超限时停止。需要确认时展示预览，用户同意后用同一身份和准确参数提交。结果不明时先查询任务或目标目录，禁止直接重提。

For `outcome_unknown`, the request was sent and may have succeeded. Check the original drive. For a paused upload with `recovery: "reconcile"`, resume the same job to check Quark for completion. For `inspect_destination`, inspect the destination folder. Do not repeat the write or upload children of an unconfirmed folder.

收到 `outcome_unknown` 时，请求已经发出，可能已成功。请检查原账号的网盘。上传暂停且提示 `recovery: "reconcile"` 时，恢复同一任务可查询是否完成。提示 `inspect_destination` 时，请查看目标目录。不要重复提交，也不要向尚未确认创建成功的目录上传子项。
