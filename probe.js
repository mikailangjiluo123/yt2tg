'use strict';
// Format probe for the yt2tg panel: reads each URL's real format table with
// yt-dlp -J (no download), then writes a per-video option list into the
// archive gist under probe-latest.json. Audio is always paired at best.
// Env: URLS, GIST_ID, GH_PAT, EXTRA_YTDLP_ARGS (proxy), YTDLP_BIN

const { spawnSync } = require('child_process');
const { siteArgs } = require('./siteArgs');

const GIST_ID = process.env.GIST_ID;
const GH_PAT = process.env.GH_PAT;
const FILE = 'probe-latest.json';
const API = 'https://api.github.com/gists/' + GIST_ID;

function headers() {
  return {
    Authorization: 'Bearer ' + GH_PAT,
    'User-Agent': 'yt2tg-actions',
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };
}

async function writeGistFile(content) {
  const r = await fetch(API, {
    method: 'PATCH',
    headers: headers(),
    body: JSON.stringify({ files: { [FILE]: { content } } }),
  });
  if (!r.ok) throw new Error('gist PATCH ' + r.status + ': ' + (await r.text()).slice(0, 200));
}

function extractUrls(text) {
  const seen = new Set();
  const out = [];
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>"'`\]]+/g)) {
    const u = m[0].replace(/[),.;]+$/, '');
    if (!seen.has(u)) { seen.add(u); out.push(u); }
    if (out.length >= 10) break;
  }
  return out;
}

function codecName(vc) {
  const s = String(vc || '').toLowerCase();
  if (s.startsWith('av01') || s.includes('av1')) return 'AV1';
  if (s.startsWith('vp9') || s.startsWith('vp09')) return 'VP9';
  if (s.startsWith('avc') || s.includes('h264') || s.includes('x264')) return 'H.264';
  if (s.startsWith('hev1') || s.startsWith('hvc1') || s.includes('h265') || s.includes('hevc')) return 'HEVC';
  return s.split('.')[0].toUpperCase() || '未知';
}

function humanSize(bytes) {
  if (!bytes) return null;
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(2) + 'GB' : Math.round(mb) + 'MB';
}

async function probeOne(ytdlpBin, url, extraArgs) {
  const args = ['-J', '--no-warnings', '--no-playlist', '-I', '1', url];
  for (const a of (extraArgs || '').split(/\s+/).filter(Boolean)) args.push(a);
  args.push(...(await siteArgs(url)));
  const r = spawnSync(ytdlpBin || 'yt-dlp', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  if (r.status !== 0 || !r.stdout.trim()) {
    return { url, title: null, error: (r.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 300) || ('yt-dlp 退出 ' + r.status) };
  }
  let j;
  try { j = JSON.parse(r.stdout); } catch (e) { return { url, title: null, error: '解析格式表失败' }; }
  const fmts = (j.formats || []).filter((f) => f && f.vcodec && f.vcodec !== 'none' && f.height);
  if (!fmts.length) return { url, title: j.title || null, error: '该视频没有可用的视频流' };

  // Group by height + vcodec; within a group keep the highest-tbr representative.
  const groups = new Map();
  for (const f of fmts) {
    const key = f.height + '|' + String(f.vcodec).split('.')[0];
    const prev = groups.get(key);
    if (!prev || (f.tbr || 0) > (prev.tbr || 0)) groups.set(key, f);
  }
  const options = [...groups.values()]
    .sort((a, b) => (b.height - a.height) || ((b.tbr || 0) - (a.tbr || 0)))
    .slice(0, 12)
    .map((f) => {
      const vc = String(f.vcodec).split('.')[0];
      const label = f.height + 'p ' + codecName(f.vcodec) +
        (f.fps >= 48 ? ' ' + f.fps + 'fps' : '') +
        ' · ' + (f.ext || '?') +
        (f.filesize || f.filesize_approx ? ' · ~' + humanSize(f.filesize || f.filesize_approx) : '');
      return {
        label,
        height: f.height,
        codec: codecName(f.vcodec),
        ext: f.ext || null,
        sizeMb: f.filesize ? Math.round(f.filesize / (1024 * 1024)) : (f.filesize_approx ? Math.round(f.filesize_approx / (1024 * 1024)) : null),
        // 该档该编码 + 最高音轨；b 兜底保证一定能下
        fmt: 'bv*[height=' + f.height + '][vcodec*=' + vc + ']+ba/b',
      };
    });
  return { url, title: j.title || null, uploader: j.uploader || j.channel || null, duration: j.duration || null, options };
}

async function main() {
  if (!GIST_ID || !GH_PAT) throw new Error('需要 GIST_ID / GH_PAT');
  const urls = extractUrls(process.env.URLS);
  if (!urls.length) throw new Error('没有提取到链接');
  const results = [];
  for (const u of urls) {
    console.log('[probe] ' + u);
    results.push(await probeOne(process.env.YTDLP_BIN, u, process.env.EXTRA_YTDLP_ARGS));
  }
  await writeGistFile(JSON.stringify({ ts: new Date().toISOString(), results }, null, 2));
  for (const r of results) {
    if (r.error) console.log('[probe] FAIL ' + r.url + ' — ' + r.error);
    else console.log('[probe] OK ' + r.url + ' ' + (r.title || '') + ' ' + r.options.length + ' 档');
  }
}

main().catch((e) => { console.error('[probe] 失败: ' + (e && e.message || e)); process.exit(1); });
