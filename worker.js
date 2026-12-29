'use strict';
// Job worker: download lane (one yt-dlp at a time) + upload lane (FILE_CONC
// parallel file uploads). For playlists the two lanes overlap: item K uploads
// while item K+1 downloads, which is where the real wall-clock saving is on a
// single small container.
//
// Disk rules mirror pikpak2tg's staging rules, adapted to a quota container:
// before every item, free space must cover MAX_FILE_MB + reserve; while a
// download runs, a watchdog aborts it if the free space crosses the reserve.

const fs = require('fs');
const path = require('path');
const dl = require('./dl');
const { notify } = require('./tg');

function log() {
  console.log.apply(console, ['[worker ' + new Date().toISOString().slice(11, 19) + ']'].concat([].slice.call(arguments)));
}

function id() { return 'j' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

async function diskFreeMb(dir) {
  try {
    const s = await fs.promises.statfs(dir);
    return Math.floor((s.bavail * s.bsize) / (1024 * 1024));
  } catch (e) {
    return null; // unknown -> gate open, watchdog still guards
  }
}

class Worker {
  constructor(cfg, tg, toolsReady) {
    this.cfg = cfg;
    this.tg = tg;
    this.toolsReady = toolsReady || Promise.resolve();
    this.jobs = [];
    this.nextSeq = 1;
    this.statePath = path.join(cfg.dataDir, 'state.json');
    this.running = false;
    this.dlProc = null; // { proc }
    this.uploadQueue = []; // { job, filePath, size, base, idx }
    this.activeUploads = 0;
    this.watchdog = null;
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.mkdirSync(path.join(cfg.dataDir, 'jobs'), { recursive: true });
    this.load();
  }

  // ---- persistence ----

  load() {
    try {
      const s = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      this.nextSeq = s.nextSeq || 1;
      this.jobs = (s.jobs || []).map((j) => ({
        ...j,
        progress: null, cancelFlag: false,
        filesDone: j.filesDone || 0, results: j.results || [],
        items: j.items || [], itemIdx: j.itemIdx || 0,
        uploadedNames: j.uploadedNames || [],
        status: ['downloading', 'uploading', 'resolving'].includes(j.status) ? 'queued' : j.status,
      }));
      log('载入 ' + this.jobs.length + ' 个历史任务');
    } catch (e) {
      this.jobs = [];
    }
  }

  save() {
    const slim = this.jobs.map((j) => ({
      id: j.id, url: j.url, title: j.title, uploader: j.uploader, kind: j.kind,
      status: j.status, error: j.error || null,
      createdAt: j.createdAt, finishedAt: j.finishedAt || null,
      items: j.items, itemIdx: j.itemIdx,
      filesTotal: j.filesTotal, filesDone: j.filesDone,
      dir: j.dir, results: j.results, uploadedNames: j.uploadedNames,
    }));
    const tmp = this.statePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ nextSeq: this.nextSeq, jobs: slim }, null, 1));
    fs.renameSync(tmp, this.statePath);
  }

  // ---- public API (called from web routes) ----

  createJob(url) {
    const job = {
      id: id(), url, title: url, uploader: '', kind: '',
      status: 'queued', error: null,
      createdAt: new Date().toISOString(), finishedAt: null,
      items: [], itemIdx: 0, filesTotal: 0, filesDone: 0,
      progress: null, cancelFlag: false,
      dir: path.join(this.cfg.dataDir, 'jobs', 'next-' + this.nextSeq++),
      results: [], uploadedNames: [],
    };
    this.jobs.unshift(job);
    this.save();
    this.kick();
    return job;
  }

  retry(jobId) {
    const j = this.jobs.find((x) => x.id === jobId);
    if (!j || j.status === 'downloading' || j.status === 'uploading') return false;
    j.status = 'queued';
    j.error = null;
    j.cancelFlag = false;
    j.finishedAt = null;
    // Files already on disk but not uploaded skip the download entirely.
    this.kick();
    this.save();
    return true;
  }

  cancel(jobId) {
    const j = this.jobs.find((x) => x.id === jobId);
    if (!j) return false;
    if (['queued', 'resolving', 'downloading', 'uploading'].includes(j.status)) {
      j.cancelFlag = true;
      if (this.dlProc && this.dlProc.jobId === jobId && this.dlProc.ref && this.dlProc.ref.proc) {
        try { this.dlProc.ref.proc.kill('SIGKILL'); } catch (e) {}
      }
      if (j.status === 'queued') { j.status = 'cancelled'; j.finishedAt = new Date().toISOString(); this.save(); }
    }
    return true;
  }

  remove(jobId) {
    const j = this.jobs.find((x) => x.id === jobId);
    if (!j) return false;
    if (j.status === 'downloading' || j.status === 'uploading') this.cancel(jobId);
    j.status = 'deleted';
    try { fs.rmSync(j.dir, { recursive: true, force: true }); } catch (e) {}
    this.jobs = this.jobs.filter((x) => x.id !== jobId);
    this.save();
    return true;
  }

  summary() {
    return this.jobs.map((j) => ({
      id: j.id, url: j.url, title: j.title, uploader: j.uploader, kind: j.kind,
      status: j.status, error: j.error,
      createdAt: j.createdAt, finishedAt: j.finishedAt,
      filesTotal: j.filesTotal, filesDone: j.filesDone,
      itemIdx: j.itemIdx, itemsTotal: j.items.length,
      progress: j.progress,
      uploaded: (j.results || []).map((r) => ({ name: r.name, parts: r.parts, chatId: r.chatId, topicId: r.topicId, messageIds: r.messageIds })),
    }));
  }

  // ---- main loop ----

  kick() {
    if (this.running) return;
    this.running = true;
    Promise.resolve().then(() => this.run()).catch((e) => log('worker 崩溃(已兜底):', e && e.stack)).finally(() => {
      this.running = false;
      const more = this.jobs.some((j) => j.status === 'queued');
      if (more || this.uploadQueue.length || this.activeUploads) setImmediate(() => this.kick());
    });
  }

  async run() {
    await this.toolsReady;
    this.startWatchdog();
    while (true) {
      const job = this.jobs.find((j) => j.status === 'queued');
      if (!job) break;
      if (job.cancelFlag) { job.status = 'cancelled'; job.finishedAt = new Date().toISOString(); this.save(); continue; }
      try {
        await this.runJob(job);
      } catch (e) {
        if (job.cancelFlag) {
          job.status = 'cancelled';
        } else {
          job.status = 'failed';
          job.error = String(e && e.message || e).slice(0, 500);
          log('任务 ' + job.id + ' 失败: ' + job.error);
          notify(this.cfg, '❌ 下载任务失败: ' + job.title + '\n' + job.error);
        }
        job.finishedAt = new Date().toISOString();
      }
      if (job.cancelFlag && !['done', 'failed', 'cancelled', 'deleted'].includes(job.status)) {
        job.status = 'cancelled';
        job.finishedAt = new Date().toISOString();
      }
      await this.drainUploads();
      this.save();
    }
  }

  async runJob(job) {
    job.dir = path.join(this.cfg.dataDir, 'jobs', job.id);
    fs.mkdirSync(job.dir, { recursive: true });

    // Resume: files on disk that were downloaded but never uploaded go
    // straight to the upload queue instead of being redownloaded.
    this.pendingOnDisk(job);

    if (!job.items.length) {
      job.status = 'resolving';
      job.progress = { stage: 'resolving', pct: 0 };
      this.save();
      log('解析 ' + job.url);
      const info = await dl.resolveUrl(this.cfg, job.url);
      job.kind = info.kind;
      job.title = info.title;
      job.uploader = info.uploader || '';
      job.items = info.items;
      log('解析完成: ' + info.kind + ' ' + info.title + '（' + info.items.length + ' 个条目）');
      this.save();
    }

    job.status = 'downloading';
    const items = job.items.slice(Math.max(0, job.itemIdx));
    for (let i = 0; i < items.length; i++) {
      if (job.cancelFlag) return;
      const item = items[i];
      job.itemIdx = job.items.indexOf(item) + 1;
      job.progress = { stage: 'downloading', pct: 0, item: item.title };
      this.save();

      const gate = await this.diskGate();
      if (!gate.ok) {
        item.error = '磁盘余量不足（剩 ' + gate.freeMb + 'MB，需 ' + gate.needMb + 'MB），跳过该条目';
        log('任务 ' + job.id + ': ' + item.error);
        continue;
      }

      const procRef = {};
      this.dlProc = { jobId: job.id, ref: procRef };
      try {
        const files = await dl.downloadItem(this.cfg, job.dir, item.url, (p) => {
          job.progress = Object.assign({ item: item.title }, p);
          this.save();
        }, procRef);
        for (const f of files) {
          const name = f.split('/').pop();
          if (job.uploadedNames.includes(name)) continue;
          this.uploadQueue.push({
            job, filePath: f, size: fs.statSync(f).size,
            base: (job.uploader ? job.uploader + ' · ' : '') + job.title,
          });
        }
        job.status = 'uploading';
        this.pumpUploads();
      } catch (e) {
        if (job.cancelFlag) return;
        item.error = String(e && e.message || e).slice(0, 300);
        log('任务 ' + job.id + ' 条目下载失败: ' + item.error);
        // too-big rejection from --max-filesize exits nonzero; keep going
      } finally {
        if (this.dlProc && this.dlProc.jobId === job.id) this.dlProc = null;
      }
      this.save();
    }
    job.status = 'uploading';
    this.save();
    await this.drainUploads();
    if (job.cancelFlag) return;
    job.status = job.results.length ? 'done' : 'failed';
    if (job.status === 'failed') job.error = '没有任何文件成功下载或上传';
    job.finishedAt = new Date().toISOString();
    if (job.status === 'done') {
      try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch (e) {}
      notify(this.cfg, '✅ 完成: ' + job.title + '（' + job.results.length + ' 个文件 → Telegram）');
    }
  }

  pendingOnDisk(job) {
    // On retry after a crash: hand every downloaded-but-unuploaded file straight
    // to the upload queue instead of redownloading.
    let names = [];
    try { names = fs.readdirSync(job.dir); } catch (e) { return; }
    const fresh = names.filter((n) => !job.uploadedNames.includes(n) &&
      !/\.(part|ytdl|tmp)$/.test(n) && n !== '.ignore');
    for (const n of fresh) {
      const f = path.join(job.dir, n);
      try {
        const st = fs.statSync(f);
        if (!st.isFile() || st.size < 1024) continue;
        this.uploadQueue.push({
          job, filePath: f, size: st.size,
          base: (job.uploader ? job.uploader + ' · ' : '') + job.title,
        });
      } catch (e) {}
    }
    if (fresh.length) log('任务 ' + job.id + ' 恢复: ' + fresh.length + ' 个已下载未上传的文件直接进入上传');
  }

  async diskGate() {
    const cfg = this.cfg;
    const freeMb = await diskFreeMb(cfg.dataDir);
    if (freeMb == null) return { ok: true, freeMb: -1, needMb: cfg.maxFileMb + cfg.diskReserveMb };
    const needMb = cfg.maxFileMb + cfg.diskReserveMb;
    if (freeMb < needMb) return { ok: false, freeMb, needMb };
    return { ok: true, freeMb, needMb };
  }

  startWatchdog() {
    if (this.watchdog) return;
    this.watchdog = setInterval(async () => {
      if (!this.dlProc || !this.dlProc.ref || !this.dlProc.ref.proc) return;
      const freeMb = await diskFreeMb(this.cfg.dataDir);
      if (freeMb != null && freeMb < this.cfg.diskReserveMb) {
        log('磁盘低于保留线 ' + freeMb + 'MB，中止当前下载');
        try { this.dlProc.ref.proc.kill('SIGKILL'); } catch (e) {}
      }
    }, 5000);
  }

  stopWatchdog() {
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
  }

  // ---- upload lane ----

  pumpUploads() {
    while (this.activeUploads < Math.max(1, this.cfg.fileConc) && this.uploadQueue.length) {
      const task = this.uploadQueue.shift();
      this.activeUploads++;
      this.uploadOne(task).catch((e) => {
        log('上传任务异常:', e && e.message);
      }).finally(() => {
        this.activeUploads--;
        this.save();
        this.pumpUploads();
      });
    }
  }

  async uploadOne(task) {
    const { job, filePath } = task;
    if (job.cancelFlag || job.status === 'deleted') return;
    const name = filePath.split('/').pop();
    const sizeMb = task.size / (1024 * 1024);
    try {
      let chatId = job.shelfChatId, topicId = job.shelfTopicId;
      if (!chatId) {
        const lt = new Date();
        const shelf = await this.tg.resolveShelves(
          String(lt.getFullYear()),
          String(lt.getMonth() + 1).padStart(2, '0'),
          String(lt.getDate()).padStart(2, '0'),
        );
        if (!shelf.chatId) throw new Error('没有可用的上传目标');
        job.shelfChatId = chatId = shelf.chatId;
        job.shelfTopicId = topicId = shelf.topicId;
      }

      const parts = Math.max(1, Math.ceil(task.size / (this.cfg.sliceMb * 1024 * 1024)));
      const ids = [];
      for (let idx = 1; idx <= parts; idx++) {
        if (job.cancelFlag || job.status === 'deleted') return;
        job.status = 'uploading';
        job.progress = {
          stage: 'uploading', item: name,
          pct: Math.round(((idx - 1) / parts) * 100),
          part: idx + '/' + parts,
        };
        this.save();

        let uploadPath = filePath;
        if (parts > 1) {
          const start = (idx - 1) * this.cfg.sliceMb * 1024 * 1024;
          const end = Math.min(task.size, idx * this.cfg.sliceMb * 1024 * 1024) - 1;
          uploadPath = filePath + '.p' + String(idx).padStart(3, '0');
          await copyRange(filePath, uploadPath, start, end);
        }
        const partName = parts > 1 ? name + '.p' + String(idx).padStart(3, '0') : name;
        // yt-dlp 的文件名通常已含标题，caption 里不再重复一遍标题
        const titleBase = (job.uploader ? job.uploader + ' · ' : '') + job.title;
        const hasTitle = partName.includes(job.title || '');
        const caption =
          (hasTitle ? titleBase.replace(' · ' + job.title, '') : titleBase) +
          ' · ' + partName +
          ' [' + idx + '/' + parts + '] ' + sizeMb.toFixed(0) + 'MB';
        let lastPush = 0;
        const msgId = await this.tg.sendDocument(uploadPath, caption, chatId, topicId, (pct, rateMb) => {
          const now = Date.now();
          job.progress = {
            stage: 'uploading', item: name,
            pct: Math.round(((idx - 1) / parts + pct / parts) * 100),
            part: idx + '/' + parts,
            speedMb: rateMb,
          };
          if (now - lastPush > 1500) { lastPush = now; this.save(); }
        });
        ids.push(msgId);
        if (uploadPath !== filePath) { try { fs.unlinkSync(uploadPath); } catch (e) {} }
      }

      job.results.push({ name, sizeMb: Math.round(sizeMb), parts, chatId, topicId, messageIds: ids });
      job.uploadedNames.push(name);
      job.filesDone = job.results.length;
      this.save();
      try { fs.unlinkSync(filePath); } catch (e) {}
      log('已上传 ' + name + '（' + parts + ' 个分片）');
    } catch (e) {
      if (job.cancelFlag) return;
      job.error = ('上传 ' + name + ' 失败: ' + String(e && e.message || e)).slice(0, 500);
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      log('任务 ' + job.id + ' ' + job.error);
      notify(this.cfg, '❌ 上传失败: ' + name + '\n' + job.error);
    }
  }

  async drainUploads() {
    while (this.uploadQueue.length || this.activeUploads) {
      this.pumpUploads();
      await sleep(300);
    }
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function copyRange(src, dest, start, end) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    fs.createReadStream(src, { start, end })
      .on('error', reject)
      .pipe(out)
      .on('error', reject)
      .on('finish', resolve);
  });
}

module.exports = { Worker };
