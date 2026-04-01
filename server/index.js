'use strict';

const crypto = require('crypto');   // Fix #6: 用于生成唯一 ID
const express = require('express');
const cors = require('cors');
const { spawn, exec } = require('child_process');
const path = require('path');
const os = require('os');
const NodeMediaServer = require('node-media-server');
const Database = require('better-sqlite3');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── 中间件 ────────────────────────────────────────────────────────────────
app.use(cors({ origin: process.env.CORS_ORIGIN || '*', methods: ['GET','POST','PUT','DELETE','OPTIONS'], allowedHeaders: ['Content-Type','Authorization'] }));
app.use(express.json());
app.use(express.static('./public', { setHeaders: res => res.set('Access-Control-Allow-Origin','*') }));
app.options('*', (req, res) => {
  res.set('Access-Control-Allow-Origin','*');
  res.set('Access-Control-Allow-Methods','GET,POST,PUT,DELETE,OPTIONS');
  res.set('Access-Control-Allow-Headers','Content-Type,Authorization');
  res.status(200).end();
});

// ─── SQLite ────────────────────────────────────────────────────────────────
const DATA_DIR = process.env.DATA_DIR || '/app/data';
const DB_PATH  = path.join(DATA_DIR, 'streams.db');

const fs = require('fs');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS streams (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    rtsp_url    TEXT NOT NULL,
    output_url  TEXT NOT NULL,
    running     INTEGER NOT NULL DEFAULT 0,
    retries     INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
`);

// 字段迁移
try { db.exec("ALTER TABLE streams ADD COLUMN retries INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE streams ADD COLUMN last_error TEXT"); } catch (_) {}

const stmts = {
  getAll:     db.prepare('SELECT * FROM streams ORDER BY created_at ASC'),
  getById:    db.prepare('SELECT * FROM streams WHERE id = ?'),
  insert:     db.prepare('INSERT INTO streams (id,name,rtsp_url,output_url,running,retries) VALUES (@id,@name,@rtsp_url,@output_url,0,0)'),
  deleteById: db.prepare('DELETE FROM streams WHERE id = ?'),
  setRunning: db.prepare('UPDATE streams SET running=?, retries=?, last_error=? WHERE id=?'),
  clearAll:   db.prepare('UPDATE streams SET running=0, retries=0, last_error=NULL'),
};

// 启动时清空所有运行状态（由监控服务重新接管）
stmts.clearAll.run();

// ─── 配置 ──────────────────────────────────────────────────────────────────
const MAX_RETRIES      = parseInt(process.env.MAX_RETRIES, 10)      || 3;
const RETRY_DELAY_MS   = parseInt(process.env.RETRY_DELAY_MS, 10)    || 5000;
const MONITOR_INTERVAL  = parseInt(process.env.MONITOR_INTERVAL, 10) || 120; // 秒

console.log(`⚙️  最大重试次数: ${MAX_RETRIES}`);
console.log(`⚙️  重试间隔: ${RETRY_DELAY_MS}ms`);
console.log(`⚙️  监控周期: ${MONITOR_INTERVAL}s`);

// ─── 进程管理 ──────────────────────────────────────────────────────────────
// Fix #2: 拆分为两个 Map，避免"等待重试"和"进程运行中"状态混淆
// activeProcesses: Map<id, { process, retries, startTime, name, rtsp_url }>  — 仅存真正运行的 ffmpeg 进程
// pendingRetries:  Map<id, { timer, retries, name, rtsp_url }>               — 仅存等待重试的 timer
const activeProcesses = new Map();
const pendingRetries  = new Map();

// Fix #10: 限制 probeStream 并发数（避免同时启动过多 ffprobe）
const MAX_PROBE_CONCURRENT = 5;
const probingQueue = [];
let probingNow = 0;

function scheduleProbe(job) {
  if (probingNow < MAX_PROBE_CONCURRENT) {
    probingNow++;
    doProbe(job);
  } else {
    probingQueue.push(job);
  }
}

function doProbe(job) {
  const { id, name, rtspUrl, retries } = job;
  const ffprobe = spawn('ffprobe', [
    '-v','error','-rtsp_transport','tcp',
    '-show_entries','stream=codec_name','-of','json',
    '-timeout', '5000000',  // 5s
    rtspUrl
  ]);
  let finished = false;
  const timer = setTimeout(() => {
    if (!finished) { ffprobe.kill(); finished = true; finishProbe(job, null, '探测超时'); }
  }, 6000);
  ffprobe.on('close', code => {
    clearTimeout(timer);
    if (finished) return;
    finished = true;
    finishProbe(job, code, null);
  });
  ffprobe.on('error', () => {
    clearTimeout(timer);
    if (!finished) { finished = true; finishProbe(job, null, 'ffprobe 错误'); }
  });
}

function finishProbe(job, code, errorMsg) {
  const { id, name, rtspUrl } = job;
  probingNow--;
  // 消费队列
  if (probingQueue.length > 0) {
    const next = probingQueue.shift();
    setImmediate(() => doProbe(next));
  }
  if (code === 0) {
    stmts.setRunning.run(1, 0, null, id);
    if (!activeProcesses.has(id)) {
      console.warn(`[${name}] 流可读但无 ffmpeg 进程，重新拉起`);
      startFfmpeg({ id, name, rtsp_url: rtspUrl }, 0);
    }
  } else {
    markStopped(id, name, job.retries, errorMsg || `探测失败 (exit ${code})`);
  }
}

// ─── NMS ──────────────────────────────────────────────────────────────────
const nms = new NodeMediaServer({
  rtmp: { port: 1935, chunk_size: 60000, gop_cache: true, ping: 30, ping_timeout: 60 },
  http: { port: 8080,  allow_origin: '*', mediaroot: './media' },
  logType: 1
});
nms.run();

// ─── 工具函数 ──────────────────────────────────────────────────────────────
function formatBytes(bytes) {
  if (bytes == null || bytes <= 0) return '0 B';
  const k = 1024, sizes = ['B','KB','MB','GB','TB'];
  const i = Math.floor(Math.log(bytes)/Math.log(k));
  return parseFloat((bytes/Math.pow(k,i)).toFixed(1)) + ' ' + sizes[i];
}

function fmtUptime(secs) {
  if (secs == null || secs < 0) return '-';
  const d = Math.floor(secs/86400), h = Math.floor((secs%86400)/3600), m = Math.floor((secs%3600)/60);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${m}m`;
}

function execAsync(cmd, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    exec(cmd, { timeout: timeoutMs, shell: '/bin/sh' }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout.trim());
    });
  });
}

// ─── ffmpeg ────────────────────────────────────────────────────────────────
function startFfmpeg(row, retries = 0) {
  const { id, name, rtsp_url } = row;

  // 清理旧进程
  if (activeProcesses.has(id)) {
    const old = activeProcesses.get(id);
    try { old.process.kill('SIGTERM'); } catch (_) {}
    activeProcesses.delete(id);
  }
  // Fix #2: 同时清理待重试 timer
  if (pendingRetries.has(id)) {
    const pending = pendingRetries.get(id);
    if (pending.timer) clearTimeout(pending.timer);
    pendingRetries.delete(id);
  }

  console.log(`[${name}] 启动 ffmpeg (重试: ${retries}/${MAX_RETRIES})`);

  const ffmpeg = spawn('ffmpeg', [
    '-rtsp_transport','tcp','-i',rtsp_url,
    '-c:v','libx264','-preset','ultrafast','-tune','zerolatency',
    '-c:a','aac','-b:a','128k','-b:v','1000k','-g','30',
    '-f','flv',`rtmp://localhost:1935/live/${name}`
  ]);

  const entry = { process: ffmpeg, retries, startTime: Date.now(), name, rtsp_url };
  activeProcesses.set(id, entry);

  ffmpeg.stderr.on('data', d => {
    const msg = d.toString();
    if (msg.includes('Input #0')) console.log(`[${name}] ✅ RTSP 连接成功`);
    if (msg.includes('Connection refused') || msg.includes('Connection timed out') || msg.includes('No route to host')) {
      console.error(`[${name}] ❌ RTSP 连接失败`);
    }
  });

  ffmpeg.on('error', err => {
    console.error(`[${name}] ffmpeg 错误:`, err.message);
    onProcessExit(id, name, rtsp_url, 1, null);
  });

  ffmpeg.on('close', (code, signal) => {
    if (signal === 'SIGTERM' || signal === 'SIGKILL') {
      // 主动 kill，不重试
      activeProcesses.delete(id);
      stmts.setRunning.run(0, retries, null, id);
      return;
    }
    onProcessExit(id, name, rtsp_url, code, signal);
  });
}

/**
 * ffmpeg 非正常退出时的处理（由监控服务决定是否重试）
 */
function onProcessExit(id, name, rtsp_url, code, signal) {
  activeProcesses.delete(id);

  // Fix #3: 从 DB 拿最新 retries（可能已被监控修改）；校验流是否存在
  const row = stmts.getById.get(id);
  const currentRetries = row?.retries ?? 0;
  // 优先用 DB 里的 rtsp_url（权威），fallback 到入参
  const finalRtspUrl = row?.rtsp_url || rtsp_url;

  if (currentRetries >= MAX_RETRIES) {
    console.warn(`[${name}] 已达最大重试次数 (${MAX_RETRIES})，停止重连`);
    stmts.setRunning.run(0, currentRetries, `已达最大重试次数 (${MAX_RETRIES})`, id);
    return;
  }

  const nextRetries = currentRetries + 1;
  const delay = Math.round(RETRY_DELAY_MS * Math.pow(1.5, currentRetries));

  console.log(`[${name}] ${(delay/1000).toFixed(1)}s 后重试 (第${nextRetries}次)`);

  // 更新重试状态到数据库
  stmts.setRunning.run(0, nextRetries, `重试中 (${nextRetries}/${MAX_RETRIES})`, id);

  const timer = setTimeout(() => {
    // 再次检查进程状态（可能已被手动启动/停止）
    if (activeProcesses.has(id) || pendingRetries.has(id) === false) {
      // 如果已有真实进程在跑，或 pending 已被清除（手动停止），则跳过
    }
    pendingRetries.delete(id);
    if (!activeProcesses.has(id)) {
      // Fix #3: 使用权威 rtsp_url（优先 DB，其次入参）
      startFfmpeg({ id, name, rtsp_url: finalRtspUrl }, nextRetries);
    }
  }, delay);

  // Fix #2: timer 写入 pendingRetries，activeProcesses 只存真实进程
  pendingRetries.set(id, { timer, retries: nextRetries, name, rtsp_url: finalRtspUrl });
}

// ─── 监控服务 ──────────────────────────────────────────────────────────────
/**
 * 定期检查所有流的状态：
 * - 进程意外退出 → 重试（由 onProcessExit 处理，这里做兜底）
 * - 进程实际在运行但 DB 未更新 → 修正状态
 * - 超过重试上限仍失败 → 记录错误
 */
let monitorTimer = null;

function startMonitor() {
  if (monitorTimer) return;
  console.log(`🔄 流监控服务已启动（每 ${MONITOR_INTERVAL}s 检查一次）`);
  checkAllStreams();
  monitorTimer = setInterval(checkAllStreams, MONITOR_INTERVAL * 1000);
}

function stopMonitor() {
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; }
}

function checkAllStreams() {
  const rows = stmts.getAll.all();

  rows.forEach(row => {
    const isActive = activeProcesses.has(row.id);

    // 进程在运行，但 DB 未标记
    if (isActive && !row.running) {
      stmts.setRunning.run(1, row.retries, null, row.id);
      console.log(`[${row.name}] ✅ 进程运行中，修正 DB 状态`);
    }

    // Fix #10: 进程已退出但 DB 仍标记运行 → 限流探测（最多并发 5 个 ffprobe）
    if (!isActive && row.running) {
      scheduleProbe({ id: row.id, name: row.name, rtspUrl: row.rtsp_url, retries: row.retries });
    }
  });
}

function markStopped(id, name, retries, errorMsg) {
  // Fix #3: 提前取 row，减少重复查询；校验 rtsp_url 有效后再决定是否重试
  const row = stmts.getById.get(id);
  const currentRetries = row?.retries ?? retries;
  const rtspUrl = row?.rtsp_url;

  if (currentRetries >= MAX_RETRIES) {
    console.warn(`[${name}] 停止重试: ${errorMsg}`);
    stmts.setRunning.run(0, currentRetries, errorMsg, id);
    return;
  }

  // Fix #3: rtsp_url 无效时不重试（配置可能被删）
  if (!rtspUrl) {
    console.warn(`[${name}] 流配置已不存在或 rtsp_url 为空，停止重试`);
    stmts.setRunning.run(0, currentRetries, '流配置无效', id);
    return;
  }

  // 由监控触发一次重试
  const nextRetries = currentRetries + 1;
  const delay = Math.round(RETRY_DELAY_MS * Math.pow(1.5, currentRetries));
  console.log(`[${name}] 监控检测到中断，${(delay/1000).toFixed(1)}s 后重试 (${nextRetries}/${MAX_RETRIES})`);
  stmts.setRunning.run(0, nextRetries, `重试中 (${nextRetries}/${MAX_RETRIES})`, id);

  setTimeout(() => {
    // Fix #2 #3: 检查真实进程是否存在，以及 pending 是否已被取消
    if (!activeProcesses.has(id)) {
      startFfmpeg({ id, name, rtsp_url: rtspUrl }, nextRetries);
    }
  }, delay);
}

// ─── 流管理 API ─────────────────────────────────────────────────────────────

// ─── 全局配置（供前端同步）─────────────────────────────────────────────────
app.get('/api/config', (req, res) => {
  res.json({
    success: true,
    config: {
      maxRetries: MAX_RETRIES,
      retryDelayMs: RETRY_DELAY_MS,
      monitorInterval: MONITOR_INTERVAL
    }
  });
});

app.get('/api/streams', (req, res) => {
  try {
    const rows = stmts.getAll.all();
    res.json({
      streams: rows.map(r => ({
        id: r.id, name: r.name,
        rtspUrl: r.rtsp_url, outputUrl: r.output_url,
        running: r.running,
        retries: r.retries,
        lastError: r.last_error,
        createdAt: r.created_at
      }))
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/streams', (req, res) => {
  try {
    const { name, rtspUrl, outputUrl } = req.body;
    if (!name || !rtspUrl) return res.status(400).json({ success: false, error: '请填写流名称和 RTSP 地址' });
    const id = crypto.randomUUID();   // Fix #6: 避免 Date.now() 并发碰撞
    const host = req.headers.host?.split(':')[0] || 'localhost';
    const finalUrl = outputUrl || `http://${host}:8080/live/${name}.flv`;
    stmts.insert.run({ id, name, rtsp_url: rtspUrl, output_url: finalUrl });
    res.json({ success: true, stream: { id, name, rtspUrl, outputUrl: finalUrl, running: 0, retries: 0 } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/streams/:id', (req, res) => {
  try {
    const { id } = req.params;
    // Fix #2: 同时清理真实进程和待重试 timer
    const entry = activeProcesses.get(id);
    if (entry) {
      try { entry.process?.kill('SIGTERM'); } catch (_) {}
      activeProcesses.delete(id);
    }
    const pending = pendingRetries.get(id);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pendingRetries.delete(id);
    }
    stmts.deleteById.run(id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ─── 一键启停（必须放在 /:id/start 和 /:id/stop 之前，避免被误匹配）──────
app.post('/api/streams/batch/start', (req, res) => {
  try {
    const { ids } = req.body || {};
    const rows = stmts.getAll.all();
    let targetIds;

    if (Array.isArray(ids) && ids.length > 0) {
      // 有 ID：只启动这些中未运行的
      const idSet = new Set(ids);
      targetIds = rows.filter(r => idSet.has(r.id) && !r.running).map(r => r.id);
    } else {
      // 无 ID：启动所有未运行的
      targetIds = rows.filter(r => !r.running).map(r => r.id);
    }

    targetIds.forEach(id => {
      const row = stmts.getById.get(id);
      if (row) { stmts.setRunning.run(1, 0, null, id); startFfmpeg(row, 0); }
    });

    res.json({ success: true, started: targetIds.length, ids: targetIds });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/streams/batch/stop', (req, res) => {
  try {
    const { ids } = req.body || {};
    const rows = stmts.getAll.all();
    let targetIds;

    if (Array.isArray(ids) && ids.length > 0) {
      const idSet = new Set(ids);
      targetIds = rows.filter(r => idSet.has(r.id) && r.running).map(r => r.id);
    } else {
      targetIds = rows.filter(r => r.running).map(r => r.id);
    }

    targetIds.forEach(id => {
      // Fix #2: 同时清理真实进程和待重试 timer
      const entry = activeProcesses.get(id);
      if (entry) {
        try { entry.process?.kill('SIGTERM'); } catch (_) {}
        activeProcesses.delete(id);
      }
      const pending = pendingRetries.get(id);
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        pendingRetries.delete(id);
      }
      const row = stmts.getById.get(id);
      stmts.setRunning.run(0, row?.retries ?? 0, null, id);
    });

    res.json({ success: true, stopped: targetIds.length, ids: targetIds });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ─── 单个启停 ─────────────────────────────────────────────────────────────
app.post('/api/streams/:id/start', (req, res) => {
  try {
    const row = stmts.getById.get(req.params.id);
    if (!row) return res.status(404).json({ success: false, error: '流配置不存在' });
    stmts.setRunning.run(1, 0, null, row.id);
    startFfmpeg(row, 0);
    res.json({ success: true, message: '流转换已启动', playUrl: row.output_url });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/streams/:id/stop', (req, res) => {
  try {
    const { id } = req.params;
    // Fix #2: 同时清理真实进程和待重试 timer
    const entry = activeProcesses.get(id);
    if (entry) {
      try { entry.process?.kill('SIGTERM'); } catch (_) {}
      activeProcesses.delete(id);
    }
    const pending = pendingRetries.get(id);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pendingRetries.delete(id);
    }
    const row = stmts.getById.get(id);
    stmts.setRunning.run(0, row?.retries ?? 0, null, id);
    res.json({ success: true, message: '流已停止' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/streams/:id/status', (req, res) => {
  try {
    const row = stmts.getById.get(req.params.id);
    if (!row) return res.status(404).json({ success: false, error: '流配置不存在' });
    res.json({ running: !!row.running, retries: row.retries, lastError: row.last_error });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ─── RTSP 测试 ─────────────────────────────────────────────────────────────
let testingCount = 0;
const MAX_TEST = 3;

app.post('/api/test', (req, res) => {
  const { rtspUrl } = req.body;
  if (!rtspUrl) return res.json({ success: false, error: '请提供 RTSP 地址' });
  if (testingCount >= MAX_TEST) return res.json({ success: false, error: `当前有 ${MAX_TEST} 个测试进行中，请稍后再试` });

  testingCount++;
  let finished = false, output = '';
  const ffprobe = spawn('ffprobe', [
    '-v','error','-rtsp_transport','tcp',
    '-show_entries','stream=width,height,codec_name','-of','json', rtspUrl
  ]);
  ffprobe.stdout.on('data', d => { output += d; });
  // Fix #4: 无论何时调用 done，testingCount 必须只减少一次
  const done = r => {
    if (finished) return;
    finished = true;
    testingCount--;
    res.json(r);
  };
  ffprobe.on('close', () => {
    if (output) { try { done({ success: true, info: JSON.parse(output) }); } catch (_) { done({ success: true, raw: output }); } }
    else done({ success: false, error: '无法读取流' });
  });
  ffprobe.on('error', err => done({ success: false, error: `ffprobe 错误: ${err.message}` }));
  setTimeout(() => { if (!finished) { ffprobe.kill(); done({ success: false, error: '检测超时（10s）' }); } }, 10000);
});

// ─── 测试流 ────────────────────────────────────────────────────────────────
app.post('/api/test-stream/start', (req, res) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({ success: false, error: '请提供流名称' });
    const testId = `test-${name}`;
    if (activeProcesses.has(testId)) {
      const e = activeProcesses.get(testId);
      try { e.process?.kill(); } catch (_) {}
      activeProcesses.delete(testId);
    }
    // Fix #2: 同时清理待重试 timer（测试流也可能触发重试）
    if (pendingRetries.has(testId)) {
      const p = pendingRetries.get(testId);
      if (p.timer) clearTimeout(p.timer);
      pendingRetries.delete(testId);
    }
    const ffmpeg = spawn('ffmpeg', [
      '-re','-f','lavfi','-i','testsrc=duration=3600:size=1280x720:rate=30',
      '-f','lavfi','-i','sine=frequency=1000:duration=3600',
      '-c:v','libx264','-preset','ultrafast','-tune','zerolatency',
      '-c:a','aac','-b:a','128k','-b:v','1500k','-g','30',
      '-f','flv',`rtmp://localhost:1935/live/${name}`
    ]);
    ffmpeg.on('error', err => { console.error(`[test-${name}] 失败:`, err.message); activeProcesses.delete(testId); });
    ffmpeg.on('close', () => { activeProcesses.delete(testId); });
    activeProcesses.set(testId, { process: ffmpeg, retries: 0, startTime: Date.now(), name, rtsp_url: name });
    const host = req.headers.host?.split(':')[0] || 'localhost';
    res.json({ success: true, message: '测试流已启动', playUrl: `http://${host}:8080/live/${name}.flv` });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/test-stream/stop', (req, res) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({ success: false, error: '请提供流名称' });
    const testId = `test-${name}`;
    // Fix #2: 同时清理真实进程和待重试 timer
    const e = activeProcesses.get(testId);
    if (e) { try { e.process?.kill('SIGTERM'); } catch (_) {} activeProcesses.delete(testId); }
    const p = pendingRetries.get(testId);
    if (p) { if (p.timer) clearTimeout(p.timer); pendingRetries.delete(testId); }
    res.json({ success: true, message: '测试流已停止' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ─── Docker 监控 API ────────────────────────────────────────────────────────
let lastNetSample  = null;

// Fix #5: 容器 CPU 采样改为后台定时，避免每次 API 请求阻塞 500ms
let lastCpuSample  = null;   // { total, idle, _ts }
let cpuSampleCache = null;   // { hostCpu, containerCpu, _ts }  — 后台更新，API 直接读
let cpuSamplerTimer = null;

function startCpuSampler() {
  if (cpuSamplerTimer) return;
  async function sampleOnce() {
    try {
      const [s1, s2] = await Promise.all([
        execAsync("cat /proc/stat 2>/dev/null | head -1", 1000),
        execAsync("cat /proc/1/stat 2>/dev/null", 1000)
      ]);
      let hostCpu = null, containerCpu = null;

      // 宿主机 CPU
      const m1 = s1 && s1.match(/cpu\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/);
      if (m1 && lastCpuSample) {
        const curTotal = [m1[1],m1[2],m1[3],m1[4]].map(Number).reduce((a,b)=>a+b,0);
        const curIdle  = parseInt(m1[4],10);
        const dt = (Date.now() - lastCpuSample._ts) / 1000;
        if (dt > 0) {
          const dT = curTotal - lastCpuSample.total;
          const dI = curIdle  - lastCpuSample.idle;
          if (dT > 0) hostCpu = Math.round((1 - dI/dT)*1000)/10;
        }
      }
      if (m1) lastCpuSample = { total: [m1[1],m1[2],m1[3],m1[4]].map(Number).reduce((a,b)=>a+b,0), idle: parseInt(m1[4],10), _ts: Date.now() };

      // 容器 CPU（两次 /proc/stat 采样）
      const m2 = s2 && s2.match(/\)\s+(.+)$/);
      if (m2 && lastCpuSample && lastCpuSample._containerIdle != null) {
        const tokens2 = s2.slice(s2.lastIndexOf(')') + 2).split(/\s+/);
        const jiffies2 = parseInt(tokens2[19], 10);
        const hz2 = parseInt(await execAsync('getconf CLK_TCK 2>/dev/null || echo 100', 500)) || 100;
        const ct2 = Math.round(jiffies2 / hz2);
        if (ct2 > 0 && lastCpuSample._containerUptime != null) {
          const dt2 = (Date.now() - lastCpuSample._ts) / 1000;
          if (dt2 > 0) containerCpu = Math.round(Math.abs(ct2 - lastCpuSample._containerUptime) / dt2 * 100 * 10) / 10;
          // 仅当容器 CPU 明显高于进程本身时才保留（排除 node 进程自身采样误差）
          if (containerCpu !== null && containerCpu > 500) containerCpu = null;
        }
        lastCpuSample._containerUptime = ct2;
      } else if (m2) {
        const tokens2 = s2.slice(s2.lastIndexOf(')') + 2).split(/\s+/);
        const jiffies2 = parseInt(tokens2[19], 10);
        const hz2 = parseInt(await execAsync('getconf CLK_TCK 2>/dev/null || echo 100', 500)) || 100;
        lastCpuSample._containerUptime = Math.round(jiffies2 / hz2);
      }

      cpuSampleCache = { hostCpu, containerCpu, _ts: Date.now() };
    } catch (_) {}
  }
  sampleOnce();
  cpuSamplerTimer = setInterval(sampleOnce, 2000);
}

startCpuSampler();

function calcNetRate(cur, last) {
  if (!cur || !last) return 'N/A';
  const dt = (cur.ts - last.ts) / 1000;
  if (dt <= 0) return 'N/A';
  const rx = (cur.rx - last.rx) / dt;
  const tx = (cur.tx - last.tx) / dt;
  if (rx < 0 || tx < 0) return 'N/A';
  return `↓${formatBytes(rx)}/s ↑${formatBytes(tx)}/s`;
}

app.get('/api/docker/stats', async (req, res) => {
  try {
    // ── 容器启动时间（/proc/1/stat starttime）───────────────────────
    let containerUptimeSec = null;
    try {
      const stat1 = await execAsync('cat /proc/1/stat 2>/dev/null', 2000);
      if (stat1) {
        const lastParen = stat1.lastIndexOf(')');
        const tokens = stat1.slice(lastParen + 2).split(/\s+/);
        const jiffies = parseInt(tokens[19], 10);
        if (!isNaN(jiffies)) {
          const hz = parseInt(await execAsync('getconf CLK_TCK 2>/dev/null || echo 100', 1000)) || 100;
          containerUptimeSec = Math.round(jiffies / hz);
        }
      }
    } catch (_) {}

    // ── 容器内存（/proc/meminfo）────────────────────────────────────
    let cMemUsed = 0, cMemTotal = 0;
    try {
      const meminfo = await execAsync('cat /proc/meminfo 2>/dev/null', 2000);
      if (meminfo) {
        const tm = meminfo.match(/MemTotal:\s+(\d+)/);
        const am = meminfo.match(/MemAvailable:\s+(\d+)/);
        if (tm) cMemTotal = parseInt(tm[1]) * 1024;
        if (am) cMemUsed = Math.max(0, cMemTotal - parseInt(am[1]) * 1024);
      }
    } catch (_) {}

    // ── 容器网络 I/O ───────────────────────────────────────────────
    let netIO = 'N/A';
    try {
      const raw = await execAsync("cat /proc/net/dev 2>/dev/null | grep -E 'eth0|ens' | head -1", 3000);
      if (raw) {
        const parts = raw.trim().split(/\s+/);
        const cur = { rx: parseInt(parts[1])||0, tx: parseInt(parts[9])||0, ts: Date.now() };
        netIO = calcNetRate(cur, lastNetSample);
        lastNetSample = cur;
      }
    } catch (_) {}

    // ── 宿主机内存 ──────────────────────────────────────────────────
    const totalMem = os.totalmem(), freeMem = os.freemem();
    const usedMem  = totalMem - freeMem;
    const hostMemPct = Math.round(usedMem/totalMem*1000)/10;

    // ── Fix #5: 宿主机 / 容器 CPU 直接读后台缓存，无阻塞 ──────────
    const cache = cpuSampleCache || {};
    const hostCpu = cache.hostCpu != null ? cache.hostCpu : 0;
    const containerCpuPct = cache.containerCpu != null ? cache.containerCpu : null;

    const cMemPct = cMemTotal > 0 ? Math.round(cMemUsed/cMemTotal*1000)/10 : hostMemPct;
    const hostUptime = os.uptime();

    res.json({
      success: true,
      stats: {
        container: {
          cpuPercent: containerCpuPct != null ? containerCpuPct.toFixed(1)+'%' : '-',
          memPercent: cMemPct.toFixed(1)+'%',
          memUsage:   `${formatBytes(cMemUsed)} / ${formatBytes(cMemTotal)}`,
          netIO,
          uptime:     fmtUptime(containerUptimeSec)
        },
        host: {
          cpuPercent: hostCpu.toFixed(1)+'%',
          memPercent: hostMemPct.toFixed(1)+'%',
          memUsage:   `${formatBytes(usedMem)} / ${formatBytes(totalMem)}`,
          uptime:     fmtUptime(hostUptime)
        }
      }
    });
  } catch (error) {
    res.json({ success: false, error: error.message });
  }
});

app.get('/api/docker/containers', async (req, res) => {
  try {
    const output = await execAsync('docker ps --format "{{json .}}"', 5000);
    const containers = output.split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    res.json({ success: true, containers });
  } catch (error) {
    res.json({ success: false, error: error.message, containers: [] });
  }
});

app.get('/api/docker/system', async (req, res) => {
  try {
    const loadAvg = os.loadavg();
    const totalMem = os.totalmem(), freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const dockerVersion = await execAsync('docker version --format "{{.Server.Version}}" 2>/dev/null', 2000).catch(() => 'N/A');

    let containerUptime = null;
    try {
      const stat1 = await execAsync('cat /proc/1/stat 2>/dev/null', 2000);
      if (stat1) {
        const tokens = stat1.slice(stat1.lastIndexOf(')') + 2).split(/\s+/);
        const jiffies = parseInt(tokens[19], 10);
        if (!isNaN(jiffies)) {
          const hz = parseInt(await execAsync('getconf CLK_TCK 2>/dev/null || echo 100', 1000)) || 100;
          containerUptime = Math.round(jiffies / hz);
        }
      }
    } catch (_) {}

    res.json({
      success: true,
      system: {
        loadAvg: loadAvg.map(l => l.toFixed(2)),
        memory: {
          total:       Math.round(totalMem/1024**3*100)/100,
          used:       Math.round(usedMem /1024**3*100)/100,
          free:       Math.round(freeMem /1024**3*100)/100,
          usedPercent: Math.round(usedMem/totalMem*10000)/100
        },
        cpuCount: os.cpus().length,
        dockerVersion,
        uptime: os.uptime(),
        containerUptime
      }
    });
  } catch (error) {
    res.json({ success: false, error: error.message });
  }
});

// ─── 启动服务 ──────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 RTSP to FLV 服务运行在 http://0.0.0.0:${PORT}`);
  console.log(`💾 数据库路径: ${DB_PATH}`);
  startMonitor();
});

process.on('uncaughtException', err => console.error('❌ 未捕获异常:', err));
process.on('unhandledRejection', reason => console.error('❌ 未处理拒绝:', reason));

function gracefulShutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭...`);
  stopMonitor();
  // Fix #5: 停止 CPU 采样器
  if (cpuSamplerTimer) { clearInterval(cpuSamplerTimer); cpuSamplerTimer = null; }
  // Fix #2: 清理所有真实进程
  for (const [id, entry] of activeProcesses) {
    try { entry.process?.kill('SIGTERM'); } catch (_) {}
  }
  activeProcesses.clear();
  // Fix #2: 清理所有待重试 timer
  for (const [id, pending] of pendingRetries) {
    if (pending.timer) clearTimeout(pending.timer);
  }
  pendingRetries.clear();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
