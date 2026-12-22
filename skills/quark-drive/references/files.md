# Files / 文件

Use files.list for one folder, files.metadata for exact FIDs and files.search with the original keyword or natural-language query. Keep full FIDs. Repeat with nextCursor even after empty pages. For a local JSONL inventory run `python scripts/quark_drive.py find --parent-fid FOLDER_ID`. For search use `find --keyword invoice --search-type doc --min-bytes 1`. Include --max-bytes or --parent-fid as needed. Count missing sizes separately.

Use files.read_text for bounded previews and report truncation. Preview nested paths before files.create_folders. Check each resolved destination. For files.move show the original and new locations and collisions, then get approval. Verify task completion before reporting success.

For a task, add `--task-dir EXISTING_DIRECTORY` to `find --parent-fid FOLDER_ID`. Read the full JSONL file under its browse folder. Check a suggested directory spelling before retrying. Paths stay local. When present, ancestors run from the outermost folder to the parent.

Search keeps the first occurrence of each FID fingerprint across all pages, then applies inclusive size bounds locally. With bounds, missing sizes are excluded and counted in missingSize. Use `--quiet` on a search only when the user requests suppression of the final notice.

浏览时指定目录，搜索保留原始关键词或自然语言，标识符要完整。空页仍可能有下一页。批量清单用 find，注意缺失大小和截断提示。创建目录、移动前展示路径与冲突并征求确认，之后逐项核验。

浏览时可用 `--task-dir` 指定已有本地任务目录，完整清单位于其中的 browse 文件夹。目录名有误时请先核对建议。ancestors 按从外到内排列。搜索先按文件标识跨页去重，保留首项，再按含边界的大小范围筛选。筛选时缺少大小的项目会跳过并计入 missingSize。仅在用户要求省略提示时使用 `--quiet`。
