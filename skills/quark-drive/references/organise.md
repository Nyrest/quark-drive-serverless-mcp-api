# Organize / 整理

Use organize.init, then organize.propose with candidates holding candidateId and a version 4 proposal. Include new_folders (plan_id, parent_fid, path) and operations (op move, to an existing FID or plan ID, items with fid, parent_fid, origin_name and optional new_name). Exclude uncertain files and explain omissions. Run organize.check, resolve every error and page through organize.preview.

Show planned folders, moves, renames, exclusions and undo limits. Only after an explicit yes call organize.approve then organize.apply with exactly the reviewed taskId, candidateId and digest. Edits require another check and approval. Check organize.status before organize.resume. Confirm organize.undo separately. It stops forward work. Verify partial results.

提交版本 4 方案，检查错误并逐页预览。说明新增目录、移动、重命名、排除项及撤销限制。明确同意后，批准和执行必须使用同一任务、方案和摘要。修改后重新确认。恢复前先查状态，撤销另行确认并核验结果。
