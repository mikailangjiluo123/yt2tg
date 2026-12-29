'use strict';
// Archive index helpers, backed by a secret GitHub Gist (archive.json).
// Env: GIST_ID, GH_PAT (PAT with gist scope), ARCHIVE_FILE (default yt2tg-summary.json)
// Modes: node archive.js append   — merge yt2tg-summary.json entries into the gist
//        node archive.js remove   — remove entries listed in yt2tg-delete-payload.json

const fs = require('fs');

const GIST_ID = process.env.GIST_ID;
const GH_PAT = process.env.GH_PAT;
const FILE = 'archive.json';
const API = 'https://api.github.com/gists/' + GIST_ID;

function headers() {
  return {
    Authorization: 'Bearer ' + GH_PAT,
    'User-Agent': 'yt2tg-actions',
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };
}

async function gistJson() {
  const r = await fetch(API, { headers: headers() });
  if (!r.ok) throw new Error('gist GET ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const g = await r.json();
  const raw = g.files && g.files[FILE] && g.files[FILE].content;
  try { return JSON.parse(raw || '[]'); } catch (e) { return []; }
}

async function writeGist(entries) {
  const r = await fetch(API, {
    method: 'PATCH',
    headers: headers(),
    body: JSON.stringify({ files: { [FILE]: { content: JSON.stringify(entries, null, 2) } } }),
  });
  if (!r.ok) throw new Error('gist PATCH ' + r.status + ': ' + (await r.text()).slice(0, 200));
}

function entriesFromSummary() {
  const f = process.env.ARCHIVE_FILE || 'yt2tg-summary.json';
  if (!fs.existsSync(f)) return [];
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  const out = [];
  for (const j of s.jobs || []) {
    for (const u of j.uploaded || []) {
      out.push({
        ts: s.date,
        runId: s.runId,
        url: j.url,
        title: j.title || '',
        uploader: j.uploader || '',
        name: u.name,
        sizeMb: u.sizeMb || null,
        parts: u.parts || 1,
        chatId: u.chatId,
        topicId: u.topicId,
        msgIds: u.messageIds || [],
      });
    }
  }
  return out;
}

async function main() {
  const mode = process.argv[2] || 'append';
  if (!GIST_ID || !GH_PAT) throw new Error('需要 GIST_ID / GH_PAT 环境变量');
  if (mode === 'append') {
    const fresh = entriesFromSummary();
    if (!fresh.length) { console.log('[archive] 没有新归档条目'); return; }
    const cur = await gistJson();
    const seen = new Set(cur.map((e) => e.chatId + ':' + (e.msgIds || []).join(',')));
    const add = fresh.filter((e) => !seen.has(e.chatId + ':' + (e.msgIds || []).join(',')));
    await writeGist(add.concat(cur));
    console.log('[archive] 归档 +' + add.length + ' 条（共 ' + (add.length + cur.length) + ' 条）');
  } else if (mode === 'remove') {
    const payload = JSON.parse(fs.readFileSync(process.env.PAYLOAD_FILE || 'yt2tg-delete-payload.json', 'utf8'));
    const kill = new Set();
    for (const it of payload.items || []) for (const id of it.msgIds || []) kill.add(String(it.chatId) + ':' + id);
    const cur = await gistJson();
    const kept = cur.filter((e) => !(e.msgIds || []).some((id) => kill.has(String(e.chatId) + ':' + id)));
    await writeGist(kept);
    console.log('[archive] 归档 -' + (cur.length - kept.length) + ' 条（剩 ' + kept.length + ' 条）');
  } else {
    throw new Error('未知模式 ' + mode);
  }
}

main().catch((e) => { console.error('[archive] 失败: ' + (e && e.message || e)); process.exit(1); });
