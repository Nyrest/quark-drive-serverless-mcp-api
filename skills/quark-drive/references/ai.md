# Summary and Q&A / 总结与问答

Confirm the files, question and quota use. Submit assistant.ask once with intent summary or qa, query and fids. Follow assistant.result by jobId and cursor. Preserve ordering, notices, partial failures, limits and truncation. A timeout or unknown outcome is not permission to submit again. Never split or change the selection to bypass membership limits.

确认文件范围、问题和额度消耗后一次提交。按任务编号和游标读取结果，保留顺序、提示、部分失败和限制。超时或结果未知时先查状态，禁止拆分请求绕过会员限制。

Select up to 100 file or folder IDs and at most 10,000 files in total, including folder contents. If over either limit, report the scope and ask which files to keep. Never call a partial answer complete. If analysis is pending, wait about 24 hours. After a five-minute timeout offer a narrower folder and wait for the user. Show any nonempty final notice verbatim on its own, including clickable links.

每次最多选 100 个文件或文件夹编号，含目录内文件共限 10,000 个。超限时说明范围并请用户缩小选择。只分析了一部分就说明覆盖范围。文件仍在分析时约 24 小时后再问。等待超过五分钟时，建议缩小到具体文件夹，等用户决定。最后另起一段原样展示非空提示及可点击链接。
