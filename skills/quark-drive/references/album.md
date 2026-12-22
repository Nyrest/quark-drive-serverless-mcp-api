# Photos and videos / 照片和视频

Use album.start with a single reviewed query after explaining scope and quota. Poll album.status using jobId. Read every page. When confirmation_required, show the complete proposal and ask the user to choose copy (retain originals) or move (remove from original locations). Submit album.confirm with the chosen mode only. Poll again. Never resubmit an unknown job.

说明范围和额度，确认后一次提交需求。按任务编号查看完整方案。复制保留原件，移动会改变原位置。由用户明确选择后再执行，并复查结果。未知状态不要重提。

Use this for personal photos and videos. Route explicit moves to file operations and other material to file organisation. Copy is the default. Clarify scope, grouping and exclusions, then send the complete request once without searching or downloading first. If Quark asks, show its prompt and wait for a choice. On success the work is complete. Summarize the result, show a table of destination folder, file count and path, then offer check_all_link and browse_hint when returned. Display the final nonempty notice separately.

仅用于个人照片和视频。明确要求移动时走文件移动，其他资料走文件整理。默认复制。澄清范围、分类和排除条件后一次提交完整要求，无需事先搜索或下载。夸克要求选择时原样展示提示并等待答复。成功即已执行，不再询问确认。简述结果，用表格列出目标文件夹、文件数量、整理路径，附返回的 check_all_link 和 browse_hint。最后另起一段展示非空提示。
