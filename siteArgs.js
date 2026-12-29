'use strict';
// Per-site yt-dlp tweaks. GitHub Actions datacenter IPs hit site-side
// anti-crawler walls that a small header set can clear.
const crypto = require('crypto');

const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function siteArgs(url) {
  const s = String(url || '');
  if (/bilibili\.com|b23\.tv/i.test(s)) {
    // Bilibili answers datacenter IPs with HTTP 412 unless a buvid3 cookie
    // and browser-ish headers are present; an anonymous buvid3 is enough.
    const buvid = crypto.randomBytes(16).toString('hex').toUpperCase();
    return [
      '--add-headers', 'User-Agent: ' + BILI_UA,
      '--add-headers', 'Referer: https://www.bilibili.com/',
      '--add-headers', 'Cookie: buvid3=' + buvid,
    ];
  }
  return [];
}

module.exports = { siteArgs };
