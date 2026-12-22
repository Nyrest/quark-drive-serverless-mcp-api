# Shares / 分享

Before share.create confirm the exact files, title, public or passcode access, and expiry (permanent, 1d, 7d, 30d, 60d, 100d or 180d). Quark supplies passcodes. Share only with authorized recipients. Use share.detail with a link or handle, page and optional pdirFid. Search with share.search and reuse the handle. Do not confuse page numbers with cursors.

Confirm selected FIDs and destination before share.save. Omitting FIDs saves everything and requires explicit confirmation. Use share.saved_dir, share.updates and share.update_files before incremental saves. Use share.save_update for all changes to the previous folder. Confirm repeats. Check share.result by jobId for destination, failures and notices.

创建前确认文件、标题、公开或加密及期限。用返回的句柄浏览和搜索。未指定文件会全部转存，务必先确认。增量转存前检查更新及原保存位置，重复操作需确认。核对最终位置、失败项和提示。

Authenticated clients can browse and search public links without connecting a drive. Use any positive page size. file_count counts this page, fileCount is the share total when known. token_info and share_info contain safe metadata. Creation also accepts positive integer access types and numeric expiry values. Quark validates them. Deliver generated passcodes only to the intended user.

For share.updates, show the current page and ask which links to save. Keep passcodes private. For share.update_files, show up to five rows in a table of name, size and type (file_type_zh for Chinese). Continue only on request. When the preview is incomplete, explain that save-all includes unseen items. Report stage, partial results and the final nonempty notice, including pauses. Resume polling a paused task only on request. Check the destination after a timeout or unknown result before any new save.

已通过服务认证的客户端无需绑定网盘即可浏览、搜索公开分享。每页条数可用任意正整数。file_count 为本页数量，fileCount 为已知的分享总数。token_info 和 share_info 提供安全的分享信息。创建时也可填正整数 access 和数值 expiry，由夸克校验。生成的提取码只交给指定用户。

展示更新列表当前页，请用户选择要转存的链接，妥善保管提取码。新增文件用表格展示文件名、大小和类型（file_type_zh），每页最多五项，按需继续。预览不完整时明确说明全部转存包含未列出的项目。报告阶段、部分结果和最终非空提示，暂停时也要展示。按用户要求恢复查询。超时或结果未知时先核实目标目录。
