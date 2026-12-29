'use strict';
// Telegram leg: MTProto client(s) via gramjs, plus the pikpak2tg shelf logic
// ported from Python (app/shelves.py + app/uploader.py):
//   one private forum group per year ("影片仓库 {year}"),
//   one topic per month ("{year} 年 {month} 月"),
//   files land in the current month's topic with a [i/n] caption.
// Groups/topics are looked up before they are created, so this tool and
// pikpak2tg share the same shelves without duplicating anything.

const fs = require('fs');
const crypto = require('crypto');

const VERSION = 'mws-yt2tg 1.0.0';

function log() {
  console.log.apply(console, ['[tg ' + new Date().toISOString().slice(11, 19) + ']'].concat([].slice.call(arguments)));
}

// Bot API notification helper: send-only, never getUpdates, so it cannot
// fight the bot poller of pikpak2tg even when sharing the same bot token.
async function notify(cfg, text) {
  if (!cfg.notifBotToken || !cfg.notifChatId) return;
  try {
    await fetch('https://api.telegram.org/bot' + cfg.notifBotToken + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.notifChatId, text }),
    });
  } catch (e) {
    log('通知发送失败:', e.message);
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

class TgUploader {
  constructor(cfg) {
    this.cfg = cfg;
    this.clients = [];
    this.rr = 0;
    this.ready = false;
    this.shelfCache = { years: {}, months: {} };
  }

  async start() {
    const cfg = this.cfg;
    if (!cfg.apiId || !cfg.apiHash) {
      throw new Error('TG_API_ID / TG_API_HASH 未配置');
    }
    let sessionText = cfg.session;
    if (!sessionText && cfg.sessionFile) {
      try { sessionText = fs.readFileSync(cfg.sessionFile, 'utf8').trim(); } catch (e) { sessionText = ''; }
    }
    if (!sessionText) {
      throw new Error('TG_SESSION 为空：把 tgmedia 容器 config.json 里的 session 值贴进 TG_SESSION，' +
        '或用 login-quick.js 生成一份新 session（见 DEPLOY.md）');
    }

    const { TelegramClient } = require('telegram');
    const { StringSession } = require('telegram/sessions');
    const common = { connectionRetries: 10, autoReconnect: true, useWSS: true };

    // Pool: one client per concurrent file upload (extra clients are cheap
    // connections; they share the session key locally, same as tgmedia's pool).
    for (let i = 0; i < Math.max(1, cfg.fileConc); i++) {
      const c = new TelegramClient(new StringSession(sessionText), cfg.apiId, cfg.apiHash, i ? Object.assign({}, common, { extraRetries: undefined }) : common);
      c.setLogLevel('error');
      await c.connect();
      if (i === 0 && !(await c.isUserAuthorized())) {
        throw new Error('TG_SESSION 无效或已过期（未授权）。重新生成 session 后再启动。');
      }
      this.clients.push(c);
    }
    this.ready = true;
    const me = await this.clients[0].getMe();
    log('已连接 Telegram，账号 ' + (me.username ? '@' + me.username : me.phone || me.id) + '，客户端 x' + this.clients.length);
  }

  pick() {
    const c = this.clients[this.rr % this.clients.length];
    this.rr++;
    return c;
  }

  // ---- shelves (port of pikpak2tg shelves.py) ----

  async _peer(chatId) {
    const c = this.clients[0];
    const bigInt = require('big-integer');
    const id = typeof chatId === 'string' && /^-?\d+$/.test(chatId) ? bigInt(chatId) : chatId;
    let entity = null;
    for (const getter of ['getInputEntity', 'getEntity']) {
      try { entity = await c[getter](id); break; } catch (e) { entity = null; }
    }
    if (!entity) throw new Error('找不到实体 ' + chatId);
    return entity;
  }

  // channels.* 的 TL 参数类型是 InputChannel，显式转换，别依赖 gramjs 自动适配。
  _inputChannel(entity) {
    const { Api } = require('telegram');
    if (!entity) return null;
    if (entity.className === 'Channel') {
      return new Api.InputChannel({ channelId: entity.id, accessHash: entity.accessHash });
    }
    if (entity.className === 'InputPeerChannel') {
      return new Api.InputChannel({ channelId: entity.channelId, accessHash: entity.accessHash });
    }
    return entity;
  }

  async ensureYearGroup(year) {
    const cfg = this.cfg;
    if (this.shelfCache.years[year]) return this.shelfCache.years[year];
    const title = (this.cfg.shelfPrefix || '影片仓库') + ' ' + year;
    const { Api } = require('telegram');
    const c = this.clients[0];

    let chatId = null;
    // Look in existing dialogs first so a lost DB never duplicates a group.
    for await (const d of c.iterDialogs({ limit: 500 })) {
      if (d.name === title && d.isGroup) {
        chatId = String(d.id);
        break;
      }
    }
    if (!chatId) {
      log('创建年度群组 ' + title);
      const res = await c.invoke(new Api.channels.CreateChannel({
        title: title,
        about: '自动归档（每年一个群，按时间分话题）',
        megagroup: true,
      }));
      const chat = (res.chats || []).find((ch) => ch.megagroup || (ch.className === 'Channel' && ch.megagroup));
      if (!chat) throw new Error('创建年度群组失败');
      try {
        await c.invoke(new Api.channels.ToggleForum({ channel: this._inputChannel(chat), enabled: true, tabs: true }));
      } catch (e) {
        log('开启 forum 失败（可手动在群里开启话题）:', e.message);
      }
      chatId = '-100' + String(chat.id);
    }
    this.shelfCache.years[year] = chatId;
    return chatId;
  }

  async ensureMonthTopic(chatId, title) {
    const key = chatId + '|' + title;
    if (this.shelfCache.months[key]) return this.shelfCache.months[key];
    const { Api } = require('telegram');
    const bigInt = require('big-integer');
    const c = this.clients[0];
    const peer = await this._peer(chatId);

    // Reuse an existing topic if Telegram already has one with this name.
    try {
      const res = await c.invoke(new Api.channels.GetForumTopics({
        channel: this._inputChannel(peer), offsetDate: 0, offsetId: 0, offsetTopic: 0, limit: 100,
      }));
      const topics = (res.topics && res.topics.topics) || res.topics || [];
      for (const t of topics) {
        if (t.title === title) {
          this.shelfCache.months[key] = t.id;
          return t.id;
        }
      }
    } catch (e) {
      log('查询已有话题失败 chat=' + chatId + ':', e.message);
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await c.invoke(new Api.channels.CreateForumTopic({
          channel: this._inputChannel(peer),
          title: title.slice(0, 128),
          randomId: bigInt(crypto.randomBytes(6).toString('hex'), 16),
        }));
        for (const u of res.updates || []) {
          if (u.className === 'UpdateNewChannelMessage' && u.message && u.message.id) {
            this.shelfCache.months[key] = u.message.id;
            return u.message.id;
          }
        }
        return null;
      } catch (e) {
        const isForumErr = /FORUM/i.test(String(e.message || ''));
        if (attempt === 0 && isForumErr) {
          log('forum 未开启，自动开启后重试');
          try {
            await c.invoke(new Api.channels.ToggleForum({ channel: this._inputChannel(peer), enabled: true, tabs: true }));
          } catch (x) { log('ToggleForum 失败:', x.message); }
          await sleep(1000);
          continue;
        }
        throw e;
      }
    }
    return null;
  }

  // Resolve (year, month) to {chatId, topicId}; nulls let the caller fall back.
  async resolveShelves(year, month, day) {
    try {
      const chatId = await this.ensureYearGroup(year);
      const topicTitle = (this.cfg.shelfDaily && day)
        ? String(Number(month)) + ' 月 ' + String(Number(day)) + ' 日'
        : year + ' 年 ' + month + ' 月';
      const topicId = await this.ensureMonthTopic(chatId, topicTitle);
      if (topicId) return { chatId, topicId };
    } catch (e) {
      log('书架解析失败（回退到 TG_FALLBACK_TARGET）:', e.message);
    }
    if (this.cfg.fallbackTarget) {
      return { chatId: this.cfg.fallbackTarget, topicId: null };
    }
    return { chatId: null, topicId: null };
  }

  // ---- upload ----

  async sendDocument(filePath, caption, chatId, topicId, onProgress) {
    const cfg = this.cfg;
    const target = chatId || cfg.fallbackTarget;
    if (!target) throw new Error('没有可用的上传目标（书架解析失败且未配置 TG_FALLBACK_TARGET）');
    const name = filePath.split('/').pop();
    let lastError = null;

    // 上传实时测速：gramjs progressCallback(done, total)，算平滑速率
    let progressCb;
    if (onProgress) {
      let lastDone = 0, lastT = Date.now(), rateMb = 0;
      progressCb = (done, total) => {
        const now = Date.now();
        const dt = (now - lastT) / 1000;
        if (dt > 0.4 && done >= lastDone) {
          const inst = ((done - lastDone) / (1024 * 1024)) / dt;
          rateMb = rateMb ? rateMb * 0.6 + inst * 0.4 : inst;
          lastDone = done; lastT = now;
          onProgress(total ? done / total : 0, rateMb);
        }
      };
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const client = this.pick();
      try {
        const msg = await client.sendMessage(target, {
          file: filePath,
          caption: caption,
          forceDocument: true,
          replyTo: topicId || undefined,
          workers: cfg.uploadWorkers,
          supportsStreaming: false,
          progressCallback: progressCb,
        });
        if (msg && msg.id) return msg.id;
        throw new Error('上传返回空 message');
      } catch (e) {
        lastError = e;
        const flood = e && e.seconds ? e.seconds : /FLOOD_WAIT_(\d+)/.exec(String(e.message)) ? Number(RegExp.$1) : 0;
        if (flood > 0 && flood < 900) {
          log('上传被限流 ' + name + '，等待 ' + flood + 's');
          await sleep((flood + 1) * 1000);
          continue;
        }
        log('上传失败 ' + name + ' 第' + (attempt + 1) + '/3次: ' + (e && e.message));
        if (attempt < 2) await sleep(10000 * (attempt + 1));
      }
    }
    throw new Error('上传失败（已重试 3 次）' + name + ': ' + (lastError && lastError.message));
  }

  async deleteMessages(chatId, ids) {
    try {
      await this.clients[0].deleteMessages(chatId, ids, { revoke: true });
      return ids.length;
    } catch (e) {
      log('删除消息失败:', e.message);
      return 0;
    }
  }

  async stop() {
    for (const c of this.clients) { try { await c.disconnect(); } catch (e) {} }
  }
}

module.exports = { TgUploader, notify, VERSION };
