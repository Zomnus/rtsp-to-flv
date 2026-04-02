'use strict';

function createStreamMonitor(options) {
  const {
    spawn,
    logger = console,
    maxRetries = 3,
    retryDelayMs = 5000,
    monitorIntervalMs = 10000,
    startupGraceMs = 30000,
    progressTimeoutMs = 60000,
    probeTimeoutMs = 6000,
    maxProbeConcurrent = 5,
    getStreamById,
    updateState,
    restartStream
  } = options;

  const activeProcesses = new Map();
  const pendingRetries = new Map();
  const probingIds = new Set();
  const probingQueue = [];
  const suppressedIds = new Set();
  let probingNow = 0;
  let monitorTimer = null;

  function maskCredentials(text) {
    if (!text) return '';
    return text.replace(/(rtsp:\/\/)([^/\s@]+)(?::([^@\s/]*))?@/gi, '$1***:***@');
  }

  function appendSnippet(current, chunk, maxLen = 2000) {
    const combined = `${current || ''}${maskCredentials(chunk || '')}`;
    if (combined.length <= maxLen) return combined;
    return combined.slice(-maxLen);
  }

  function summarizeError(raw, fallback = '转换异常退出') {
    if (!raw) return fallback;
    const normalized = maskCredentials(raw).replace(/\s+/g, ' ').trim();
    if (!normalized) return fallback;

    const patterns = [
      [/option rw_timeout not found/i, '当前 ffmpeg 不支持 rw_timeout 参数'],
      [/connection refused/i, 'RTSP 连接被拒绝'],
      [/connection timed out/i, 'RTSP 连接超时'],
      [/timed? out/i, '流读取超时'],
      [/no route to host/i, '网络不可达'],
      [/404 not found/i, '流地址不存在'],
      [/invalid data found/i, '流数据格式无效'],
      [/could not find codec parameters/i, '无法识别流编码参数'],
      [/broken pipe/i, '推流链路中断'],
      [/immediate exit requested/i, '转换进程被终止']
    ];

    for (const [pattern, message] of patterns) {
      if (pattern.test(normalized)) return message;
    }

    return normalized.slice(0, 120);
  }

  function setState(id, running, retries, lastError) {
    updateState({ id, running, retries, lastError });
  }

  function clearPendingRetry(id) {
    const pending = pendingRetries.get(id);
    if (pending?.timer) clearTimeout(pending.timer);
    pendingRetries.delete(id);
  }

  function clearProbeQueue(id) {
    const index = probingQueue.findIndex(job => job.id === id);
    if (index >= 0) probingQueue.splice(index, 1);
    probingIds.delete(id);
  }

  function cleanupEntry(entry) {
    if (entry.progressTimer) {
      clearInterval(entry.progressTimer);
      entry.progressTimer = null;
    }
  }

  function isDefinitiveError(text) {
    return /error|failed|timed out|refused|invalid data found|broken pipe|no route to host|immediate exit requested|conversion failed/i.test(text);
  }

  function isBusy(id, row) {
    return activeProcesses.has(id) || pendingRetries.has(id) || !!row?.running;
  }

  function prepareStart(id) {
    suppressedIds.delete(id);
  }

  function isSuppressed(id) {
    return suppressedIds.has(id);
  }

  function stop(id, options = {}) {
    const { resetState = true, error = null } = options;
    suppressedIds.add(id);
    const entry = activeProcesses.get(id);
    if (entry) {
      entry.stopReason = 'manual';
      try { entry.process.kill('SIGTERM'); } catch (_) {}
      cleanupEntry(entry);
      activeProcesses.delete(id);
    }

    clearPendingRetry(id);
    clearProbeQueue(id);

    const row = getStreamById(id);
    if (row) {
      setState(id, 0, resetState ? 0 : row.retries, error);
    }
  }

  function scheduleRetry({ id, name, rtspUrl, retries = 0, errorSummary, code }) {
    if (isSuppressed(id)) {
      logger.log(`[${name}] 已手动停止，忽略自动重试`);
      return;
    }

    const row = getStreamById(id);
    const currentRetries = row?.retries ?? retries;
    const finalRtspUrl = row?.rtsp_url || rtspUrl;
    const summary = summarizeError(errorSummary, code != null ? `转换异常退出 (exit ${code})` : '转换异常退出');

    if (!row || !finalRtspUrl) {
      setState(id, 0, currentRetries, '流配置无效');
      return;
    }

    if (currentRetries >= maxRetries) {
      logger.warn(`[${name}] 已达最大重试次数 (${maxRetries})`);
      setState(id, 0, currentRetries, `重试 ${maxRetries} 次失败: ${summary}`);
      return;
    }

    const nextRetries = currentRetries + 1;
    const delay = Math.round(retryDelayMs * Math.pow(1.5, currentRetries));
    logger.warn(`[${name}] 转换失败，摘要: ${summary}`);
    logger.log(`[${name}] ${(delay / 1000).toFixed(1)}s 后重试 (第${nextRetries}次)`);
    setState(id, 0, nextRetries, `重试中 (${nextRetries}/${maxRetries}) · ${summary}`);

    clearPendingRetry(id);
    const pending = { timer: null };
    pending.timer = setTimeout(() => {
      if (pendingRetries.get(id) !== pending) return;
      pendingRetries.delete(id);
      if (activeProcesses.has(id)) return;
      if (isSuppressed(id)) {
        logger.log(`[${name}] 已手动停止，取消重试启动`);
        return;
      }

      const latestRow = getStreamById(id);
      if (!latestRow) return;
      restartStream(latestRow, nextRetries);
    }, delay);
    pendingRetries.set(id, pending);
  }

  function handleProcessExit(entry, code, signal, errorSummary) {
    if (entry.exitHandled) return;
    entry.exitHandled = true;

    const current = activeProcesses.get(entry.id);
    if (current === entry) activeProcesses.delete(entry.id);
    cleanupEntry(entry);

    if ((signal === 'SIGTERM' || signal === 'SIGKILL') && (entry.stopReason === 'manual' || entry.stopReason === 'replaced')) {
      return;
    }

    const exitSummary = entry.stopReason === 'healthcheck'
      ? '转换进程长时间无有效输出'
      : (errorSummary || entry.lastErrorSnippet);

    logger.warn(
      `[${entry.name}] ffmpeg 退出 code=${code ?? 'null'} signal=${signal || 'none'} 详情: ${summarizeError(exitSummary)}`
    );

    scheduleRetry({
      id: entry.id,
      name: entry.name,
      rtspUrl: entry.rtspUrl,
      retries: entry.retries,
      errorSummary: exitSummary,
      code
    });
  }

  function startProgressMonitor(entry) {
    const intervalMs = Math.min(progressTimeoutMs, 5000);
    entry.progressTimer = setInterval(() => {
      const current = activeProcesses.get(entry.id);
      if (current !== entry) {
        cleanupEntry(entry);
        return;
      }

      if (Date.now() - entry.startTime < startupGraceMs) return;
      if (Date.now() - entry.lastProgressAt <= progressTimeoutMs) return;

      entry.stopReason = 'healthcheck';
      logger.warn(`[${entry.name}] 转换进程长时间无进度输出，准备重试`);
      try { entry.process.kill('SIGKILL'); } catch (_) {}
    }, intervalMs);
  }

  function trackProcess({ id, name, rtspUrl, process, retries = 0 }) {
    const previous = activeProcesses.get(id);
    if (previous) {
      previous.stopReason = 'replaced';
      cleanupEntry(previous);
      try { previous.process.kill('SIGTERM'); } catch (_) {}
      activeProcesses.delete(id);
    }

    clearPendingRetry(id);

    const entry = {
      id,
      name,
      rtspUrl,
      process,
      retries,
      startTime: Date.now(),
      lastProgressAt: Date.now(),
      lastErrorSnippet: '',
      stopReason: null,
      exitHandled: false,
      progressTimer: null
    };

    activeProcesses.set(id, entry);
    startProgressMonitor(entry);

    if (process.stdout) {
      process.stdout.on('data', chunk => {
        const text = chunk.toString();
        if (!text) return;
        if (/progress=|out_time_ms=|out_time_us=|frame=|fps=|total_size=|bitrate=|speed=/.test(text)) {
          entry.lastProgressAt = Date.now();
        }
      });
    }

    process.stderr.on('data', chunk => {
      const text = chunk.toString();
      if (!text) return;
      if (text.includes('Input #0') || text.includes('Press [q] to stop') || /frame=\s*\d+/i.test(text)) {
        entry.lastProgressAt = Date.now();
      }
      if (isDefinitiveError(text)) {
        entry.lastErrorSnippet = appendSnippet(entry.lastErrorSnippet, text);
      }
    });

    process.on('error', err => {
      logger.error(`[${name}] ffmpeg 错误:`, err.message);
      handleProcessExit(entry, 1, null, err.message);
    });

    process.on('close', (code, signal) => {
      handleProcessExit(entry, code, signal, entry.lastErrorSnippet);
    });
  }

  function finishProbe(job, code, errorMsg) {
    probingNow--;
    probingIds.delete(job.id);
    if (probingQueue.length > 0) {
      const next = probingQueue.shift();
      probingNow++;
      setImmediate(() => doProbe(next));
    }

    if (isSuppressed(job.id)) {
      logger.log(`[${job.name}] 已手动停止，忽略探测结果`);
      return;
    }

    if (code === 0) {
      setState(job.id, 1, 0, null);
      if (!activeProcesses.has(job.id)) {
        logger.warn(`[${job.name}] 输入流可读但转换进程不存在，重新拉起`);
        restartStream({ id: job.id, name: job.name, rtsp_url: job.rtspUrl }, 0);
      }
      return;
    }

    logger.warn(`[${job.name}] 输入流探测失败: ${summarizeError(errorMsg, `探测失败 (exit ${code})`)}`);

    scheduleRetry({
      id: job.id,
      name: job.name,
      rtspUrl: job.rtspUrl,
      retries: job.retries,
      errorSummary: errorMsg || `探测失败 (exit ${code})`,
      code
    });
  }

  function doProbe(job) {
    const ffprobe = spawn('ffprobe', [
      '-v', 'error',
      '-rtsp_transport', 'tcp',
      '-show_entries', 'stream=codec_name',
      '-of', 'json',
      '-timeout', String(probeTimeoutMs * 1000),
      job.rtspUrl
    ]);

    let finished = false;
    let stderr = '';
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { ffprobe.kill('SIGKILL'); } catch (_) {}
      finishProbe(job, null, '输入流探测超时');
    }, probeTimeoutMs + 1000);

    ffprobe.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });

    ffprobe.on('close', code => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      finishProbe(job, code, stderr);
    });

    ffprobe.on('error', err => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      finishProbe(job, null, err.message);
    });
  }

  function scheduleProbe(job) {
    if (probingIds.has(job.id)) return;
    probingIds.add(job.id);
    if (probingNow < maxProbeConcurrent) {
      probingNow++;
      doProbe(job);
      return;
    }
    probingQueue.push(job);
  }

  function checkAll(rows) {
    rows.forEach(row => {
      if (isSuppressed(row.id) && !row.running) {
        return;
      }

      const isActive = activeProcesses.has(row.id);

      if (isActive && !row.running) {
        setState(row.id, 1, row.retries, null);
      }

      if (!isActive && row.running && !pendingRetries.has(row.id) && !probingIds.has(row.id)) {
        scheduleProbe({
          id: row.id,
          name: row.name,
          rtspUrl: row.rtsp_url,
          retries: row.retries
        });
      }
    });
  }

  function start(rowsProvider) {
    if (monitorTimer) return;
    checkAll(rowsProvider());
    monitorTimer = setInterval(() => checkAll(rowsProvider()), monitorIntervalMs);
  }

  function shutdown() {
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }

    for (const entry of activeProcesses.values()) {
      entry.stopReason = 'manual';
      cleanupEntry(entry);
      try { entry.process.kill('SIGTERM'); } catch (_) {}
    }
    activeProcesses.clear();

    for (const pending of pendingRetries.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    pendingRetries.clear();
    probingQueue.length = 0;
    probingIds.clear();
  }

  return {
    isBusy,
    prepareStart,
    stop,
    trackProcess,
    start,
    shutdown
  };
}

module.exports = { createStreamMonitor };
