# Shares / 分享

Before share.create confirm the exact files, title, public or passcode access, and expiry (permanent, 1d, 7d, 30d, 60d, 100d or 180d). Quark supplies passcodes. Share only with authorized recipients. Use share.detail with a link or handle, page and optional pdirFid. Search with share.search and reuse the handle. Do not confuse page numbers with cursors.

Confirm selected FIDs and destination before share.save. Omitting FIDs saves everything and requires explicit confirmation. Use share.saved_dir, share.updates and share.update_files before incremental saves. Use share.save_update for all changes to the previous folder. Confirm repeats. Check share.result by jobId for destination, failures and notices.

创建前确认文件、标题、公开或加密及期限。用返回的句柄浏览和搜索。未指定文件会全部转存，务必先确认。增量转存前检查更新及原保存位置，重复操作需确认。核对最终位置、失败项和提示。
