# Rename / 重命名

Use a bare items array or wrap it in `{"schema_version":1,"items":[...]}`. The items file and preview report paths stay local.

可直接使用数组，也可用 `{"schema_version":1,"items":[...]}` 包装。清单和预览报告的路径仅在本地使用。

Prepare a UTF-8 JSON array such as `[{"fid":"FILE_ID","parent_fid":"PARENT_ID","old_name":"A.txt","new_name":"B.txt"}]`. Run `python scripts/quark_drive.py rename items.json` for a preview only. Resolve collisions. Show the batch ID, count, skipped, remaining, missing parents, pairs and potential conflicts. Keep the private preview report unchanged. Wait for the user's explicit approval. Then run `rename items.json --approve PREVIEW_REPORT`. Submit up to 5,000 together. Never automatically start a further batch.

Follow rename.status and page through failedResults. After 14001 correct the items, preview with --batch-id SAME_ID, then get fresh approval. Keep the ID across retries. Use rename.resume only when allowed. For rename.revert show consequences and request confirmation. Quark checks the 30-day window. Verify restored counts.

先预览，再展示批次号、数量、跳过和剩余项、示例及冲突，确认后按原报告执行。每批最多 5000 项，下一批重新征求确认。遇到 14001 修正后沿用批次号重新预览和确认。撤销需单独确认，核对恢复数量。
