'use strict';
// Download leg: yt-dlp binary lifecycle + job downloads.
// yt-dlp is fetched once from GitHub Releases into the cache dir (the MWS
// runner itself downloads binaries, so exec of a downloaded binary is the
// pattern the platform already supports). ffmpeg is optional; without it
// YouTube quality caps at pre-merged formats.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { siteArgs } = require('./siteArgs');

const YTDLP_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';
// ffmpeg-static ships a single static binary per platform tag.
const FFMPEG_URL = 'https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-linux-x64';

function log() {
  console.log.apply(console, ['[dl ' + new Date().toISOString().slice(11, 19) + ']'].concat([].slice.call(arguments)));
}

async function fetchTo(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error('下载失败 HTTP ' + res.status + ' ' + url);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.promises.writeFile(dest, buf, { mode: 0o755 });
  return buf.length;
}

let ytdlpPath = null;
let ffmpegPath = null;
let ensuring = null;

async function ensureTools(cfg) {
  if (ensuring) return ensuring;
  ensuring = (async () => {
    fs.mkdirSync(cfg.cacheDir, { recursive: true });
    const ytdlp = cfg.ytdlpBin || path.join(cfg.cacheDir, 'yt-dlp');
    if (!cfg.ytdlpBin) {
      let ok = false;
      try {
        const r = await runProc(ytdlp, ['--version'], 30000);
        ok = r.code === 0;
      } catch (e) { ok = false; }
      if (!ok) {
        log('下载 yt-dlp ...');
        await fetchTo(YTDLP_URL, ytdlp);
        const v = await runProc(ytdlp, ['--version'], 30000);
        if (v.code !== 0) throw new Error('yt-dlp 下载后无法执行（' + (v.stderr || '').slice(0, 200) + '）——平台可能禁止执行下载的二进制');
        log('yt-dlp ' + v.stdout.trim() + ' 就绪');
      }
    }
    ytdlpPath = ytdlp;

    let ffOk = false;
    if (cfg.fetchFfmpeg || cfg.ffmpegBin) {
      const ff = cfg.ffmpegBin || path.join(cfg.cacheDir, 'ffmpeg');
      if (cfg.ffmpegBin) {
        try {
          const r = await runProc(ff, ['-version'], 30000);
          ffOk = r.code === 0;
        } catch (e) { ffOk = false; }
        if (!ffOk) log('指定的 ffmpeg 不可用: ' + ff);
      } else {
        try {
          const r = await runProc(ff, ['-version'], 30000);
          ffOk = r.code === 0;
        } catch (e) { ffOk = false; }
        if (!ffOk) {
          log('下载 ffmpeg ...');
          try {
            await fetchTo(FFMPEG_URL, ff);
            const r = await runProc(ff, ['-version'], 30000);
            ffOk = r.code === 0;
          } catch (e) {
            log('ffmpeg 获取失败（继续，画质上限降低）: ' + e.message);
          }
        }
      }
      ffmpegPath = ffOk ? ff : null;
    }
    return { ytdlp: ytdlpPath, ffmpeg: ffmpegPath };
  })();
  try { return await ensuring; } finally { ensuring = null; }
}

function runProc(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    let p;
    try {
      p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: String(e.message) });
    }
    const t = timeoutMs ? setTimeout(() => { try { p.kill('SIGKILL'); } catch (x) {} }, timeoutMs) : null;
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { if (done) return; done = true; if (t) clearTimeout(t); resolve({ code: -1, stdout: out, stderr: String(e.message) }); });
    p.on('close', (code) => { if (done) return; done = true; if (t) clearTimeout(t); resolve({ code: code == null ? -1 : code, stdout: out, stderr: err }); });
  });
}

// Resolve a URL with yt-dlp -J. Playlists come back flat (cheap listing).
function requireYtdlp() {
  if (!ytdlpPath) throw new Error('yt-dlp 尚未就绪（ensureTools 未完成）');
  return ytdlpPath;
}

async function resolveUrl(cfg, url) {
  const ytdlp = requireYtdlp();
  const args = ['-J', '--no-warnings', '--flat-playlist', '--playlist-items', '1-' + cfg.maxPlaylistItems];
  if (cfg.extraYtdlpArgs) args.push(...cfg.extraYtdlpArgs.split(/\s+/).filter(Boolean));
  args.push(...(await siteArgs(url)));
  args.push(url);
  const r = await runProc(ytdlp, args, 120000);
  if (r.code !== 0 || !r.stdout.trim()) {
    throw new Error('解析失败: ' + (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' | ').slice(0, 300));
  }
  let info;
  try { info = JSON.parse(r.stdout); } catch (e) { throw new Error('解析输出不是 JSON: ' + e.message); }
  if (info._type === 'playlist' && Array.isArray(info.entries)) {
    const items = info.entries.filter(Boolean).map((e) => ({
      url: e.url || e.webpage_url || e.id,
      title: e.title || e.id || '(无标题)',
      playlistIndex: e.playlist_index || 0,
    }));
    if (!items.length) throw new Error('播放列表为空');
    return {
      kind: 'playlist',
      title: info.title || '播放列表',
      uploader: info.uploader || info.channel || '',
      items,
    };
  }
  return {
    kind: 'single',
    title: info.title || url,
    uploader: info.uploader || info.channel || '',
    items: [{ url, title: info.title || url, playlistIndex: 1 }],
  };
}

// Download one item. Emits progress via onProgress({pct, speed, eta}).
// Resolves with the list of finished media file paths.
async function downloadItem(cfg, jobDir, url, onProgress, procRef) {
  const siteExtra = await siteArgs(url);
  return new Promise((resolve, reject) => {
    fs.mkdirSync(jobDir, { recursive: true });
    const args = [
      '-f', cfg.ytdlpFormat,
      '--concurrent-fragments', String(cfg.concurrentFragments),
      '--newline', '--progress',
      '--no-mtime', '--no-warnings',
      ...(cfg.maxFileMb > 0 ? ['--max-filesize', cfg.maxFileMb + 'm'] : []),
      '--no-playlist',
      '--print', 'after_move:filepath',
      '-P', jobDir,
      '-o', '%(title).100s [%(id)s].%(ext)s',
    ];
    if (ffmpegPath) {
      args.push('--ffmpeg-location', ffmpegPath);
    }
    if (cfg.extraYtdlpArgs) args.push(...cfg.extraYtdlpArgs.split(/\s+/).filter(Boolean));
    args.push(...siteExtra);
    args.push(url);

    const p = spawn(requireYtdlp(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    if (procRef) procRef.proc = p;
    const files = [];
    let stderrTail = '';
    let outTail = '';
    let lastEmit = 0;
    let finalLine = '';

    const handleLine = (line) => {
      finalLine = line;
      const m = /^\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+)(KiB|MiB|GiB)(?:\s+at\s+([\d.]+)(KiB|MiB|GiB)\/s)?(?:\s+ETA\s+([\d:]{3,8}))?/.exec(line);
      if (m && onProgress) {
        const unit = { KiB: 1 / 1024, MiB: 1, GiB: 1024 };
        const now = Date.now();
        if (now - lastEmit > 800) {
          lastEmit = now;
          onProgress({
            pct: parseFloat(m[1]),
            sizeMb: parseFloat(m[2]) * unit[m[3]],
            speedMb: m[4] ? parseFloat(m[4]) * unit[m[5]] : 0,
            eta: m[6] || '',
            stage: 'downloading',
          });
        }
        return;
      }
      if (/^\[(Merger|Fixup|Muxing|VideoConvertor)/.test(line) && onProgress) {
        onProgress({ stage: 'processing', pct: 100 });
        return;
      }
      const fp = line.trim();
      if (fp && !fp.startsWith('[') && !fp.startsWith('ERROR') && fs.existsSync(fp)) {
        files.push(fp);
      } else if (fp && !fp.startsWith('[') && !fs.existsSync(fp)) {
        outTail = (outTail + fp + " | ").slice(-400);
      }
    };

    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, i).replace(/\r[^\n]*/, '').trimEnd());
        buf = buf.slice(i + 1);
      }
    });
    p.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000);
    });
    p.on('error', (e) => reject(new Error('yt-dlp 启动失败: ' + e.message)));
    p.on('close', (code) => {
      if (code === 0) {
        if (!files.length) {
          reject(new Error('yt-dlp 正常退出但没有产出文件' +
            (stderrTail ? '：' + stderrTail.trim().split('\n').slice(-3).join(' | ').slice(0, 300) : '')));
          return;
        }
        if (onProgress) onProgress({ stage: 'downloaded', pct: 100 });
        resolve(files);
      } else {
        const msg = (stderrTail || finalLine || '').trim().split('\n').slice(-3).join(' | ').slice(0, 300);
        reject(new Error('yt-dlp 退出码 ' + code + (msg ? ': ' + msg : '')));
      }
    });
  });
}

module.exports = { ensureTools, resolveUrl, downloadItem, getPaths: () => ({ ytdlp: ytdlpPath, ffmpeg: ffmpegPath }) };
