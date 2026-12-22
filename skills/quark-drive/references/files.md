# Files / 文件

Use files.list for one folder, files.metadata for exact FIDs and files.search with the original keyword or natural-language query. Keep full FIDs. Repeat with nextCursor even after empty pages. For a local JSONL inventory run `python scripts/quark_drive.py find --parent-fid FOLDER_ID`. For search use `find --keyword invoice --search-type doc --min-bytes 1`. Include --max-bytes or --parent-fid as needed. Count missing sizes separately.

Use files.read_text for bounded previews and report truncation. Preview nested paths before files.create_folders. Check each resolved destination. For files.move show the original and new locations and collisions, then get approval. Verify task completion before reporting success.

For a task, add `--task-dir EXISTING_DIRECTORY` to `find --parent-fid FOLDER_ID`. Read the full JSONL file under its browse folder. Check a suggested directory spelling before retrying. Paths stay local. When present, ancestors run from the outermost folder to the parent.

Search collects pages by default. Browse and search keep distinct full FIDs, including those with matching suffixes. Group by fingerprint only after retrieval. Size bounds are inclusive. With bounds, missing sizes are excluded and counted in missingSize. For an intermediate search, set `quiet=true` or use `--quiet` and skip presenting the results. For a final search show up to five previews, the server total, `checkAllLink`, `browse_hint` and notice text when supplied. File rows preserve `full_path` and `format_type`. Moves return `fids`, `targetFid` and, when resolved, `move_path`.

浏览时指定目录，搜索保留原始关键词或自然语言，标识符要完整。空页仍可能有下一页。批量清单用 find，注意缺失大小和截断提示。创建目录、移动前展示路径与冲突并征求确认，之后逐项核验。

浏览时可用 `--task-dir` 指定已有本地任务目录，完整清单位于其中的 browse 文件夹。目录名有误时请先核对建议。ancestors 按从外到内排列。搜索默认连续翻页。浏览和搜索按完整文件标识跨页去重，保留首项，再按含边界的大小范围筛选。筛选时缺少大小的项目会跳过并计入 missingSize。汇总时再按指纹分组。中间搜索使用 `quiet=true` 或 `--quiet`，不展示结果。最终搜索展示最多五条预览、服务端总数及返回的浏览链接、浏览提示和会员提示。文件保留 `full_path` 和 `format_type`。移动结果包含原文件标识、目标标识和可解析的目标路径。
