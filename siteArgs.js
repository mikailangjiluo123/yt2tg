'use strict';
// Per-site yt-dlp tweaks. GitHub Actions datacenter IPs hit site-side
// anti-crawler walls that extra args can clear.

const fs = require('fs');
const os = require('os');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isBili(url) {
  return /bilibili\.com|b23\.tv/i.test(String(url || ''));
}

function isYouTube(url) {
  return /youtube\.com|youtu\.be/i.test(String(url || ''));
}

// Anonymous fingerprint cookie file for Bilibili. Its WAF answers datacenter
// IPs with HTTP 412 unless a real buvid3/buvid4 (issued by finger/spi) is
// presented as an actual cookie jar; hand-set Cookie headers are ignored.
let cookieFilePromise = null;

function biliCookieFile() {
  if (!cookieFilePromise) {
    const envCookie = (process.env.BILI_COOKIE || '').trim();
    cookieFilePromise = (envCookie ? Promise.resolve(writeHeaderCookieFile(envCookie, ['.bilibili.com'], 'BILI_COOKIE')) : build())
      .catch((e) => { cookieFilePromise = null; throw e; });
  }
  return cookieFilePromise;
}

// BILI_COOKIE / YT_COOKIE: a raw browser Cookie header ("k=v; k=v") for the
// site. Real-browser cookies clear the WAF/bot challenges that anonymous
// jars can't on datacenter IPs.
function writeHeaderCookieFile(raw, domains, tag) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-')), 'cookies.txt');
  const exp = Math.floor(Date.now() / 1000) + 31536000;
  const pairs = raw.split(';').map((s) => s.trim()).filter(Boolean).map((s) => {
    const i = s.indexOf('=');
    return i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim()] : null;
  }).filter(Boolean);
  if (!pairs.length) throw new Error(tag + ' 不是 k=v; k=v 格式');
  const body = pairs.flatMap(([n, v]) => domains.map((d) => `${d}\tTRUE\t/\tTRUE\t${exp}\t${n}\t${v}`)).join('\n');
  fs.writeFileSync(file, '# Netscape HTTP Cookie File\n' + body + '\n');
  console.log('[siteArgs] ' + tag + ' used, ' + pairs.length + ' cookies: ' + pairs.map((p) => p[0]).join(','));
  return file;
}

function ytCookieFile() {
  const raw = (process.env.YT_COOKIE || '').trim();
  if (!raw) return null;
  return writeHeaderCookieFile(raw, ['.youtube.com', '.youtu.be'], 'YT_COOKIE');
}

async function build() {
  const r = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
  });
  if (!r.ok) throw new Error('spi HTTP ' + r.status);
  const j = await r.json();
  const b3 = j && j.data && j.data.b_3;
  const b4 = j && j.data && j.data.b_4;
  if (!b3) throw new Error('spi 未下发 b_3: ' + JSON.stringify(j).slice(0, 120));

  // Best-effort device fingerprint activation; failure is non-fatal.
  try {
    await fetch('https://api.bilibili.com/x/internal/gaia-gateway/ExClimbWuzhi', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Cookie: 'buvid3=' + b3 + '; buvid4=' + (b4 || '') },
      body: JSON.stringify({ payload: JSON.stringify({ os: 'web', appkey: '1d8b6e7d45233436', third_id: 1, ua: UA }) }),
    });
  } catch (e) {}

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bili-')), 'cookies.txt');
  console.log('[siteArgs] spi OK, cookies written: ' + file + ' buvid3=' + b3.slice(0, 8) + '...');
  const ts = Math.floor(Date.now() / 1000);
  const exp = ts + 31536000;
  const line = (n, v) => `.bilibili.com\tTRUE\t/\tTRUE\t${exp}\t${n}\t${v}`;
  fs.writeFileSync(file, ['# Netscape HTTP Cookie File', line('buvid3', b3), line('buvid4', b4 || ''), line('b_nut', String(ts))].join('\n') + '\n');
  return file;
}

// Extra yt-dlp args for a URL. Async because Bilibili cookies come from an API.
async function siteArgs(url) {
  const s = String(url || '');
  if (isYouTube(s)) {
    const f = ytCookieFile();
    return f ? ['--cookies', f] : [];
  }
  if (!isBili(s)) return [];
  const args = [
    '--add-headers', 'User-Agent: ' + UA,
    '--add-headers', 'Referer: https://www.bilibili.com/',
  ];
  const cookieFile = await biliCookieFile().catch((e) => { console.log('[siteArgs] spi failed: ' + (e && e.message || e)); return null; });
  if (cookieFile) args.push('--cookies', cookieFile);
  else {
    // spi unavailable: anonymous buvid3 fallback is weak but better than nothing.
    const anon = require('crypto').randomBytes(16).toString('hex').toUpperCase();
    args.push('--add-headers', 'Cookie: buvid3=' + anon);
  }
  return args;
}

module.exports = { isBili, isYouTube, siteArgs, biliCookieFile, ytCookieFile, UA };
