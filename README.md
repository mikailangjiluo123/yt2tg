# yt2tg-actions

视频网站链接 → yt-dlp 下载 → 上传 Telegram 书架（GitHub Actions 版）。

书架结构：每年一个私有论坛群「**视频仓库 {年}**」，每天一个话题「{月} 月 {日} 日」，文件按完成时间自动归位，caption 格式 `频道 · 标题 · 文件名 [i/n]`。（独立于 pikpak2tg 的「影片仓库」；`SHELF_PREFIX`/`SHELF_DAILY` 可改回按月或换前缀）

## 用法

**方式一：Issue 当面板**

在本仓库任意 Issue 里评论一个（或多个，用空格/换行分隔）视频或播放列表链接，工作流自动运行，完成后回评论报告结果。只有仓库所有者的评论会触发。

**方式二：手动触发**

Actions → yt2tg → Run workflow → 填链接。

## 限制

- 单并发排队执行（同一 Telegram session 不能并发连接）
- 单任务最长 60 分钟，播放列表最多 10 项，单文件不限大小（超过 1.9GB 自动分片成 .p001/.p002… 上传）
- 公开仓库 Actions 分钟数不限；私有仓库每月 2000 分钟

## Secrets

`TG_API_ID`、`TG_API_HASH`、`TG_SESSION`（Telegram StringSession，用 natvps 上 /root/y2tg-login.py 生成）。
