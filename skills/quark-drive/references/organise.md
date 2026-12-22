# Organize / 整理

Use organize.init, then organize.propose with candidates holding candidateId and a version 4 proposal. Include new_folders (plan_id, parent_fid, path) and operations (op move, to an existing FID or plan ID, items with fid, parent_fid, origin_name and optional new_name). Exclude uncertain files and explain omissions. Run organize.check, resolve every error and page through organize.preview.

Show planned folders, moves, renames, exclusions and undo limits. Only after an explicit yes call organize.approve then organize.apply with exactly the reviewed taskId, candidateId and digest. Edits require another check and approval. Check organize.status before organize.resume. Confirm organize.undo separately. It stops forward work. Verify partial results.

提交版本 4 方案，检查错误并逐页预览。说明新增目录、移动、重命名、排除项及撤销限制。明确同意后，批准和执行必须使用同一任务、方案和摘要。修改后重新确认。恢复前先查状态，撤销另行确认并核验结果。

## Scope and preview / 范围与预览

- Browse every page in a named subtree, including destinations. A zero directory size says nothing about contents. For a whole drive, start with up to three levels. After each small group of reads, record new and cumulative distinct file FIDs out of 5,000. Exclude directories and search hits from that count. At 5,000 stop issuing reads, finish pending ones, report coverage and gaps, and ask whether to continue.
- Leave system folders in place with their original names. Their eligible contents can move. Exclude private and hidden spaces and uploads in progress, even inside a folder move. A dotfile alone does not identify a hidden space. Resolve uncertainty before including anything.
- For named sources only, supply source_scope with each exact FID and verified absolute path. Resolve ambiguous names with file info and the user. Omit it for open or mixed searches. Independently, when a target is named, supply both target_root (existing FID) and target_path (exact absolute path), keeping every destination beneath it. Otherwise omit both. Check source membership yourself. Unscoped drafts can be checked before connecting. Follow nextCursor as cursor for further candidates.
- Combine all sources and destinations in one plan. Offer one plan for a specified rule, otherwise two useful alternatives with names, benefits and a recommendation. Explain if only one fits. For each, draw an indented folder tree with 📁 and item counts. Give totals for affected items, depth and new folders from the latest check. Explain that moving a folder includes unopened children. After edits, explain changed counts and where exclusions stay, redraw the full tree and get approval again.

- 指定目录要逐页查完整棵子树，包括目标目录。目录大小为零不能说明为空。全盘默认先看三层。每小批浏览后按文件 FID 去重，记录本次新增和累计数量，目录和搜索命中不计。达到 5,000 个文件就停止发起查询，收齐在途结果，说明覆盖范围和遗漏，询问是否继续。
- 系统文件夹本身保留原名和位置，内部符合要求的文件可整理。排除隐私空间、隐藏空间和上传中的文件，整夹移动也不能带入。点开头的文件不等于隐藏空间。无法判断时先澄清。
- 范围仅限点名的源目录时，在 source_scope 逐个填写完整 FID 和核实过的绝对路径。同名时先查详情并澄清。开放或混合范围省略该字段。独立判断目标，点名时同时填 target_root（已有目录编号）和 target_path（准确绝对路径），所有落点都在其内。没点名则两者都省略。自行核实每项来源。未声明范围的草稿可在连接前检查，用 nextCursor 作为 cursor 继续检查候选。
- 多源多目标合成一份方案。指定分法时给一份，开放整理通常给两份不同的可行方案，写明名称、用途和推荐理由。只有一种合适时说明原因。每份画缩进树，用 📁 标识目录，名称后标（N 项）。按最新检查汇总项数、层数和新建目录数。整夹移动包含未展开的子项。修改后说明变化数量和排除项去向，重画完整树并重新确认。

## Completion and undo / 结果与撤回

Report the server status and only returned success, failure and skip counts. Compare the observed starting state with actual results, list destination roots and copy the returned detail_url exactly. Explain failures and unchanged items. On interruption, show the stage, code and message. With explicit permission resume the same task, including undo. It polls a known task or reuses the frozen batch if no task ID arrived. Never start a replacement. After success explain that undo restores locations and names within 30 days. Keep the record. Report what undo restored, exclusions and its result link.

按服务端状态交付，只报实际返回的成功、失败和跳过数。对比整理前分布与实际结果，列出落位根路径，原样给出 detail_url。说明失败和留在原处的项目。中断时说明阶段、错误码和原因。明确同意后继续原任务，撤回也一样。有任务编号就查询，没有就按原批次和原参数继续，不能新建替代任务。整理有成功项时提示“30 天内可撤回本次整理，恢复文件位置和名称。撤回会用到本次对话工作区里的整理记录，清理工作区前请先确认不再需要撤回。”撤回后说明恢复范围、未受影响的项目并附结果链接。
