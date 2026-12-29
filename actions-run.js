'use strict';
// Headless runner for GitHub Actions: takes links from YT2TG_URLS_INPUT
// (workflow_dispatch input or an issue comment body), downloads each with
// yt-dlp and uploads to the Telegram shelves, then writes yt2tg-report.md.
// Same pipeline as the MWS container (dl.js + worker.js + tg.js), no panel.

const fs = require('fs');
const config = require('./config');
const dl = require('./dl');
const { TgUploader, VERSION } = require('./tg');
const { Worker } = require('./worker');

const MAX_URLS = 20;

function log() {
  console.log.apply(console, ['[yt2tg ' + new Date().toISOString().slice(11, 19) + ']'].concat([].slice.call(arguments)));
}

function extractUrls(text) {
  const seen = new Set();
  const out = [];
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>"'`\]]+/g)) {
    const u = m[0].replace(/[),.;]+$/, '');
    if (!seen.has(u)) { seen.add(u); out.push(u); }
    if (out.length >= MAX_URLS) break;
  }
  return out;
}

function waitForJobs(worker) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const t = setInterval(() => {
      const active = worker.jobs.filter((j) => ['queued', 'resolving', 'downloading', 'uploading'].includes(j.status));
      if (!active.length) { clearInterval(t); resolve(); return; }
      if (Date.now() - started > 55 * 60 * 1000) {
        clearInterval(t);
        reject(new Error('55 分钟超时，仍有 ' + active.length + ' 个任务未完成'));
      }
    }, 3000);
  });
}

function report(summary) {
  const lines = ['**yt2tg 运行结果**', ''];
  for (const j of summary) {
    const icon = j.status === 'done' ? '✅' : j.status === 'failed' ? '❌' : '⚠️ ' + j.status;
    lines.push(icon + ' ' + (j.title || j.url) + (j.uploader ? '（' + j.uploader + '）' : ''));
    if (j.uploaded && j.uploaded.length) {
      lines.push('<details><summary>' + j.uploaded.length + ' 个文件已上传</summary>');
      for (const u of j.uploaded) lines.push('- ' + u.name);
      lines.push('</details>');
    }
    if (j.error) lines.push('> 失败原因: ' + j.error);
    lines.push('');
  }
  lines.push('文件已自动归档：' + (process.env.SHELF_PREFIX || '影片仓库') + ' {年} → ' + (process.env.SHELF_DAILY === 'true' ? '{月} 月 {日} 日' : '{年} 年 {月} 月') + ' 话题。');
  return lines.join('\n');
}

async function main() {
  const urls = extractUrls(process.env.YT2TG_URLS_INPUT);
  if (!urls.length) {
    console.error('没有找到任何 http(s) 链接');
    process.exit(2);
  }
  log(VERSION + '，' + urls.length + ' 个链接:');
  for (const u of urls) log('  ' + u);

  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.cacheDir, { recursive: true });

  const tools = await dl.ensureTools(config);
  log('工具就绪: yt-dlp=' + (tools.ytdlp ? 'yes' : 'no') + ' ffmpeg=' + (tools.ffmpeg ? 'yes' : 'no'));

  const tg = new TgUploader(config);
  await tg.start();
  const worker = new Worker(config, tg, Promise.resolve());
  for (const u of urls) worker.createJob(u);
  await waitForJobs(worker);

  const summary = worker.summary();
  fs.writeFileSync('yt2tg-report.md', report(summary));
  fs.writeFileSync('yt2tg-summary.json', JSON.stringify({
    runId: process.env.GITHUB_RUN_ID,
    date: new Date().toISOString(),
    jobs: summary.map((j) => ({
      url: j.url, title: j.title, uploader: j.uploader, status: j.status, error: j.error,
      uploaded: j.uploaded,
    })),
  }, null, 2));
  for (const j of summary) {
    log((j.status === 'done' ? 'OK ' : 'FAIL ') + (j.title || j.url) +
      ' ' + (j.uploaded ? j.uploaded.length : 0) + ' 个文件' + (j.error ? ' — ' + j.error : ''));
  }
  await tg.stop();
  process.exit(summary.some((j) => j.status !== 'done') ? 1 : 0);
}

main().catch((e) => {
  console.error('[yt2tg] 运行失败: ' + (e && e.stack || e));
  fs.writeFileSync('yt2tg-report.md', '**yt2tg 运行失败**: ' + (e && e.message || e) + '\n');
  process.exit(1);
});
