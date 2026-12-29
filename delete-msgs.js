'use strict';
// Delete uploaded messages from the Telegram shelves, then drop them from the gist archive.
// Reads yt2tg-delete-payload.json: { items: [{ chatId, msgIds: [..] }] }
// Env: TG_API_ID, TG_API_HASH, TG_SESSION, GIST_ID, GH_PAT

const fs = require('fs');
const config = require('./config');
const { TgUploader } = require('./tg');

async function main() {
  const payload = JSON.parse(fs.readFileSync('yt2tg-delete-payload.json', 'utf8'));
  const items = (payload.items || []).filter((i) => i.chatId && (i.msgIds || []).length);
  if (!items.length) { console.log('[delete] 没有要删除的条目'); return; }

  const tg = new TgUploader(config);
  await tg.start();
  let n = 0;
  for (const it of items) {
    try {
      await tg.deleteMessages(it.chatId, it.msgIds);
      n += it.msgIds.length;
      console.log('[delete] chat ' + it.chatId + ' 删除 ' + it.msgIds.length + ' 条消息');
    } catch (e) {
      console.error('[delete] chat ' + it.chatId + ' 失败: ' + (e && e.message || e));
    }
  }
  await tg.stop();
  console.log('[delete] 完成，共 ' + n + ' 条');
}

main().catch((e) => { console.error('[delete] 失败: ' + (e && e.stack || e)); process.exit(1); });
