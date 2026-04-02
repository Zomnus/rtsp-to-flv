// API 基础地址
const API_BASE = `${window.location.protocol}//${window.location.hostname}:3000`;

// 全局变量
let flvPlayer    = null;
let testStreamRunning = false;
let allStreams   = [];   // 完整数据（含服务器返回的 running 状态）
let MAX_GLOBAL_RETRIES = 3; // Fix #9: 默认值，由 /api/config 启动时同步
let runningStreams = new Set();
let currentPage  = 1;
let pageSize  = 3;
const pendingOperations = new Set();
let streamRefreshTimer = null;
let streamSearchKeyword = '';
let addPanelExpanded = false;

// ─── 初始化 ────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  loadStreams();
  bindEvents();
  updateOutputUrl();
  startStreamRefresh();
});

// ─── 事件绑定 ──────────────────────────────────────────────────────────────
function bindEvents() {
  document.getElementById('addStreamForm').addEventListener('submit', handleAddStream);
  document.getElementById('toggleAddPanel').addEventListener('click', toggleAddPanel);
  document.getElementById('streamSearch').addEventListener('input', handleSearchInput);
  document.getElementById('pageSizeInput').addEventListener('input', handlePageSizeInput);

  const streamNameInput = document.getElementById('streamName');
  ['input', 'change', 'paste', 'blur'].forEach(evt =>
    streamNameInput.addEventListener(evt, updateOutputUrl)
  );

  document.getElementById('testPlayBtn').addEventListener('click', startTestPlay);
  document.getElementById('testStopBtn').addEventListener('click', stopTestPlay);
  document.getElementById('genTestBtn').addEventListener('click', generateTestStream);

  // 全选复选框
  document.getElementById('selectAll').addEventListener('change', toggleSelectAll);

  // 一键启动 / 一键关闭
  document.getElementById('batchStart').addEventListener('click', batchStart);
  document.getElementById('batchStop').addEventListener('click',  batchStop);
}

// ─── 输出地址自动生成 ──────────────────────────────────────────────────────
function updateOutputUrl() {
  const name = document.getElementById('streamName').value.trim();
  const host = window.location.hostname || 'localhost';
  document.getElementById('outputUrl').value =
    name ? `http://${host}:8080/live/${name}.flv` : '';
}

// ─── 流列表加载 ─────────────────────────────────────────────────────────────
async function loadStreams(options = {}) {
  const { silent = false } = options;
  try {
    const checkedMap = new Map(allStreams.map(stream => [stream.id, !!stream._checked]));
    // 并行请求，但允许单个请求失败
    const configPromise = fetch(`${API_BASE}/api/config`)
      .then(res => res.json())
      .then(cfg => {
        if (cfg.success && cfg.config && cfg.config.maxRetries != null) {
          MAX_GLOBAL_RETRIES = cfg.config.maxRetries;
        }
      })
      .catch(err => {
        console.error('加载配置失败:', err);
        // 配置加载失败不影响流列表加载
      });

    const streamsPromise = fetch(`${API_BASE}/api/streams`)
      .then(res => res.json())
      .then(data => {
        allStreams = (data.streams || []).map(stream => ({
          ...stream,
          _checked: checkedMap.get(stream.id) || false
        }));
        // Fix #1: 用服务端 running 状态初始化 runningStreams，避免刷新后状态丢失
        runningStreams = new Set(allStreams.filter(s => s.running).map(s => s.id));
        renderStreamPage();
      })
      .catch(err => {
        console.error('加载流列表失败:', err);
        if (!silent) showError('无法连接到服务器');
      });

    await Promise.all([configPromise, streamsPromise]);
  } catch (error) {
    console.error('加载失败:', error);
    if (!silent) showError('无法连接到服务器');
  }
}

// ─── 分页渲染 ───────────────────────────────────────────────────────────────
function renderStreamPage() {
  const container = document.getElementById('streamList');
  const visibleStreams = getVisibleStreams();
  const totalPages = Math.max(1, Math.ceil(visibleStreams.length / pageSize));
  currentPage = Math.min(currentPage, totalPages);
  const start = (currentPage - 1) * pageSize;
  const page  = visibleStreams.slice(start, start + pageSize);
  renderStreamSummary();

  if (visibleStreams.length === 0) {
    container.innerHTML = allStreams.length === 0
      ? '<p class="empty-tip">暂无配置的流，请添加</p>'
      : '<p class="empty-tip">没有匹配的流名称，请调整搜索条件</p>';
    renderPagination(0, totalPages);
    document.getElementById('selectActions').style.display = 'none';
    return;
  }

  document.getElementById('selectActions').style.display = 'flex';

  container.innerHTML = page.map(stream => {
    const status = getStreamStatus(stream);
    const isPending = pendingOperations.has(stream.id);
    return `
    <div class="stream-item ${isPending ? 'is-pending' : ''}" data-id="${stream.id}">
      <div class="stream-check">
        <input type="checkbox" id="chk-${stream.id}" value="${stream.id}"
               onchange="onCheckChange()">
      </div>
      <div class="stream-main">
      <div class="stream-info">
        <div class="stream-title-row">
          <h3>${escapeHtml(stream.name)}</h3>
        </div>
        <div class="stream-meta-grid">
          <p><span class="meta-label">RTSP</span><span>${escapeHtml(stream.rtspUrl)}</span></p>
          <p><span class="meta-label">FLV</span><a href="${escapeHtml(stream.outputUrl)}" target="_blank" class="flv-link">${escapeHtml(stream.outputUrl)}</a></p>
        </div>
        ${stream.lastError ? `<p class="stream-error">${escapeHtml(stream.lastError)}</p>` : ''}
      </div>
      <div class="stream-state-panel">
        <span class="status-badge ${status.className}" id="status-${stream.id}">${status.text}</span>
      </div>
      <div class="stream-actions">
        <button class="btn btn-sm toggle-btn ${status.isRunning ? 'btn-danger status-live-btn' : 'btn-success status-start-btn'}"
                id="toggle-${stream.id}"
                onclick="toggleStream('${stream.id}')"
                ${isPending ? 'disabled' : ''}>${status.isRunning ? '停止' : '启动'}</button>
        <button class="btn btn-warning btn-sm stream-test-btn" onclick="testStream('${stream.id}')" ${isPending ? 'disabled' : ''}>测试</button>
        <button class="btn btn-danger btn-sm btn-ghost-danger" onclick="deleteStream('${stream.id}')" ${isPending ? 'disabled' : ''}>删除</button>
      </div>
      </div>
    </div>`;
  }).join('');

  syncCheckboxes();
  renderPagination(totalPages);
  updateBatchButtons();
}

function renderStreamSummary() {
  const summary = document.getElementById('streamSummary');
  if (!summary) return;

  const counts = allStreams.reduce((acc, stream) => {
    const status = getStreamStatus(stream);
    acc.total += 1;
    acc[status.key] += 1;
    return acc;
  }, { total: 0, running: 0, retrying: 0, failed: 0, stopped: 0 });

  summary.innerHTML = `
    <div class="summary-pill"><strong>${counts.total}</strong><span>总流数</span></div>
    <div class="summary-pill running"><strong>${counts.running}</strong><span>运行中</span></div>
    <div class="summary-pill retrying"><strong>${counts.retrying}</strong><span>重试中</span></div>
    <div class="summary-pill failed"><strong>${counts.failed}</strong><span>失败</span></div>
    <div class="summary-pill stopped"><strong>${counts.stopped}</strong><span>已停止</span></div>
  `;
}

function renderPagination(totalPages) {
  const footer = document.getElementById('paginationFooter');
  if (!footer) return;

  const visibleStreams = getVisibleStreams();
  if (visibleStreams.length === 0) {
    footer.innerHTML = '';
    return;
  }

  const total = visibleStreams.length;
  const start = (currentPage - 1) * pageSize + 1;
  const end   = Math.min(currentPage * pageSize, total);

  let pages = '';
  for (let i = 1; i <= totalPages; i++) {
    pages += `<button class="page-btn ${i === currentPage ? 'active' : ''}"
                    onclick="goPage(${i})">${i}</button>`;
  }

  footer.innerHTML = `
    <span class="page-info">共 ${total} 条，第 ${start}-${end} 条</span>
    <div class="page-controls">
      <button class="page-btn" onclick="goPage(${currentPage - 1})"
              ${currentPage === 1 ? 'disabled' : ''}>‹</button>
      ${pages}
      <button class="page-btn" onclick="goPage(${currentPage + 1})"
              ${currentPage === totalPages ? 'disabled' : ''}>›</button>
    </div>
  `;
}

function goPage(n) {
  const totalPages = Math.max(1, Math.ceil(getVisibleStreams().length / pageSize));
  currentPage = Math.max(1, Math.min(n, totalPages));
  renderStreamPage();
}

function handleSearchInput(event) {
  streamSearchKeyword = event.target.value.trim().toLowerCase();
  currentPage = 1;
  renderStreamPage();
}

function handlePageSizeInput(event) {
  const next = Math.max(1, Math.min(50, parseInt(event.target.value, 10) || 3));
  pageSize = next;
  event.target.value = String(next);
  currentPage = 1;
  renderStreamPage();
}

function toggleAddPanel() {
  addPanelExpanded = !addPanelExpanded;
  const form = document.getElementById('addStreamForm');
  const toggle = document.getElementById('toggleAddPanel');
  form.classList.toggle('collapsed', !addPanelExpanded);
  toggle.textContent = addPanelExpanded ? '收起' : '展开';
  toggle.setAttribute('aria-expanded', addPanelExpanded ? 'true' : 'false');
}

// ─── 复选框逻辑 ──────────────────────────────────────────────────────────────
function onCheckChange() {
  updateBatchButtons();
  updateSelectAllState();
}

function toggleSelectAll() {
  const checked = document.getElementById('selectAll').checked;
  allStreams.forEach(s => {
    const chk = document.getElementById(`chk-${s.id}`);
    if (chk) {
      chk.checked = checked;
      s._checked = checked;
    }
  });
  updateBatchButtons();
  updateSelectAllState();
}

function syncCheckboxes() {
  // 恢复已选中的 checkbox（翻页后保留）
  allStreams.forEach(s => {
    const chk = document.getElementById(`chk-${s.id}`);
    if (chk && s._checked) chk.checked = true;
  });
  updateSelectAllState();
}

function updateSelectAllState() {
  // 收集当前页被选中的 id
  const pageIds = [];
  const checked = [];
  // 只检查当前页的流的复选框
  document.querySelectorAll('.stream-item input[type="checkbox"]').forEach(chk => {
    const id = chk.value;
    pageIds.push(id);
    if (chk.checked) {
      checked.push(id);
    }
  });
  // 记录到 allStreams（翻页时保留）
  allStreams.forEach(s => {
    const chk = document.getElementById(`chk-${s.id}`);
    if (chk) {
      s._checked = chk.checked;
    }
  });
  const selectAll = document.getElementById('selectAll');
  if (selectAll) {
    selectAll.checked = checked.length === pageIds.length && pageIds.length > 0;
    selectAll.indeterminate = checked.length > 0 && checked.length < pageIds.length;
  }
}

function getSelectedIds() {
  return getVisibleStreams().filter(s => s._checked).map(s => s.id);
}

function updateBatchButtons() {
  const ids = getSelectedIds();
  const hasSelection = ids.length > 0;
  document.getElementById('batchStart').disabled = !hasSelection;
  document.getElementById('batchStop').disabled   = !hasSelection;
  const hint = document.getElementById('selectionHint');
  if (hint) hint.textContent = hasSelection ? `已选择 ${ids.length} 个流` : '未选择任何流';
}

// ─── 批量操作 ───────────────────────────────────────────────────────────────
async function batchStart() {
  const ids = getSelectedIds();
  if (ids.length === 0) {
    showToast('⚠️ 请先选择要启动的流', 'error');
    return;
  }
  const selectedCount = ids.length;
  try {
    setBatchPending(ids, true);
    const response = await fetch(`${API_BASE}/api/streams/batch/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    const result = await response.json();
    if (result.success) {
      const skipped = selectedCount - result.started;
      showSuccess(skipped > 0
        ? `批量启动完成：启动 ${result.started} 个，跳过 ${skipped} 个`
        : `批量启动完成：共启动 ${result.started} 个流`);
      clearSelection();
      await loadStreams({ silent: true });
    } else {
      showToast('⚠️ 启动失败: ' + (result.error || ''), 'error');
    }
  } catch (e) {
    showToast('⚠️ 启动失败: ' + e.message, 'error');
  } finally {
    setBatchPending(ids, false);
  }
}

async function batchStop() {
  const ids = getSelectedIds();
  if (ids.length === 0) {
    showToast('⚠️ 请先选择要关闭的流', 'error');
    return;
  }
  const selectedCount = ids.length;
  try {
    setBatchPending(ids, true);
    const response = await fetch(`${API_BASE}/api/streams/batch/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    const result = await response.json();
    if (result.success) {
      const skipped = selectedCount - result.stopped;
      if (result.stopped > 0) {
        showSuccess(skipped > 0
          ? `批量停止完成：停止 ${result.stopped} 个，跳过 ${skipped} 个`
          : `批量停止完成：共停止 ${result.stopped} 个流`);
      }
      clearSelection();
      await loadStreams({ silent: true });
    } else {
      showToast('⚠️ 关闭失败: ' + (result.error || ''), 'error');
    }
  } catch (e) {
    showToast('⚠️ 关闭失败: ' + e.message, 'error');
  } finally {
    setBatchPending(ids, false);
  }
}

// ─── 添加流 ─────────────────────────────────────────────────────────────────
async function handleAddStream(e) {
  e.preventDefault();
  const name      = document.getElementById('streamName').value.trim();
  const rtspUrl   = document.getElementById('rtspUrl').value.trim();
  const outputUrl = document.getElementById('outputUrl').value.trim();

  if (!name || !rtspUrl) { showError('请填写完整信息'); return; }

  // 前端验证流名称唯一性
  if (allStreams.some(stream => stream.name === name)) {
    showError('流名称已存在');
    return;
  }

  try {
    const response = await fetch(`${API_BASE}/api/streams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, rtspUrl, outputUrl })
    });
    const result = await response.json();
    if (result.success) {
      showSuccess('流配置已保存');
      document.getElementById('addStreamForm').reset();
      document.getElementById('outputUrl').value = '';
      loadStreams({ silent: true });
    } else {
      showError(result.error || '保存失败');
    }
  } catch (error) {
    showError('服务器错误: ' + error.message);
  }
}

// ─── 流启停 ─────────────────────────────────────────────────────────────────

async function toggleStream(id) {
  const stream = allStreams.find(item => item.id === id);
  if (stream?.running) {
    await stopStream(id);
  } else {
    await startStream(id);
  }
}

async function startStream(id) {
  if (pendingOperations.has(id)) return;
  try {
    setItemPending(id, true);
    const response = await fetch(`${API_BASE}/api/streams/${id}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    if (result.success) {
      runningStreams.add(id);
      applyStreamPatch(id, { running: 1, retries: 0, lastError: null });
      updateToggleButton(id, true);
      if (!result.alreadyRunning) {
        showSuccess('流已启动');
      }
      await checkStreamStatus(id);
    } else {
      showError(result.error || '启动失败');
    }
  } catch (error) {
    showError('启动失败: ' + error.message);
  } finally {
    setItemPending(id, false);
  }
}

async function stopStream(id) {
  if (pendingOperations.has(id)) return;
  try {
    setItemPending(id, true);
    const response = await fetch(`${API_BASE}/api/streams/${id}/stop`, { method: 'POST' });
    const result = await response.json();
    if (result.success) {
      runningStreams.delete(id);
      applyStreamPatch(id, { running: 0, retries: 0, lastError: null });
      updateToggleButton(id, false);
    } else {
      showError(result.error || '停止失败');
    }
  } catch (error) {
    showError('停止失败: ' + error.message);
  } finally {
    setItemPending(id, false);
  }
}

function updateToggleButton(id, isRunning) {
  const btn    = document.getElementById(`toggle-${id}`);
  const badge  = document.getElementById(`status-${id}`);
  if (btn) {
    btn.textContent = isRunning ? '停止' : '启动';
    btn.className   = isRunning ? 'btn btn-danger btn-sm toggle-btn status-live-btn'
                                : 'btn btn-success btn-sm toggle-btn status-start-btn';
  }
  if (badge) {
    badge.textContent = isRunning ? '运行中' : '已停止';
    badge.className   = isRunning ? 'status-badge running' : 'status-badge stopped';
  }
}

// ─── 删除流（无确认框）───────────────────────────────────────────────────────
async function deleteStream(id) {
  if (pendingOperations.has(id)) return;
  try {
    setItemPending(id, true);
    const response = await fetch(`${API_BASE}/api/streams/${id}`, { method: 'DELETE' });
    const result = await response.json();
    if (result.success) {
      // 从 allStreams 移除
      allStreams = allStreams.filter(s => s.id !== id);
      // 从 runningStreams 移除
      runningStreams.delete(id);
      // 重新计算当前页
      const totalPages = Math.max(1, Math.ceil(getVisibleStreams().length / pageSize));
      if (currentPage > totalPages) currentPage = totalPages;
      renderStreamPage();
    } else {
      showError('删除失败');
    }
  } catch (error) {
    showError('删除失败: ' + error.message);
  } finally {
    setItemPending(id, false);
  }
}

// ─── 检查流状态 ───────────────────────────────────────────────────────────────
async function checkStreamStatus(id) {
  try {
    const response = await fetch(`${API_BASE}/api/streams/${id}/status`);
    const result  = await response.json();
    const stream = allStreams.find(s => s.id === id);
    if (!stream) return;

    applyStreamPatch(id, {
      running: result.running ? 1 : 0,
      retries: result.retries || 0,
      lastError: result.lastError || null
    });

    const badge   = document.getElementById(`status-${id}`);
    if (badge) {
      const status = getStreamStatus(allStreams.find(s => s.id === id));
      badge.className = `status-badge ${status.className}`;
      badge.textContent = status.text;
    }

    const toggleBtn = document.getElementById(`toggle-${id}`);
    if (toggleBtn) {
      toggleBtn.textContent = result.running ? '停止' : '启动';
      toggleBtn.className = result.running
        ? 'btn btn-danger btn-sm toggle-btn status-live-btn'
        : 'btn btn-success btn-sm toggle-btn status-start-btn';
    }

    if (result.running) runningStreams.add(id);
    else runningStreams.delete(id);
  } catch (_) {}
}

// ─── 测试播放 ────────────────────────────────────────────────────────────────
async function testStream(id) {
  // 从 allStreams 找到该流
  const stream = allStreams.find(s => s.id === id);
  if (!stream) { showError('流配置不存在'); return; }

  // 未启动时先启动
  if (!stream.running) {
    showToast('流未启动，正在启动...', 'info');
    await startStream(id);
    // 等待流真正启动（约 5-10s）
    await new Promise(r => setTimeout(r, 6000));
    // 重新查询最新状态
    await checkStreamStatus(id);
  }

  document.getElementById('testUrl').value = stream.outputUrl;
  startTestPlay();
}

function startTestPlay() {
  const url = document.getElementById('testUrl').value.trim();
  if (!url) { showError('请输入 FLV 地址'); return; }

  if (flvPlayer) {
    try { flvPlayer.pause(); flvPlayer.unload(); flvPlayer.destroy(); } catch (_) {}
    flvPlayer = null;
  }

  setTimeout(() => {
    const video   = document.getElementById('testVideo');
    const status  = document.getElementById('playerStatus');
    video.src = ''; video.load();

    if (typeof flvjs === 'undefined' || !flvjs.isSupported()) {
      status.textContent = '浏览器不支持 FLV 播放'; return;
    }

    flvPlayer = flvjs.createPlayer(
      { type: 'flv', url, isLive: true, enableStashBuffer: false, stashInitialSize: 128 },
      { enableWorker: false, lazyLoadMaxDuration: 30,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 10,
        autoCleanupMinBackwardDuration: 5 }
    );

    flvPlayer.attachMediaElement(video);
    flvPlayer.load();
    setTimeout(() => { flvPlayer?.play().catch(() => {
      status.textContent = '请点击播放按钮或等待流就绪';
    });}, 100);

    status.textContent = '正在连接...';
    flvPlayer.on(flvjs.Events.ERROR,    (_, d) => { status.textContent = `播放错误: ${d}`; });
    flvPlayer.on(flvjs.Events.LOADING_COMPLETE, () => { status.textContent = '流结束'; });
    flvPlayer.on(flvjs.Events.STATISTICS_INFO,   () => { status.textContent = '正在播放'; });

    document.getElementById('testPlayBtn').style.display = 'none';
    document.getElementById('testStopBtn').style.display = 'inline-block';
  }, 300);
}

function stopTestPlay() {
  if (flvPlayer) { try { flvPlayer.destroy(); } catch (_) {} flvPlayer = null; }
  const v = document.getElementById('testVideo');
  v.pause(); v.src = '';
  document.getElementById('playerStatus').textContent = '';
  document.getElementById('testPlayBtn').style.display = 'inline-block';
  document.getElementById('testStopBtn').style.display = 'none';
}

// ─── 测试流生成 ──────────────────────────────────────────────────────────────
async function generateTestStream() {
  const btn  = document.getElementById('genTestBtn');
  const name = document.getElementById('testStreamName').value.trim() || 'teststream';

  if (testStreamRunning) {
    try {
      const r = await fetch(`${API_BASE}/api/test-stream/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const res = await r.json();
      if (res.success) {
        testStreamRunning = false;
        btn.textContent = '生成测试流';
        btn.className   = 'btn btn-info';
      }
    } catch (e) { showError('停止失败: ' + e.message); }
  } else {
    btn.textContent = '启动中...';
    btn.disabled    = true;
    try {
      const r = await fetch(`${API_BASE}/api/test-stream/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const res = await r.json();
      btn.disabled = false;
      if (res.success) {
        testStreamRunning = true;
        btn.textContent = '停止测试流';
        btn.className   = 'btn btn-warning';
        document.getElementById('testUrl').value = res.playUrl;
        showSuccess(res.message);
        setTimeout(startTestPlay, 3000);
      } else {
        btn.textContent = '生成测试流';
        showError(res.error || '启动失败');
      }
    } catch (e) {
      btn.disabled    = false;
      btn.textContent = '生成测试流';
      showError('启动失败: ' + e.message);
    }
  }
}

// ─── Docker 性能监控 ────────────────────────────────────────────────────────
let performanceChart = null;
let monitorTimer     = null;
const cpuHistory     = [];
const memHistory     = [];
const maxHistoryPoints = 20;

function initMonitor() {
  const ctx = document.getElementById('performanceChart').getContext('2d');
  performanceChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: Array(maxHistoryPoints).fill(''),
      datasets: [
        {
          label: '容器 CPU %',
          data: cpuHistory,
          borderColor: '#00d4ff',
          backgroundColor: 'rgba(0, 212, 255, 0.1)',
          fill: true, tension: 0.4, pointRadius: 0, borderWidth: 2
        },
        {
          label: '容器 Memory %',
          data: memHistory,
          borderColor: '#10b981',
          backgroundColor: 'rgba(16, 185, 129, 0.1)',
          fill: true, tension: 0.4, pointRadius: 0, borderWidth: 2
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          display: true,
          labels: { color: '#fff', font: { size: 10 }, boxWidth: 12 }
        }
      },
      scales: {
        x: { display: false },
        y: {
          min: 0, max: 100,
          ticks: { color: 'rgba(255,255,255,0.6)', font: { size: 10 } },
          grid:  { color: 'rgba(255,255,255,0.1)' }
        }
      },
      animation: { duration: 300 }
    }
  });

  startMonitor();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopMonitor();
    } else {
      // Fix #6: 标签页重新激活时恢复监控
      startMonitor();
    }
  });
}

function startMonitor() {
  if (monitorTimer) return;
  updateDockerStats();
  monitorTimer = setInterval(updateDockerStats, 3000);
}

function stopMonitor() {
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; }
}

function startStreamRefresh() {
  if (streamRefreshTimer) return;
  streamRefreshTimer = setInterval(() => {
    if (!document.hidden) loadStreams({ silent: true });
  }, 4000);
}

async function updateDockerStats() {
  try {
    const r = await fetch(`${API_BASE}/api/docker/stats`);
    const data = await r.json();
    if (!data.success) {
      document.getElementById('monitorStatus').textContent = '○ 离线';
      return;
    }

    const { container: ctn, host } = data.stats;

    const cpu = parseFloat((ctn.cpuPercent || '0%').replace('%', '')) || 0;
    const mem = parseFloat((ctn.memPercent || '0%').replace('%', '')) || 0;

    cpuHistory.push(cpu);
    memHistory.push(mem);
    if (cpuHistory.length > maxHistoryPoints) cpuHistory.shift();
    if (memHistory.length > maxHistoryPoints) memHistory.shift();

    if (performanceChart) {
      performanceChart.data.datasets[0].data = [...cpuHistory];
      performanceChart.data.datasets[1].data = [...memHistory];
      performanceChart.update('none');
    }

    // 容器指标
    document.getElementById('cpuValue').textContent      = ctn.cpuPercent;
    document.getElementById('memValue').textContent      = ctn.memPercent;
    document.getElementById('cpuBar').style.width        = Math.min(cpu, 100) + '%';
    document.getElementById('memBar').style.width        = Math.min(mem, 100) + '%';
    document.getElementById('netValue').textContent     = ctn.netIO;
    document.getElementById('uptimeValue').textContent   = ctn.uptime || '-';

    // 宿主机指标
    document.getElementById('hostCpuValue').textContent   = host.cpuPercent;
    document.getElementById('hostMemValue').textContent   = host.memPercent;
    document.getElementById('hostUptimeValue').textContent = host.uptime || '-';

    document.getElementById('monitorStatus').textContent = '● 实时';
  } catch (error) {
    console.error('获取监控数据失败:', error);
    document.getElementById('monitorStatus').textContent = '○ 离线';
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initMonitor);
} else {
  initMonitor();
}

// ─── Toast 通知（非阻塞）─────────────────────────────────────────────────────
let toastTimer = null;

function showToast(msg, type = 'success') {
  let toast = document.getElementById('toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'toast';
    document.body.appendChild(toast);
  }

  toast.textContent = msg;
  toast.className = `toast toast-${type}`;

  // 立即显示
  clearTimeout(toastTimer);
  toast.style.opacity = '1';
  toast.style.transform = 'translateX(-50%) translateY(0)';

  toastTimer = setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(-50%) translateY(-10px)';
  }, 2500);
}

// 错误专用（阻塞 alert，只在出错时使用）
function showError(msg) {
  showToast('❌ ' + msg, 'error');
}

// 成功提示（非阻塞）
function showSuccess(msg) {
  if (msg) showToast('✅ ' + msg, 'success');
}

// ─── 工具函数 ────────────────────────────────────────────────────────────────
function getStreamStatus(stream) {
  const isRunning = !!stream?.running;
  const retries = stream?.retries || 0;
  const isRetrying = !isRunning && retries > 0 && retries < MAX_GLOBAL_RETRIES;
  const isFailed = !isRunning && retries >= MAX_GLOBAL_RETRIES && !!stream?.lastError;

  if (isRunning) return { key: 'running', className: 'running', text: '运行中', isRunning: true };
  if (isRetrying) return { key: 'retrying', className: 'retrying', text: `重试中(${retries})`, isRunning: false };
  if (isFailed) return { key: 'failed', className: 'failed', text: '失败', isRunning: false };
  return { key: 'stopped', className: 'stopped', text: '已停止', isRunning: false };
}

function applyStreamPatch(id, patch) {
  const stream = allStreams.find(item => item.id === id);
  if (stream) Object.assign(stream, patch);
  renderStreamSummary();
}

function getVisibleStreams() {
  if (!streamSearchKeyword) return allStreams;
  return allStreams.filter(stream => stream.name.toLowerCase().includes(streamSearchKeyword));
}

function setItemPending(id, pending) {
  if (pending) pendingOperations.add(id);
  else pendingOperations.delete(id);
  renderStreamPage();
}

function setBatchPending(ids, pending) {
  ids.forEach(id => {
    if (pending) pendingOperations.add(id);
    else pendingOperations.delete(id);
  });
  renderStreamPage();
}

function clearSelection() {
  allStreams.forEach(stream => { stream._checked = false; });
  updateBatchButtons();
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}
