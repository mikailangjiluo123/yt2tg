'use strict';
// mws-yt2tg configuration: every knob comes from platform-side env vars.
// Nothing secret is ever logged; values are only read here once.

const path = require('path');

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}
function str(v, d) {
  const s = String(v == null ? '' : v).trim();
  return s || d;
}
function bool(v, d) {
  if (v == null || String(v).trim() === '') return d;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

const BASE_DIR = __dirname;

const config = {
  // Telegram MTProto (same account/api_id as tgmedia; StringSession text)
  apiId: num(process.env.TG_API_ID, 0),
  apiHash: str(process.env.TG_API_HASH, ''),
  session: str(process.env.TG_SESSION, ''),
  sessionFile: str(process.env.TG_SESSION_FILE, ''),
  // Fallback chat when the year-group/month-topic machinery fails
  fallbackTarget: str(process.env.TG_FALLBACK_TARGET, ''),
  shelfPrefix: str(process.env.SHELF_PREFIX, '影片仓库'),
  shelfDaily: bool(process.env.SHELF_DAILY, false),

  // Web panel
  port: num(process.env.PORT || process.env.SERVER_PORT, 8080),
  host: str(process.env.HOST, '0.0.0.0'),
  adminUser: str(process.env.ADMIN_USER, 'admin'),
  adminPass: str(process.env.ADMIN_PASS, ''),

  // Download / upload tuning
  maxFileMb: num(process.env.MAX_FILE_MB, 400),
  sliceMb: num(process.env.SLICE_MB, 1900),
  diskReserveMb: num(process.env.DISK_RESERVE_MB, 300),
  concurrentFragments: Math.min(16, num(process.env.CONCURRENT_FRAGMENTS, 6)),
  uploadWorkers: Math.min(12, num(process.env.UPLOAD_WORKERS, 5)),
  fileConc: Math.min(4, num(process.env.FILE_CONC, 2)),
  maxPlaylistItems: num(process.env.MAX_PLAYLIST_ITEMS, 30),
  ytdlpFormat: str(process.env.YTDLP_FORMAT, 'bv*+ba/b'),
  ytdlpBin: str(process.env.YTDLP_BIN, ''),
  ffmpegBin: str(process.env.FFMPEG_BIN, ''),
  fetchFfmpeg: bool(process.env.FETCH_FFMPEG, true),
  extraYtdlpArgs: str(process.env.EXTRA_YTDLP_ARGS, ''),

  // Optional Telegram notifications (send-only; never conflicts with other bots)
  notifBotToken: str(process.env.NOTIF_BOT_TOKEN, ''),
  notifChatId: str(process.env.NOTIF_CHAT_ID, ''),

  // Paths
  dataDir: path.resolve(BASE_DIR, str(process.env.DATA_DIR, 'data')),
  cacheDir: path.resolve(BASE_DIR, str(process.env.CACHE_DIR, '.cache')),
};

module.exports = config;
