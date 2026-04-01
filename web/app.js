// API 基础地址
const API_BASE = `${window.location.protocol}//${window.location.hostname}:3000`;

// 全局变量
let flvPlayer    = null;
let testStreamRunning = false;
let allStreams   = [];   // 完整数据（含服务器返回的 running 状态）
let MAX_GLOBAL_RETRIES = 3; // Fix #9: 默认值，由 /api/config 启动时同步
let currentPage  = 1;
const PAGE_SIZE  = 10;
// MAX_GLOBAL_RETRIES 在第 8 行声明

// ─── 初始化 ────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  loadStreams();
  bindEvents();
  updateOutputUrl();
});

// ─── 事件绑定 ──────────────────────────────────────────────────────────────
function bindEvents() {
  document.getElementById('addStreamForm').addEventListener('submit', handleAddStream);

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
async function loadStreams() {
  try {
    // Fix #9: 启动时同步后端配置（maxRetries 等），避免前端硬编码与后端不同步
    const [configRes, streamsRes] = await Promise.all([
      fetch(`${API_BASE}/api/config`),
      fetch(`${API_BASE}/api/streams`)
    ]);
    if (configRes.ok) {
      const cfg = await configRes.json();
      if (cfg.success && cfg.config && cfg.config.maxRetries != null) {
        MAX_GLOBAL_RETRIES = cfg.config.maxRetries;
      }
    }
    const data = await streamsRes.json();
    allStreams = data.streams || [];
    // Fix #1: 用服务端 running 状态初始化 runningStreams，避免刷新后状态丢失
    runningStreams = new Set(allStreams.filter(s => s.running).map(s => s.id));
    renderStreamPage();
  } catch (error) {
    console.error('加载流列表失败:', error);
    showError('无法连接到服务器');
  }
}

// ─── 分页渲染 ───────────────────────────────────────────────────────────────
function renderStreamPage() {
  const container = document.getElementById('streamList');
  const start = (currentPage - 1) * PAGE_SIZE;
  const page  = allStreams.slice(start, start + PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(allStreams.length / PAGE_SIZE));

  if (allStreams.length === 0) {
    container.innerHTML = '<p class="empty-tip">暂无配置的流，请添加</p>';
    renderPagination(0, totalPages);
    document.getElementById('selectActions').style.display = 'none';
    return;
  }

  document.getElementById('selectActions').style.display = 'flex';

  container.innerHTML = page.map(stream => {
    // 计算状态：running=1 运行中，retry>0 重试中，retries=max 失败
    const isRunning  = !!stream.running;
    const isRetrying = !isRunning && stream.retries > 0 && stream.retries < MAX_GLOBAL_RETRIES;
    const isFailed   = !isRunning && !isRetrying && stream.retries >= MAX_GLOBAL_RETRIES;
    const statusClass = isRunning ? 'running' : (isRetrying ? 'retrying' : (isFailed ? 'failed' : 'stopped'));
    const statusText  = isRunning ? '运行中' : (isRetrying ? `重试中(${stream.retries})` : (isFailed ? '失败' : '已停止'));
    return `
    <div class="stream-item" data-id="${stream.id}">
      <div class="stream-check">
        <input type="checkbox" id="chk-${stream.id}" value="${stream.id}"
               onchange="onCheckChange()">
      </div>
      <div class="stream-info">
        <h3>${escapeHtml(stream.name)}</h3>
        <p>RTSP: ${escapeHtml(stream.rtspUrl)}</p>
        <p>FLV: <a href="${escapeHtml(stream.outputUrl)}" target="_blank" class="flv-link">${escapeHtml(stream.outputUrl)}</a></p>
        ${stream.lastError ? `<p class="stream-error">⚠️ ${escapeHtml(stream.lastError)}</p>` : ''}
      </div>
      <div class="stream-actions">
        <span class="status-badge ${statusClass}" id="status-${stream.id}">${statusText}</span>
        <button class="btn btn-sm toggle-btn ${isRunning ? 'btn-danger' : 'btn-success'}"
                id="toggle-${stream.id}"
                onclick="toggleStream('${stream.id}')">${isRunning ? '关闭' : '启动'}</button>
        <button class="btn btn-warning btn-sm" onclick="testStream('${stream.id}')">测试</button>
        <button class="btn btn-danger btn-sm" onclick="deleteStream('${stream.id}')">删除</button>
      </div>
    </div>`;
  }).join('');

  syncCheckboxes();
  renderPagination(totalPages);
  updateBatchButtons();
}

function renderPagination(totalPages) {
  const footer = document.getElementById('paginationFooter');
  if (!footer) return;

  if (allStreams.length === 0) {
    footer.innerHTML = '';
    return;
  }

  const total = allStreams.length;
  const start = (currentPage - 1) * PAGE_SIZE + 1;
  const end   = Math.min(currentPage * PAGE_SIZE, total);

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
  const totalPages = Math.max(1, Math.ceil(allStreams.length / PAGE_SIZE));
  currentPage = Math.max(1, Math.min(n, totalPages));
  renderStreamPage();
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
    if (chk) chk.checked = checked;
  });
  updateBatchButtons();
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
  const pageIds = allStreams.map(s => s.id);
  const checked = pageIds.filter(id => {
    const chk = document.getElementById(`chk-${id}`);
    return chk && chk.checked;
  });
  // 记录到 allStreams（翻页时保留）
  allStreams.forEach(s => {
    s._checked = !!document.getElementById(`chk-${s.id}`)?.checked;
  });
  const selectAll = document.getElementById('selectAll');
  if (selectAll) {
    selectAll.checked = checked.length === pageIds.length && pageIds.length > 0;
    selectAll.indeterminate = checked.length > 0 && checked.length < pageIds.length;
  }
}

function getSelectedIds() {
  return allStreams.filter(s => {
    const chk = document.getElementById(`chk-${s.id}`);
    return chk && chk.checked;
  }).map(s => s.id);
}

function updateBatchButtons() {
  const ids = getSelectedIds();
  const hasSelection = ids.length > 0;
  document.getElementById('batchStart').disabled = !hasSelection;
  document.getElementById('batchStop').disabled   = !hasSelection;
}

// ─── 批量操作 ───────────────────────────────────────────────────────────────
async function batchStart() {
  const ids = getSelectedIds();
  const body = ids.length > 0 ? JSON.stringify({ ids }) : '{}';
  try {
    const response = await fetch(`${API_BASE}/api/streams/batch/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    const result = await response.json();
    if (result.success) {
      showToast(`✅ 已启动 ${result.started} 个流`, 'success');
      loadStreams();
    } else {
      showToast('⚠️ 启动失败: ' + (result.error || ''), 'error');
    }
  } catch (e) { showToast('⚠️ 启动失败: ' + e.message, 'error'); }
}

async function batchStop() {
  const ids = getSelectedIds();
  const body = ids.length > 0 ? JSON.stringify({ ids }) : '{}';
  try {
    const response = await fetch(`${API_BASE}/api/streams/batch/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    const result = await response.json();
    if (result.success) {
      showToast(`✅ 已关闭 ${result.stopped} 个流`, 'success');
      loadStreams();
    } else {
      showToast('⚠️ 关闭失败: ' + (result.error || ''), 'error');
    }
  } catch (e) { showToast('⚠️ 关闭失败: ' + e.message, 'error'); }
}

// ─── 添加流 ─────────────────────────────────────────────────────────────────
async function handleAddStream(e) {
  e.preventDefault();
  const name      = document.getElementById('streamName').value.trim();
  const rtspUrl   = document.getElementById('rtspUrl').value.trim();
  const outputUrl = document.getElementById('outputUrl').value.trim();

  if (!name || !rtspUrl) { showError('请填写完整信息'); return; }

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
      loadStreams();
    } else {
      showError(result.error || '保存失败');
    }
  } catch (error) {
    showError('服务器错误: ' + error.message);
  }
}

// ─── 流启停 ─────────────────────────────────────────────────────────────────
let runningStreams = new Set();

async function toggleStream(id) {
  if (runningStreams.has(id)) {
    await stopStream(id);
  } else {
    await startStream(id);
  }
}

async function startStream(id) {
  try {
    const response = await fetch(`${API_BASE}/api/streams/${id}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    if (result.success) {
      runningStreams.add(id);
      showSuccess('流已启动: ' + result.playUrl);
      updateToggleButton(id, true);
      checkStreamStatus(id);
    } else {
      showError(result.error || '启动失败');
    }
  } catch (error) {
    showError('启动失败: ' + error.message);
  }
}

async function stopStream(id) {
  try {
    const response = await fetch(`${API_BASE}/api/streams/${id}/stop`, { method: 'POST' });
    const result = await response.json();
    if (result.success) {
      runningStreams.delete(id);
      showSuccess('流已停止');
      updateToggleButton(id, false);
    } else {
      showError(result.error || '停止失败');
    }
  } catch (error) {
    showError('停止失败: ' + error.message);
  }
}

function updateToggleButton(id, isRunning) {
  const btn    = document.getElementById(`toggle-${id}`);
  const badge  = document.getElementById(`status-${id}`);
  if (btn) {
    btn.textContent = isRunning ? '关闭' : '启动';
    btn.className   = isRunning ? 'btn btn-danger btn-sm toggle-btn'
                                : 'btn btn-success btn-sm toggle-btn';
  }
  if (badge) {
    badge.textContent = isRunning ? '运行中' : '已停止';
    badge.className   = isRunning ? 'status-badge running' : 'status-badge stopped';
  }
}

// ─── 删除流（无确认框）───────────────────────────────────────────────────────
async function deleteStream(id) {
  try {
    const response = await fetch(`${API_BASE}/api/streams/${id}`, { method: 'DELETE' });
    const result = await response.json();
    if (result.success) {
      // 从 allStreams 移除
      allStreams = allStreams.filter(s => s.id !== id);
      // 重新计算当前页
      const totalPages = Math.max(1, Math.ceil(allStreams.length / PAGE_SIZE));
      if (currentPage > totalPages) currentPage = totalPages;
      renderStreamPage();
    } else {
      showError('删除失败');
    }
  } catch (error) {
    showError('删除失败: ' + error.message);
  }
}

// ─── 检查流状态 ───────────────────────────────────────────────────────────────
async function checkStreamStatus(id) {
  try {
    const response = await fetch(`${API_BASE}/api/streams/${id}/status`);
    const result  = await response.json();
    const badge   = document.getElementById(`status-${id}`);
    if (badge) {
      badge.className = result.running ? 'status-badge running' : 'status-badge stopped';
      badge.textContent = result.running ? '运行中'
        : (result.retries > 0 ? `重连中(${result.retries})` : '已停止');
    }

    const toggleBtn = document.getElementById(`toggle-${id}`);
    if (toggleBtn) {
      toggleBtn.textContent = result.running ? '关闭' : '启动';
      toggleBtn.className = result.running
        ? 'btn btn-danger btn-sm toggle-btn'
        : 'btn btn-success btn-sm toggle-btn';
    }

    // 同步 allStreams（保持页面刷新后状态不丢失的关键）
    const stream = allStreams.find(s => s.id === id);
    if (stream) stream.running = result.running ? 1 : 0;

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
        btn.textContent = '📺 生成测试流';
        btn.className   = 'btn btn-info';
        showSuccess('测试流已停止');
      }
    } catch (e) { showError('停止失败: ' + e.message); }
  } else {
    btn.textContent = '⏳ 启动中...';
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
        btn.textContent = '⏹️ 停止测试流';
        btn.className   = 'btn btn-warning';
        document.getElementById('testUrl').value = res.playUrl;
        showSuccess(res.message);
        setTimeout(startTestPlay, 3000);
      } else {
        btn.textContent = '📺 生成测试流';
        showError(res.error || '启动失败');
      }
    } catch (e) {
      btn.disabled    = false;
      btn.textContent = '📺 生成测试流';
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
      updateDockerStats();
      startMonitor();
    }
  });
}

function startMonitor() {
  if (monitorTimer) return;
  monitorTimer = setInterval(updateDockerStats, 3000);
}

function stopMonitor() {
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; }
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
  showToast('✅ ' + msg, 'success');
}

// ─── 工具函数 ────────────────────────────────────────────────────────────────
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}
