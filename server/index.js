'use strict';

const crypto = require('crypto');   // Fix #6: 用于生成唯一 ID
const express = require('express');
const cors = require('cors');
const { spawn, exec } = require('child_process');
const path = require('path');
const os = require('os');
const NodeMediaServer = require('node-media-server');
const Database = require('better-sqlite3');
const { createStreamMonitor } = require('./stream-monitor');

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
  getAll:     db.prepare('SELECT * FROM streams ORDER BY created_at DESC'),
  getById:    db.prepare('SELECT * FROM streams WHERE id = ?'),
  getByName:  db.prepare('SELECT * FROM streams WHERE name = ?'),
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
const MONITOR_INTERVAL  = parseInt(process.env.MONITOR_INTERVAL, 10) || 10; // 秒
const STREAM_PROGRESS_TIMEOUT_MS = parseInt(process.env.STREAM_PROGRESS_TIMEOUT_MS, 10) || 20000;
const STREAM_STARTUP_GRACE_MS = parseInt(process.env.STREAM_STARTUP_GRACE_MS, 10) || 15000;
const STREAM_PROBE_TIMEOUT_MS = parseInt(process.env.STREAM_PROBE_TIMEOUT_MS, 10) || 6000;

console.log(`⚙️  最大重试次数: ${MAX_RETRIES}`);
console.log(`⚙️  重试间隔: ${RETRY_DELAY_MS}ms`);
console.log(`⚙️  监控周期: ${MONITOR_INTERVAL}s`);
console.log(`⚙️  流监控超时: ${STREAM_PROGRESS_TIMEOUT_MS}ms / 启动宽限 ${STREAM_STARTUP_GRACE_MS}ms`);

const testStreamProcesses = new Map();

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

async function readFirstFile(paths, timeoutMs = 1000) {
  for (const file of paths) {
    try {
      const value = await execAsync(`cat ${file} 2>/dev/null`, timeoutMs);
      if (value) return value.trim();
    } catch (_) {}
  }
  return '';
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function maskStreamUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch (_) {
    return rawUrl.replace(/\/\/([^/@:]+)(?::[^@]*)?@/, '//***:***@');
  }
}

// ─── ffmpeg ────────────────────────────────────────────────────────────────
function startFfmpeg(row, retries = 0) {
  const { id, name, rtsp_url } = row;

  console.log(`[${name}] 启动 ffmpeg (重试: ${retries}/${MAX_RETRIES}) 输入: ${maskStreamUrl(rtsp_url)}`);

  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'info',
    '-rtsp_transport','tcp',
    '-i',rtsp_url,
    '-stats_period','5',
    '-c:v','libx264','-preset','ultrafast','-tune','zerolatency',
    '-c:a','aac','-b:a','128k','-b:v','1000k','-g','30',
    '-f','flv',`rtmp://localhost:1935/live/${name}`
  ]);
  streamMonitor.trackProcess({ id, name, rtspUrl: rtsp_url, process: ffmpeg, retries });
}

const streamMonitor = createStreamMonitor({
  spawn,
  logger: console,
  maxRetries: MAX_RETRIES,
  retryDelayMs: RETRY_DELAY_MS,
  monitorIntervalMs: MONITOR_INTERVAL * 1000,
  startupGraceMs: STREAM_STARTUP_GRACE_MS,
  progressTimeoutMs: STREAM_PROGRESS_TIMEOUT_MS,
  probeTimeoutMs: STREAM_PROBE_TIMEOUT_MS,
  getStreamById: id => stmts.getById.get(id),
  updateState: ({ id, running, retries, lastError }) => {
    stmts.setRunning.run(running, retries, lastError, id);
  },
  restartStream: (row, retries) => startFfmpeg(row, retries)
});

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
    // 验证流名称唯一性
    const existing = stmts.getByName.get(name);
    if (existing) return res.status(400).json({ success: false, error: '流名称已存在' });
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
    streamMonitor.stop(id, { resetState: true, error: null });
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

    if (Array.isArray(ids)) {
      // Fix #13: 检查IDs数组是否为空 - 如果为空则不执行任何操作
      if (ids.length === 0) {
        targetIds = [];
      } else {
        // 只启动这些ID中未运行、未重试中的流
        const idSet = new Set(ids);
        targetIds = rows.filter(r => idSet.has(r.id) && !streamMonitor.isBusy(r.id, r)).map(r => r.id);
      }
    } else {
      // 旧版本兼容：如果没有IDs字段，则不执行操作（而不是启动所有）
      targetIds = [];
    }

    targetIds.forEach(id => {
      const row = stmts.getById.get(id);
      if (row) {
        streamMonitor.prepareStart(id);
        stmts.setRunning.run(1, 0, null, id);
        startFfmpeg(row, 0);
      }
    });

    res.json({ success: true, started: targetIds.length, ids: targetIds });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/streams/batch/stop', (req, res) => {
  try {
    const { ids } = req.body || {};
    const rows = stmts.getAll.all();
    let targetIds;

    if (Array.isArray(ids)) {
      // Fix #13: 检查IDs数组是否为空 - 如果为空则不执行任何操作
      if (ids.length === 0) {
        targetIds = [];
      } else {
        // 关闭这些ID中正在运行或等待重试的流
        const idSet = new Set(ids);
        targetIds = rows.filter(r => idSet.has(r.id) && streamMonitor.isBusy(r.id, r)).map(r => r.id);
      }
    } else {
      // 旧版本兼容：如果没有IDs字段，则不执行操作（而不是关闭所有）
      targetIds = [];
    }

    targetIds.forEach(id => {
      streamMonitor.stop(id, { resetState: true, error: null });
    });

    res.json({ success: true, stopped: targetIds.length, ids: targetIds });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ─── 单个启停 ─────────────────────────────────────────────────────────────
app.post('/api/streams/:id/start', (req, res) => {
  try {
    const row = stmts.getById.get(req.params.id);
    if (!row) return res.status(404).json({ success: false, error: '流配置不存在' });
    if (streamMonitor.isBusy(row.id, row)) {
      return res.json({ success: true, message: '流已在运行或正在重试', playUrl: row.output_url, alreadyRunning: true });
    }
    streamMonitor.prepareStart(row.id);
    stmts.setRunning.run(1, 0, null, row.id);
    startFfmpeg(row, 0);
    res.json({ success: true, message: '流转换已启动', playUrl: row.output_url });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/streams/:id/stop', (req, res) => {
  try {
    const { id } = req.params;
    streamMonitor.stop(id, { resetState: true, error: null });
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
    if (testStreamProcesses.has(testId)) {
      const e = testStreamProcesses.get(testId);
      try { e.process?.kill(); } catch (_) {}
      testStreamProcesses.delete(testId);
    }
    const ffmpeg = spawn('ffmpeg', [
      '-re','-f','lavfi','-i','testsrc=duration=3600:size=1280x720:rate=30',
      '-f','lavfi','-i','sine=frequency=1000:duration=3600',
      '-c:v','libx264','-preset','ultrafast','-tune','zerolatency',
      '-c:a','aac','-b:a','128k','-b:v','1500k','-g','30',
      '-f','flv',`rtmp://localhost:1935/live/${name}`
    ]);
    ffmpeg.on('error', err => { console.error(`[test-${name}] 失败:`, err.message); testStreamProcesses.delete(testId); });
    ffmpeg.on('close', () => { testStreamProcesses.delete(testId); });
    testStreamProcesses.set(testId, { process: ffmpeg, startedAt: Date.now(), name });
    const host = req.headers.host?.split(':')[0] || 'localhost';
    res.json({ success: true, message: '测试流已启动', playUrl: `http://${host}:8080/live/${name}.flv` });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/test-stream/stop', (req, res) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({ success: false, error: '请提供流名称' });
    const testId = `test-${name}`;
    const e = testStreamProcesses.get(testId);
    if (e) { try { e.process?.kill('SIGTERM'); } catch (_) {} testStreamProcesses.delete(testId); }
    res.json({ success: true, message: '测试流已停止' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ─── Docker 监控 API ────────────────────────────────────────────────────────
let lastNetSample  = null;
let cpuSampleCache = null;
let cpuSamplerTimer = null;
let hostCpuSample = null;
let containerCpuSample = null;

async function readContainerCpuUsageNs() {
  const usageUsec = await readFirstFile(['/sys/fs/cgroup/cpu.stat']);
  if (usageUsec) {
    const match = usageUsec.match(/usage_usec\s+(\d+)/);
    if (match) return parseInt(match[1], 10) * 1000;
  }

  const usageNs = await readFirstFile(['/sys/fs/cgroup/cpuacct/cpuacct.usage']);
  if (usageNs) return parseInt(usageNs, 10) || 0;

  return 0;
}

async function readContainerMemoryStats(hostTotalMem) {
  const usageStr = await readFirstFile([
    '/sys/fs/cgroup/memory.current',
    '/sys/fs/cgroup/memory/memory.usage_in_bytes'
  ]);
  const limitStr = await readFirstFile([
    '/sys/fs/cgroup/memory.max',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes'
  ]);

  const used = parseInt(usageStr, 10) || 0;
  let total = parseInt(limitStr, 10) || 0;
  const unlimited = limitStr === 'max' || total <= 0 || total > hostTotalMem * 16;
  if (unlimited) total = hostTotalMem;

  return { used, total };
}

async function readContainerNetSample() {
  const raw = await execAsync("cat /proc/net/dev 2>/dev/null", 3000);
  if (!raw) return null;

  const line = raw.split('\n')
    .slice(2)
    .map(item => item.trim())
    .find(item => item && !item.startsWith('lo:'));

  if (!line) return null;

  const normalized = line.replace(':', ' ').trim().split(/\s+/);
  return {
    rx: parseInt(normalized[1], 10) || 0,
    tx: parseInt(normalized[9], 10) || 0,
    ts: Date.now()
  };
}

async function readContainerUptimeSec() {
  try {
    const [stat1, hzRaw] = await Promise.all([
      execAsync('cat /proc/1/stat 2>/dev/null', 2000),
      execAsync('getconf CLK_TCK 2>/dev/null || echo 100', 1000)
    ]);
    if (!stat1) return null;
    const tokens = stat1.slice(stat1.lastIndexOf(')') + 2).split(/\s+/);
    const startJiffies = parseInt(tokens[19], 10);
    const hz = parseInt(hzRaw, 10) || 100;
    if (!Number.isFinite(startJiffies)) return null;
    return Math.max(0, Math.round(os.uptime() - startJiffies / hz));
  } catch (_) {
    return null;
  }
}

function startCpuSampler() {
  if (cpuSamplerTimer) return;
  async function sampleOnce() {
    try {
      const s1 = await execAsync("cat /proc/stat 2>/dev/null | head -1", 1000);
      let hostCpu = null, containerCpu = null;

      const now = Date.now();
      const cpuParts = s1 && s1.trim().split(/\s+/).slice(1).map(Number);
      if (cpuParts && cpuParts.length >= 4) {
        const idle = (cpuParts[3] || 0) + (cpuParts[4] || 0);
        const total = cpuParts.reduce((sum, item) => sum + item, 0);
        if (hostCpuSample) {
          const deltaTotal = total - hostCpuSample.total;
          const deltaIdle = idle - hostCpuSample.idle;
          if (deltaTotal > 0) {
            hostCpu = clampPercent((1 - deltaIdle / deltaTotal) * 100);
          }
        }
        hostCpuSample = { total, idle, ts: now };
      }

      const usageNs = await readContainerCpuUsageNs();
      if (usageNs > 0) {
        if (containerCpuSample) {
          const deltaUsageNs = usageNs - containerCpuSample.usageNs;
          const deltaWallNs = (now - containerCpuSample.ts) * 1e6;
          if (deltaUsageNs >= 0 && deltaWallNs > 0) {
            const cpuCount = os.cpus().length || 1;
            containerCpu = clampPercent(deltaUsageNs / deltaWallNs / cpuCount * 100);
          }
        }
        containerCpuSample = { usageNs, ts: now };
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
    const totalMem = os.totalmem(), freeMem = os.freemem();
    const usedMem  = totalMem - freeMem;
    const hostMemPct = Math.round(usedMem/totalMem*1000)/10;
    const containerUptimeSec = await readContainerUptimeSec();
    const { used: cMemUsed, total: cMemTotal } = await readContainerMemoryStats(totalMem);

    let netIO = 'N/A';
    try {
      const curNet = await readContainerNetSample();
      if (curNet) {
        netIO = calcNetRate(curNet, lastNetSample);
        lastNetSample = curNet;
      }
    } catch (_) {}

    // ── Fix #5: 宿主机 / 容器 CPU 直接读后台缓存，无阻塞 ──────────
    const cache = cpuSampleCache || {};
    const hostCpu = cache.hostCpu != null ? cache.hostCpu : 0;
    const containerCpuPct = cache.containerCpu != null ? cache.containerCpu : null;

    // Fix #8: 区分容器内存占比和宿主机内存占比（cgroup不可用时返回N/A而非混淆）
    const cMemPct = cMemTotal > 0 ? Math.round(cMemUsed/cMemTotal*1000)/10 : -1;  // -1表示不可用
    const hostUptime = os.uptime();

    res.json({
      success: true,
      stats: {
        container: {
          cpuPercent: containerCpuPct != null ? containerCpuPct.toFixed(1)+'%' : '-',
          memPercent: cMemPct >= 0 ? cMemPct.toFixed(1)+'%' : 'N/A',  // Fix #8: 内存不可用时显示N/A
          memUsage:   cMemTotal > 0 ? `${formatBytes(cMemUsed)} / ${formatBytes(cMemTotal)}` : 'N/A',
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

    const containerUptime = await readContainerUptimeSec();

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
  streamMonitor.start(() => stmts.getAll.all());
});

process.on('uncaughtException', err => console.error('❌ 未捕获异常:', err));
process.on('unhandledRejection', reason => console.error('❌ 未处理拒绝:', reason));

function gracefulShutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭...`);
  streamMonitor.shutdown();
  // Fix #5: 停止 CPU 采样器
  if (cpuSamplerTimer) { clearInterval(cpuSamplerTimer); cpuSamplerTimer = null; }
  for (const entry of testStreamProcesses.values()) {
    try { entry.process?.kill('SIGTERM'); } catch (_) {}
  }
  testStreamProcesses.clear();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
