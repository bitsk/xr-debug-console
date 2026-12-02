// SPDX-License-Identifier: GPL-3.0-or-later
import { mountReplay } from './replay.js';

const $ = s => document.querySelector(s);
const tokenInput = $('#token');
const root = $('#panel');
const SESSION_TOKEN_KEY = 'lumen_workbench_token';

let bearer = '';
let activePanel = 'monitor';
let revision = 0;
let stopPanel = null;
let watchTimer = null;
let sidebarTimer = null;

const PANEL_META = {
  monitor: { title: '实时监控与画面预览', eyebrow: 'TELEMETRY · OPTICAL PREVIEW' },
  settings: { title: '系统设置', eyebrow: 'AETHER · HARDWARE · PRIVACY' },
  desktop: { title: '空间桌面', eyebrow: 'HYPERSPACE WM · CLIPBOARD' },
  agent: { title: 'DSH 助手', eyebrow: 'CORTEX · A2XRUI CHOREOGRAPHY' },
  session: { title: '会话与设备', eyebrow: 'SESSION MANAGER · SYNAPSE' },
  files: { title: '媒体与日志', eyebrow: 'SANDBOXED TRANSFER' },
  replay: { title: '遥控与回放', eyebrow: 'ISOLATED 800 HZ VIRTUAL HMD' },
  terminal: { title: '开发者终端', eyebrow: 'OPT-IN AUTHENTICATED PTY' }
};

const AETHER_THEMES = {
  qingkong: { name: '晴空', desc: '澄亮蓝天 · 日间阅读', swatch: 'swatch-qingkong' },
  liuxia: { name: '流霞', desc: '金橙晚霞 · 柔和云海', swatch: 'swatch-liuxia' },
  xingye: { name: '星野', desc: '银河繁星 · 深色护眼', swatch: 'swatch-xingye' },
  lingtou: { name: '灵透', desc: '实景透视 · 暗光自适应', swatch: 'swatch-lingtou' }
};

const COMPANION_SKINS = [
  { id: 'optical_crystal_core', name: '澄光晶核', icon: '◆' },
  { id: 'origami_sky_bird', name: '折纸晶鸟', icon: '✦' },
  { id: 'porcelain_spirit', name: '瓷釉小宠', icon: '◎' },
  { id: 'light_only', name: '纯光影', icon: '○' }
];

const CONTROL_LABELS = {
  wifi: 'Wi-Fi 无线网络',
  bluetooth: '蓝牙连接',
  mute: '扬声器静音',
  power_saver: '低功耗节能模式',
  passthrough: '实景透视（灵透）',
  double_tap: '双敲头显切换透视',
  convergence: '观影全屏自动收敛伴生体',
  snapshot_access: '允许空间助手申请受保护窗口快照'
};

const AUDIT_OUTCOMES = {
  approved: { text: '用户物理批准', tone: 'pill-ok' },
  delivered: { text: '已交付只读快照', tone: 'pill-accent' },
  requested: { text: '等待物理确认', tone: 'pill-warn' },
  cancelled: { text: '已取消', tone: '' },
  disconnected: { text: '请求端断开', tone: '' },
  physical_controller_unavailable: { text: '无物理手柄拒绝', tone: 'pill-warn' },
  rehearsal_selected: { text: '隔离演练（未授权）', tone: '' }
};

const REALM_NAMES = {
  waydroid: '本地虚拟安卓（Waydroid）',
  phone: '实体手机互联',
  cloud_android: '云端虚拟安卓',
  windows: '局域网 Windows 桌面',
  macos: '局域网 macOS 桌面'
};

function el(tag, text = null, props = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  Object.assign(node, props);
  return node;
}

function setNotice(msg, isOk = false) {
  const box = $('#notice');
  const text = msg == null ? '' : (msg.message ?? String(msg));
  box.textContent = text;
  box.classList.toggle('notice-ok', Boolean(text && isOk));
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MiB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GiB';
}

function normalizePreset(value) {
  return String(value ?? '').replace(/^aether\./, '');
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function makeButton(label, onClick, variant = 'btn-secondary') {
  const btn = el('button', label, { type: 'button', className: 'btn ' + variant });
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      setNotice('');
      await onClick(btn);
    } catch (err) {
      setNotice(err);
    } finally {
      btn.disabled = false;
    }
  };
  return btn;
}

function makeCard(parent, title, subtitle = null, rightNode = null) {
  const sec = el('section', null, { className: 'card' });
  const head = el('div', null, { className: 'card-head' });
  const left = el('div');
  left.append(el('h2', title));
  if (subtitle) left.append(el('p', subtitle, { className: 'card-sub' }));
  head.append(left);
  if (rightNode) head.append(rightNode);
  sec.append(head);
  parent.append(sec);
  return sec;
}

async function callApi(path, data, opts = {}) {
  const headers = { Authorization: 'Bearer ' + bearer, ...(opts.headers || {}) };
  let body = opts.body;
  if (body === undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(data ?? {});
  }
  const res = await fetch(path, {
    method: 'POST',
    cache: 'no-store',
    signal: opts.signal,
    headers,
    body
  });
  if (!res.ok) {
    let message = 'HTTP ' + res.status;
    try {
      const parsed = await res.json();
      if (parsed?.error) message = parsed.error;
    } catch {}
    throw new Error(message);
  }
  return res;
}

async function request(path, data = {}, opts = {}) {
  const parsed = await (await callApi(path, data, opts)).json();
  if (parsed && parsed.ok === false) {
    throw new Error(parsed.error || '操作被服务拒绝');
  }
  return parsed;
}

/* ---------- 1. Monitor & Live Preview ---------- */
function drawGpuChart(canvas, frames) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(canvas.clientWidth || 560, 260);
  const h = Math.max(canvas.clientHeight || 150, 120);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const pad = { l: 42, r: 14, t: 14, b: 22 };
  const pw = w - pad.l - pad.r;
  const ph = h - pad.t - pad.b;
  const values = frames.map(f => Number(f.gpu_ms)).filter(Number.isFinite);
  const maxVal = Math.max(16, ...values, 14.5);

  const yOf = ms => pad.t + ph * (1 - Math.min(ms, maxVal) / maxVal);

  // Budget guide lines (90 Hz = 11.11ms, 72 Hz = 13.89ms)
  const guides = [
    { ms: 13.89, label: '72Hz 13.9ms', color: 'rgba(245, 158, 11, 0.55)' },
    { ms: 11.11, label: '90Hz 11.1ms', color: 'rgba(56, 189, 248, 0.45)' }
  ];
  ctx.font = '11px ui-monospace, monospace';
  for (const g of guides) {
    const y = yOf(g.ms);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = g.color;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(w - pad.r, y);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = g.color;
    ctx.fillText(g.label, w - pad.r - 82, y - 4);
  }

  // Y-axis ticks
  ctx.fillStyle = '#64748b';
  for (const tick of [0, Math.round(maxVal / 2), Math.round(maxVal)]) {
    const y = yOf(tick);
    ctx.fillText(tick + 'ms', 4, y + 4);
  }

  if (values.length < 2) {
    ctx.fillStyle = '#64748b';
    ctx.fillText('等待连续 GPU 帧采样…', pad.l + 12, pad.t + ph / 2);
    return;
  }

  const xOf = idx => pad.l + (pw * idx) / (values.length - 1);

  // Area fill
  const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ph);
  grad.addColorStop(0, 'rgba(56, 189, 248, 0.35)');
  grad.addColorStop(1, 'rgba(56, 189, 248, 0.02)');
  ctx.beginPath();
  ctx.moveTo(xOf(0), pad.t + ph);
  values.forEach((v, i) => ctx.lineTo(xOf(i), yOf(v)));
  ctx.lineTo(xOf(values.length - 1), pad.t + ph);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // Line stroke
  ctx.beginPath();
  values.forEach((v, i) => (i === 0 ? ctx.moveTo(xOf(i), yOf(v)) : ctx.lineTo(xOf(i), yOf(v))));
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2;
  ctx.stroke();
}

function renderMonitor(dest) {
  const wrap = el('div', null, { className: 'panel-grid' });
  dest.append(wrap);

  // KPI Row
  const kpiRow = el('div', null, { className: 'grid-4' });
  const makeKpi = (label, foot) => {
    const tile = el('div', null, { className: 'kpi-tile' });
    const val = el('div', '—', { className: 'kpi-value' });
    const f = el('div', foot, { className: 'kpi-foot' });
    tile.append(el('div', label, { className: 'kpi-label' }), val, f);
    kpiRow.append(tile);
    return { val, foot: f };
  };
  const kHz = makeKpi('实测完成刷新率', 'KMS 物理完成计数');
  const kGpu = makeKpi('最新 GPU 耗时', 'Adreno 650 硬件时间戳');
  const kP95 = makeKpi('近 60 帧 GPU P95', '目标 <= 13.89 ms @ 72Hz');
  const kMode = makeKpi('固定注视点渲染', '等待合成器状态');
  wrap.append(kpiRow);

  // Frame-time chart card
  const chartPill = el('span', '采样中', { className: 'pill pill-accent' });
  const chartCard = makeCard(wrap, 'GPU 帧耗时实时波形（近 60 帧）', '虚线标示 72 Hz（13.89 ms）与 90 Hz（11.11 ms）单帧预算红线', chartPill);
  const chartBox = el('div', null, { className: 'chart-box' });
  const chartCanvas = el('canvas');
  chartBox.append(chartCanvas);
  chartCard.append(chartBox);

  // On-demand Optical / Camera Preview
  const sources = [
    { id: 'display', label: '头显左眼画面' },
    { id: '4', label: '彩色透视 · 左' },
    { id: '5', label: '彩色透视 · 右' },
    { id: '0', label: '跟踪相机 1' },
    { id: '1', label: '跟踪相机 2' },
    { id: '2', label: '跟踪相机 3' },
    { id: '3', label: '跟踪相机 4' }
  ];
  let selectedSource = 'display';
  let previewOn = false;
  let closed = false;
  let timer = null;
  const abort = new AbortController();

  const resBadge = el('span', '未拉流 · 0 GPU 开销', { className: 'pill' });
  const previewCard = makeCard(wrap, '按需实时画面与相机预览', '未开启预览时后端保持零采样、零编码器休眠状态', resBadge);

  const toolbar = el('div', null, { className: 'row-between' });
  const tabBar = el('div', null, { className: 'source-tabs' });
  const tabButtons = [];
  for (const src of sources) {
    const b = el('button', src.label, {
      type: 'button',
      className: 'source-tab' + (src.id === selectedSource ? ' active' : '')
    });
    b.onclick = () => {
      selectedSource = src.id;
      tabButtons.forEach(x => x.classList.toggle('active', x === b));
    };
    tabButtons.push(b);
    tabBar.append(b);
  }
  const controls = el('div', null, { className: 'row' });
  const toggleBtn = el('button', '开始实时预览', { type: 'button', className: 'btn btn-primary' });
  const snapBtn = el('button', '保存当前帧 PNG', { type: 'button', className: 'btn btn-secondary', disabled: true });
  controls.append(toggleBtn, snapBtn);
  toolbar.append(tabBar, controls);
  previewCard.append(toolbar);

  const stage = el('div', null, { className: 'preview-stage' });
  const placeholder = el('div', '选择画面来源后点击「开始实时预览」即可查看头显或相机画面。', { className: 'preview-placeholder' });
  const previewCanvas = el('canvas', null, { hidden: true });
  stage.append(placeholder, previewCanvas);
  previewCard.append(stage);

  toggleBtn.onclick = () => {
    previewOn = !previewOn;
    toggleBtn.textContent = previewOn ? '停止预览' : '开始实时预览';
    toggleBtn.className = 'btn ' + (previewOn ? 'btn-danger' : 'btn-primary');
    placeholder.hidden = previewOn;
    previewCanvas.hidden = !previewOn;
    if (!previewOn) {
      resBadge.textContent = '未拉流 · 0 GPU 开销';
      resBadge.className = 'pill';
      snapBtn.disabled = true;
    }
  };

  snapBtn.onclick = () => {
    if (!previewCanvas.width) return;
    previewCanvas.toBlob(blob => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = el('a', null, {
        href: url,
        download: `lumen-${selectedSource}-${Date.now()}.png`
      });
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
  };

  async function poll() {
    try {
      const m = await (await callApi('/api/monitor', { action: 'state' }, { signal: abort.signal })).json();
      const frames = Array.isArray(m.frames) ? m.frames : [];
      const gpus = frames.map(f => Number(f.gpu_ms)).filter(Number.isFinite);
      const latestGpu = gpus.at(-1);
      const sorted = gpus.slice().sort((a, b) => a - b);
      const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null;

      kHz.val.textContent = m.completed_hz == null ? '—' : m.completed_hz.toFixed(1) + ' Hz';
      kGpu.val.textContent = latestGpu == null ? '—' : latestGpu.toFixed(2) + ' ms';
      kP95.val.textContent = p95 == null ? '—' : p95.toFixed(2) + ' ms';
      kMode.val.textContent = m.ffr == null ? '—' : m.ffr.enabled ? '已开启' : m.ffr.available ? '已关闭' : '硬件未提供';
      kMode.foot.textContent = [m.mode, m.phase].filter(Boolean).join(' · ');
      chartPill.textContent = frames.length ? `已采样 ${frames.length} 帧` : '等待新帧';
      drawGpuChart(chartCanvas, frames);
      updateSidebarTelemetry(m.completed_hz, latestGpu);

      if (previewOn) {
        const src = selectedSource;
        const payload = src === 'display' ? { action: 'display' } : { action: 'camera', camera: Number(src) };
        const frame = await (await callApi('/api/monitor', payload, { signal: abort.signal })).json();
        if (previewOn && src === selectedSource && !closed && frame.rgb) {
          const raw = atob(frame.rgb);
          previewCanvas.width = frame.width;
          previewCanvas.height = frame.height;
          const ctx = previewCanvas.getContext('2d');
          const img = ctx.createImageData(frame.width, frame.height);
          for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
            img.data[j] = raw.charCodeAt(i);
            img.data[j + 1] = raw.charCodeAt(i + 1);
            img.data[j + 2] = raw.charCodeAt(i + 2);
            img.data[j + 3] = 255;
          }
          ctx.putImageData(img, 0, 0);
          resBadge.textContent = `实时流 · ${frame.width}×${frame.height}`;
          resBadge.className = 'pill pill-ok';
          snapBtn.disabled = false;
        }
      }
      if (!closed) setNotice('');
    } catch (err) {
      if (!closed && err.name !== 'AbortError') setNotice(err);
    }
    if (!closed) timer = setTimeout(poll, 1000);
  }

  poll();
  return () => {
    closed = true;
    clearTimeout(timer);
    abort.abort();
  };
}

/* ---------- 2. System Settings ---------- */
async function renderSettings(dest) {
  const wrap = await request('/api/settings', { action: 'state' });
  const s = wrap.result || {};
  const activeKey = normalizePreset(s.active_theme);

  const applySetting = async (action, value, feedback = '') => {
    await request('/api/settings', { action, value });
    await show('settings');
    if (feedback) setNotice(feedback, true);
  };

  const grid = el('div', null, { className: 'panel-grid' });
  dest.append(grid);

  // Card 1: Aether Themes & 3D Companion
  const saveBtn = makeButton('保存当前天象方案', () => applySetting('save', null, '当前天象组合已保存'), 'btn-secondary btn-sm');
  const visualCard = makeCard(grid, '天象主题与 3D 伴生体', '实时同步头显光学玻璃色调、GTK 深浅主题与空间伴生体形态', saveBtn);

  const themeGrid = el('div', null, { className: 'theme-grid' });
  const presets = Array.isArray(s.presets) && s.presets.length ? s.presets : Object.keys(AETHER_THEMES);
  for (const preset of presets) {
    const key = normalizePreset(preset);
    const meta = AETHER_THEMES[key] || { name: preset, desc: '自定义天象', swatch: 'swatch-default' };
    const cardBtn = el('button', null, {
      type: 'button',
      className: `theme-card ${meta.swatch}${key === activeKey ? ' active' : ''}`
    });
    cardBtn.append(
      el('strong', meta.name + (key === activeKey ? ' · 当前' : '')),
      el('small', meta.desc)
    );
    cardBtn.onclick = async () => {
      cardBtn.disabled = true;
      try {
        await applySetting('preset', preset, `已切换至「${meta.name}」天象`);
      } catch (err) {
        setNotice(err);
        cardBtn.disabled = false;
      }
    };
    themeGrid.append(cardBtn);
  }
  visualCard.append(themeGrid);

  const skinGrid = el('div', null, { className: 'skin-grid' });
  for (const skin of COMPANION_SKINS) {
    const b = el('button', null, {
      type: 'button',
      className: 'skin-card' + (s.skin === skin.id ? ' active' : '')
    });
    b.append(el('span', skin.icon, { className: 'skin-icon' }), el('span', skin.name));
    b.onclick = async () => {
      b.disabled = true;
      try {
        await applySetting('skin', skin.id, `伴生体已切换为「${skin.name}」`);
      } catch (err) {
        setNotice(err);
        b.disabled = false;
      }
    };
    skinGrid.append(b);
  }
  visualCard.append(skinGrid);

  if (Array.isArray(s.saved) && s.saved.length) {
    const savedRow = el('div', null, { className: 'chip-bar' });
    savedRow.append(el('span', '已保存快照：', { className: 'field-label' }));
    for (const savedName of s.saved) {
      const chip = el('button', savedName, { type: 'button', className: 'chip' });
      chip.onclick = () => applySetting('restore', savedName, `已恢复主题「${savedName}」`);
      savedRow.append(chip);
    }
    visualCard.append(el('div', null, { className: 'row' }));
    visualCard.append(savedRow);
  }

  // Row 2: Device Switches + Sliders & Privacy Audit
  const twoCol = el('div', null, { className: 'grid-2' });
  grid.append(twoCol);

  const hwCard = makeCard(twoCol, '硬件控制与隐私开关', '直接复用 xr-settingsd 服务状态，无冗余协议');
  const list = el('div', null, { className: 'setting-list' });

  for (const [key, val] of Object.entries(s.levels || {})) {
    const min = key === 'brightness' ? 1 : 0;
    const label = key === 'volume' ? '扬声器音量' : key === 'brightness' ? '屏幕亮度' : key;
    const box = el('div', null, { className: 'slider-block' });
    const head = el('div', null, { className: 'slider-head' });
    const readout = el('span', `${val}%`, { className: 'mono' });
    head.append(el('strong', label), readout);
    const range = el('input', null, { type: 'range', min, max: 100, value: val });
    range.oninput = () => { readout.textContent = range.value + '%'; };
    range.onchange = async () => {
      range.disabled = true;
      try {
        await applySetting(key, Number(range.value), `${label}已调整至 ${range.value}%`);
      } catch (err) {
        setNotice(err);
        range.disabled = false;
      }
    };
    box.append(head, range);
    list.append(box);
  }

  const allToggles = {
    ...(s.controls || {}),
    convergence: s.fullscreen_convergence,
    snapshot_access: s.snapshot_access
  };
  for (const [key, val] of Object.entries(allToggles)) {
    if (typeof val !== 'boolean') continue;
    const item = el('div', null, { className: 'setting-item' });
    const sw = el('button', null, {
      type: 'button',
      className: 'switch-btn',
      ariaLabel: CONTROL_LABELS[key] || key
    });
    sw.setAttribute('aria-pressed', String(val));
    sw.onclick = async () => {
      sw.disabled = true;
      try {
        await applySetting(key, !val);
      } catch (err) {
        setNotice(err);
        sw.disabled = false;
      }
    };
    item.append(el('span', CONTROL_LABELS[key] || key, { className: 'setting-item-title' }), sw);
    list.append(item);
  }
  hwCard.append(list);

  // Snapshot Audit Ledger
  const events = Array.isArray(s.snapshot_events) ? s.snapshot_events : [];
  const auditCard = makeCard(
    twoCol,
    '受保护快照审计账本',
    `保留本次会话最近 64 条 Tier-2 授权决策（共 ${events.length} 条）`
  );
  if (!events.length) {
    auditCard.append(el('div', '本次会话尚无快照授权请求记录。', { className: 'empty-state' }));
  } else {
    const auditList = el('div', null, { className: 'audit-list' });
    for (const entry of events.slice().reverse()) {
      const [seq, outcome] = Array.isArray(entry) ? entry : [entry?.seq ?? '—', String(entry)];
      const meta = AUDIT_OUTCOMES[outcome] || { text: outcome, tone: '' };
      const row = el('div', null, { className: 'setting-item' });
      row.append(
        el('span', `#${seq}`, { className: 'mono' }),
        el('span', meta.text, { className: 'pill ' + meta.tone })
      );
      auditList.append(row);
    }
    auditCard.append(auditList);
  }
}

/* ---------- 3. Spatial Desktop ---------- */
async function renderDesktop(dest) {
  const state = await request('/api/desktop', { action: 'state' });
  const windows = Array.isArray(state.windows) ? state.windows : [];
  const wm = intent => request('/api/desktop', { action: 'window', intent });

  const grid = el('div', null, { className: 'panel-grid' });
  dest.append(grid);

  const arrangeBtn = makeButton('一键并排排列', async () => {
    const slice = windows.slice(0, 4);
    if (slice.length < 2) throw new Error('至少需要两扇打开的窗口才能并排排列');
    await wm({
      intent: 'layout',
      windows: slice.map((w, i) => ({
        surface_id: w.surface_id,
        window_server_generation: w.window_server_generation,
        position_m: [(i - (slice.length - 1) / 2) * 0.65, w.position_m[1], w.position_m[2]]
      }))
    });
    await show('desktop');
    setNotice('已完成空间窗口并排整理', true);
  }, 'btn-primary btn-sm');

  const winCard = makeCard(grid, `活动空间窗口（${windows.length}）`, '置顶、视野居中、关闭窗口或快速拉起应用', arrangeBtn);

  if (!windows.length) {
    winCard.append(el('div', '当前空间桌面没有打开的应用窗口。', { className: 'empty-state' }));
  } else {
    const list = el('div', null, { className: 'setting-list' });
    for (const w of windows) {
      const id = { surface_id: w.surface_id, window_server_generation: w.window_server_generation };
      const pos = Array.isArray(w.position_m) ? w.position_m.map(n => Number(n).toFixed(2)).join(', ') : '—';
      const item = el('div', null, { className: 'item-card' });
      const meta = el('div', null, { className: 'item-meta' });
      const titleRow = el('div', null, { className: 'item-title' });
      titleRow.append(el('span', w.title || w.app_id || w.surface_id));
      if (w.focused) titleRow.append(el('span', '当前焦点', { className: 'pill pill-accent' }));
      meta.append(titleRow, el('div', `${w.app_id || 'window'} · 空间坐标 (${pos}) m`, { className: 'item-sub mono' }));

      const btns = el('div', null, { className: 'row' });
      btns.append(
        makeButton('置顶聚焦', async () => {
          await wm({ ...id, intent: 'focus' });
          await show('desktop');
        }, 'btn-secondary btn-sm'),
        makeButton('视野居中', async () => {
          const nextPos = w.position_m.slice();
          nextPos[0] = 0;
          await wm({ ...id, intent: 'move', position_m: nextPos });
          await show('desktop');
        }, 'btn-secondary btn-sm'),
        makeButton('关闭', async () => {
          await wm({ ...id, intent: 'close' });
          await show('desktop');
        }, 'btn-danger btn-sm')
      );
      item.append(meta, btns);
      list.append(item);
    }
    winCard.append(list);
  }

  // Quick Launch Bar
  const quickChips = el('div', null, { className: 'chip-bar' });
  for (const app of [
    { label: '空间设置', id: 'org.openkylin.XRSettings' },
    { label: '空间文件', id: 'org.openkylin.XRFiles' },
    { label: '空间影院', id: 'org.openkylin.XRCinema' },
    { label: 'Pluma 文本', id: 'pluma' }
  ]) {
    const chip = el('button', '+ 启动 ' + app.label, { type: 'button', className: 'chip' });
    chip.onclick = async () => {
      try {
        await wm({ intent: 'launch', app_id: app.id });
        setNotice(`已发送启动请求：${app.label}`, true);
        setTimeout(() => show('desktop'), 800);
      } catch (err) {
        setNotice(err);
      }
    };
    quickChips.append(chip);
  }
  const launchInput = el('input', null, { placeholder: '输入自定义应用 ID（如 firefox、qterminal、pluma）' });
  const launchRow = el('div', null, { className: 'input-group' });
  launchRow.append(launchInput, makeButton('启动应用', async () => {
    const appId = launchInput.value.trim();
    if (!appId) throw new Error('请输入要启动的应用 ID');
    await wm({ intent: 'launch', app_id: appId });
    launchInput.value = '';
    setNotice(`已发送启动请求：${appId}`, true);
  }, 'btn-primary'));

  const launchBox = el('div', null, { className: 'panel-grid' });
  launchBox.append(quickChips, launchRow);
  winCard.append(el('div', null, { className: 'card-head' }), launchBox);

  // Text & Clipboard Card
  const clipCard = makeCard(grid, '跨端文本输入与剪贴板协同', '在电脑键盘上直接向头显焦点窗口打字，或双向同步会话剪贴板');
  const textArea = el('textarea', null, { ariaLabel: '输入文本', placeholder: '在此输入要发送到头显焦点窗口的文字或剪贴板内容（Ctrl+Enter 直接发送）…' });
  const sendText = async () => {
    await request('/api/desktop', { action: 'text', text: textArea.value });
    setNotice('已输入至头显焦点窗口', true);
  };
  textArea.onkeydown = e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendText().catch(setNotice);
    }
  };
  const clipActions = el('div', null, { className: 'row' });
  clipActions.append(
    makeButton('直接输入到焦点窗', sendText, 'btn-primary'),
    makeButton('写入头显剪贴板', async () => {
      await request('/api/desktop', { action: 'clipboard-write', text: textArea.value });
      setNotice('已写入头显会话剪贴板', true);
    }, 'btn-secondary'),
    makeButton('读取头显剪贴板', async () => {
      const res = await request('/api/desktop', { action: 'clipboard-read' });
      textArea.value = res.text || '';
      setNotice('已拉取头显剪贴板内容', true);
    }, 'btn-ghost')
  );
  clipCard.append(textArea, el('div', null, { className: 'card-head' }), clipActions);
}

/* ---------- 4. DSH Cognitive Agent ---------- */
async function renderAgent(dest) {
  const layout = el('div', null, { className: 'agent-layout' });
  dest.append(layout);

  const chatCard = makeCard(layout, '知微 · DSH 空间智能体', '直连受管 xros profile，实时流式呈现 Cordis 工具调用与空间编舞执行结果');
  const feed = el('div', null, { className: 'chat-feed', ariaLive: 'polite' });
  const emptyHint = el('div', '发送自然语言指令让空间智能体为你切换天象、整理多窗布局、弹出 A2XRUI 控制卡或诊断系统状态。', { className: 'chat-empty' });
  feed.append(emptyHint);

  const prompts = [
    '切换到星野天象，准备夜间阅读',
    '把当前打开的窗口并排居中整理好',
    '打开阅读空间环境调节卡片',
    '检查当前空间窗口与天象状态'
  ];
  const chipBar = el('div', null, { className: 'chip-bar' });
  const input = el('textarea', null, { placeholder: '输入空间指令，例如「切到流霞并整理窗口」（Enter 发送，Shift+Enter 换行）…' });
  for (const samplePrompt of prompts) {
    const c = el('button', samplePrompt, { type: 'button', className: 'chip' });
    c.onclick = () => { input.value = samplePrompt; input.focus(); };
    chipBar.append(c);
  }

  const ctrl = new AbortController();
  stopPanel = () => ctrl.abort();

  const sendPrompt = async () => {
    const promptText = input.value.trim();
    if (!promptText) return;
    emptyHint.remove();
    feed.append(el('div', promptText, { className: 'chat-msg chat-user' }));
    input.value = '';
    feed.scrollTop = feed.scrollHeight;

    const replyBox = el('div', '正在思考并调度空间工具…', { className: 'chat-msg chat-assistant' });
    feed.append(replyBox);
    feed.scrollTop = feed.scrollHeight;

    const response = await callApi('/api/dsh', { prompt: promptText }, { signal: ctrl.signal });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    let finalText = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      pending += part.value;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === 'tool_call') {
          const pill = el('div', `⚡ 调用工具 ${ev.tool} (${ev.id})`, { className: 'chat-tool' });
          feed.insertBefore(pill, replyBox);
        } else if (ev.type === 'tool_result') {
          const pill = el('div', `✓ 工具完成 ${ev.id} · ${ev.status}`, { className: 'chat-tool' });
          feed.insertBefore(pill, replyBox);
        } else if (ev.type === 'final') {
          finalText = ev.text || '执行完成。';
          replyBox.textContent = finalText;
        } else if (ev.error) {
          replyBox.textContent = '执行失败：' + ev.error;
        }
        feed.scrollTop = feed.scrollHeight;
      }
    }
    if (!finalText && replyBox.textContent.startsWith('正在思考')) {
      replyBox.textContent = '空间编舞流已结束。';
    }
  };

  const sendBtn = makeButton('发送指令', sendPrompt, 'btn-primary');
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendBtn.click();
    }
  };

  const actionRow = el('div', null, { className: 'row-between' });
  actionRow.append(el('span', '零重绘保障：仅更新变换矩阵与声明式微件', { className: 'card-sub' }), sendBtn);
  chatCard.append(feed, chipBar, input, el('div', null, { className: 'card-head' }), actionRow);

  // Side Telemetry Card
  const zeroBadge = el('span', '监测中', { className: 'pill pill-ok' });
  const statCard = makeCard(layout, 'A2XRUI 微件与零重绘监控', '每秒采样 WM 语义状态', zeroBadge);
  const kpiList = el('div', null, { className: 'setting-list' });
  const makeStatRow = title => {
    const row = el('div', null, { className: 'setting-item' });
    const val = el('span', '—', { className: 'mono' });
    row.append(el('span', title, { className: 'setting-item-title' }), val);
    kpiList.append(row);
    return val;
  };
  const voice = makeStatRow('头显语音');
  const vCommits = makeStatRow('客户端 SHM 提交总数');
  const vDelta = makeStatRow('本秒重绘增量');
  const vTx = makeStatRow('场景原子事务数');
  const widgets = el('ul', null, { className: 'setting-list' });
  statCard.append(kpiList, widgets);

  let prevCommits = null;
  let busy = false;
  const sample = async () => {
    if (busy || ctrl.signal.aborted) return;
    busy = true;
    try {
      const [s, v] = await Promise.all([
        request('/api/desktop', { action: 'state' }, { signal: ctrl.signal }),
        request('/api/device', { action: 'voice' }, { signal: ctrl.signal }).catch(() => null)
      ]);
      voice.textContent = v == null ? '状态不可用' : v.listening ? '倾听中' : v.working ? '执行中' : v.asr_available ? '可按住说话' : '可使用文字或快捷指令';
      const cur = s.stats?.shm_commits;
      const delta = prevCommits == null || cur == null ? 0 : cur - prevCommits;
      vCommits.textContent = cur == null ? '—' : String(cur);
      vDelta.textContent = String(delta);
      vTx.textContent = String(s.stats?.scene_transactions ?? '—');
      zeroBadge.textContent = delta === 0 ? '零重绘正常' : `+${delta} 次提交`;
      zeroBadge.className = 'pill ' + (delta === 0 ? 'pill-ok' : 'pill-warn');
      const outlines = s.widget_outline || [];
      widgets.replaceChildren(...outlines.map(w => el('li', [w.container, ...(w.widgets || [])].join(' · '))));
      if (!outlines.length) widgets.append(el('li', '当前无活跃空间微件'));
      prevCommits = cur;
    } catch {}
    busy = false;
  };
  await sample();
  if (!ctrl.signal.aborted) watchTimer = setInterval(sample, 1000);
}

/* ---------- 5. Session & Synapse ---------- */
async function renderSession(dest) {
  const [s, syn] = await Promise.all([
    request('/api/session', { action: 'state' }),
    request('/api/synapse', { op: 'status' })
  ]);

  const grid = el('div', null, { className: 'panel-grid' });
  dest.append(grid);

  const mgr = s.manager || {};
  const modePill = el('span', mgr.display_mode || 'native', { className: 'pill pill-accent' });
  const sesCard = makeCard(grid, '会话管理器与双切片隔离', '实时渲染层（xr-realtime.slice）与认知服务层（xr-cognitive.slice）物理隔离', modePill);

  if (Array.isArray(mgr.display_modes) && mgr.display_modes.length > 1) {
    const seg = el('div', null, { className: 'segmented' });
    for (const mode of mgr.display_modes) {
      const b = el('button', mode, {
        type: 'button',
        className: mode === mgr.display_mode ? 'active' : ''
      });
      b.onclick = async () => {
        b.disabled = true;
        try {
          await request('/api/session', { action: 'switch', mode });
          await show('session');
          setNotice(`已切换显示模式：${mode}`, true);
        } catch (err) {
          setNotice(err);
          b.disabled = false;
        }
      };
      seg.append(b);
    }
    const modeRow = el('div', null, { className: 'setting-item' });
    modeRow.append(el('span', '显示会话模式切换', { className: 'setting-item-title' }), seg);
    sesCard.append(modeRow);
  }

  for (const name of ['xr-realtime.slice', 'xr-cognitive.slice']) {
    const row = el('div', null, { className: 'setting-item' });
    const slice = s[name];
    row.append(el('span', name), el('span', slice?.present ? formatBytes(slice.memory_bytes) : '未驻留'));
    sesCard.append(row);
  }
  for (const unit of s.services || []) {
    const row = el('div', null, { className: 'row-between' });
    row.append(el('span', unit.Id), el('span', unit.SubState || unit.ActiveState, { className: 'pill' }));
    sesCard.append(row);
  }

  const tests = makeCard(grid, '音频与手柄自检', '麦克风采样半秒，仅显示电平');
  const buttons = el('div', null, { className: 'chip-bar' });
  const result = el('p', '', { ariaLive: 'polite' });
  for (const [label, action, hand] of [
    ['播放提示音', 'speaker'], ['测麦克风电平', 'microphone'],
    ['左手微震', 'haptic', 'left'], ['右手微震', 'haptic', 'right']
  ]) {
    buttons.append(makeButton(label, async () => {
      const r = await request('/api/device', { action, hand });
      result.textContent = action === 'speaker' ? '提示音已播放' : action === 'haptic'
        ? label + '指令已提交' : r.rms > 0 ? '麦克风电平 ' + (20 * Math.log10(r.rms)).toFixed(1) + ' dBFS' : '录到静音';
    }));
  }
  tests.append(buttons, result);

  // Synapse 5 Realms
  const realms = Array.isArray(syn.realms) ? syn.realms : [];
  const synCard = makeCard(grid, '灵犀 · Synapse 异构融合五域', '本地虚拟安卓、实体手机与跨端桌面点对点加密接入与按需冻结回收');
  const realmGrid = el('div', null, { className: 'grid-2' });
  for (const r of realms) {
    const card = el('div', null, { className: 'item-card' });
    const meta = el('div', null, { className: 'item-meta' });
    const stateText = r.state || '未连接';
    const pillClass = r.state === 'active' ? 'pill-ok' : r.state === 'frozen' ? 'pill-warn' : '';
    const title = el('div', null, { className: 'item-title' });
    title.append(
      el('span', REALM_NAMES[r.realm] || r.realm),
      el('span', stateText, { className: 'pill ' + pillClass })
    );
    meta.append(title, el('div', `域标识：${r.realm}`, { className: 'item-sub mono' }));
    card.append(meta);

    if (r.state) {
      const actions = el('div', null, { className: 'row' });
      const schedule = async nextState => {
        await request('/api/synapse', { op: 'schedule', realm: r.realm, state: nextState });
        await show('session');
      };
      actions.append(
        makeButton('冻结省电', () => schedule('frozen'), 'btn-ghost btn-sm'),
        makeButton('立即唤醒', () => schedule('active'), 'btn-secondary btn-sm')
      );
      card.append(actions);
    }
    realmGrid.append(card);
  }
  synCard.append(realmGrid);
}

/* ---------- 6. Sandboxed Files & Logs ---------- */
async function renderFiles(dest) {
  const twoCol = el('div', null, { className: 'grid-2' });
  dest.append(twoCol);

  for (const lib of [
    { id: 'media', title: '用户媒体库（Videos）', desc: '上传影片至空间影院或下载本机录屏 MP4（单文件 <= 512 MiB）' },
    { id: 'logs', title: '会话诊断日志（Logs）', desc: '只读查看与下载头显运行时日志与性能追踪报告' }
  ]) {
    const card = makeCard(twoCol, lib.title, lib.desc);
    const body = el('div');
    card.append(body);

    async function browse(directory) {
      const view = el('div');
      body.replaceChildren(view);
      const api = (action, more = {}) => request('/api/files', { library: lib.id, directory, action, ...more });

      if (directory.length) {
        const nav = el('div', null, { className: 'row' });
        nav.append(
          makeButton('← 上一级', () => browse(directory.slice(0, -1)), 'btn-ghost btn-sm'),
          el('span', '/ ' + directory.join(' / '), { className: 'mono card-sub' })
        );
        view.append(nav);
      }

      try {
        const list = await api('list');
        const entries = Array.isArray(list.entries) ? list.entries : [];
        if (!entries.length) {
          view.append(el('div', '当前目录为空', { className: 'empty-state' }));
        } else {
          for (const item of entries) {
            const row = el('div', null, { className: 'file-row' });
            if (item.directory) {
              row.append(
                el('span', '📁 ' + item.name),
                makeButton('打开目录', () => browse([...directory, item.name]), 'btn-ghost btn-sm')
              );
            } else {
              const left = el('div');
              left.append(
                el('div', item.name, { className: 'item-title' }),
                el('div', formatBytes(item.bytes), { className: 'item-sub mono' })
              );
              row.append(left, makeButton('下载', async () => {
                const res = await callApi('/api/files/download', { library: lib.id, directory, name: item.name });
                const url = URL.createObjectURL(await res.blob());
                const a = el('a', null, { href: url, download: item.name });
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }, 'btn-secondary btn-sm'));
            }
            view.append(row);
          }
        }

        const zone = el('div', null, { className: 'upload-zone' });
        const fileInput = el('input', null, { type: 'file' });
        zone.append(fileInput, makeButton('上传到此目录', async () => {
          const file = fileInput.files?.[0];
          if (!file) throw new Error('请先选择要上传的文件');
          if (file.size > 512 * 1024 * 1024) throw new Error('单个文件不可超过 512 MiB');
          const headerVal = utf8ToBase64(JSON.stringify({ library: lib.id, directory, name: file.name }));
          await callApi('/api/files/upload', null, {
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-XR-File': headerVal
            },
            body: file
          });
          setNotice(`已上传：${file.name}`, true);
          await browse(directory);
        }, 'btn-primary btn-sm'));
        view.append(zone);
      } catch (err) {
        view.append(el('div', err.message, { className: 'empty-state' }));
      }
    }
    await browse([]);
  }
}

/* ---------- 7. Optional Authenticated PTY Terminal ---------- */
function renderTerminal(dest) {
  const card = makeCard(dest, '开发者隔离终端（PTY）', '独立二次凭证鉴权，默认普通会话用户，与 DSH 认知面彻底隔离');
  const secret = el('input', null, { type: 'password', placeholder: '输入独立终端凭证（Terminal Credential）', autocomplete: 'off' });
  const screen = el('pre', '终端未连接。请输入独立终端凭证并点击「建立连接」。\n', { className: 'terminal-screen' });
  const cmdInput = el('input', null, { placeholder: '输入 Shell 命令后按 Enter 发送…', disabled: true });
  let ws = null;

  stopPanel = () => ws?.close();

  const authRow = el('div', null, { className: 'input-group' });
  authRow.append(secret, makeButton('建立连接', async () => {
    const { ticket } = await request('/api/terminal', { credential: secret.value });
    secret.value = '';
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    ws = new WebSocket(proto + location.host + '/terminal', 'xr-pty.' + ticket);
    ws.binaryType = 'arraybuffer';
    const decoder = new TextDecoder();
    ws.onopen = () => {
      screen.textContent = '';
      cmdInput.disabled = false;
      cmdInput.focus();
    };
    ws.onmessage = ev => {
      screen.textContent = (screen.textContent + decoder.decode(ev.data, { stream: true })).slice(-65536);
      screen.scrollTop = screen.scrollHeight;
    };
    ws.onclose = () => {
      screen.textContent += '\n[终端连接已关闭]\n';
      cmdInput.disabled = true;
    };
  }, 'btn-primary'));

  const sendLine = () => {
    if (ws?.readyState !== 1) return;
    ws.send(cmdInput.value + '\n');
    cmdInput.value = '';
  };
  cmdInput.onkeydown = e => {
    if (e.key === 'Enter') sendLine();
  };

  const cmdRow = el('div', null, { className: 'row' });
  cmdRow.append(
    cmdInput,
    makeButton('发送', sendLine, 'btn-secondary btn-sm'),
    makeButton('Ctrl+C 中断', () => ws?.readyState === 1 && ws.send('\u0003'), 'btn-ghost btn-sm'),
    makeButton('清空', () => { screen.textContent = ''; }, 'btn-ghost btn-sm'),
    makeButton('断开', () => ws?.close(), 'btn-danger btn-sm')
  );
  card.append(authRow, screen, cmdRow);
}

/* ---------- Navigation & Session Lifecycle ---------- */
function updateSidebarTelemetry(hz, gpuMs) {
  const elNode = $('#sidebar-telemetry');
  if (!elNode) return;
  const parts = [];
  if (hz != null) parts.push(hz.toFixed(1) + ' Hz');
  if (gpuMs != null) parts.push('GPU ' + gpuMs.toFixed(2) + ' ms');
  elNode.textContent = parts.length ? parts.join(' · ') : '会话在线 · 待机中';
}

function startSidebarHeartbeat() {
  clearInterval(sidebarTimer);
  const tick = async () => {
    if (!bearer || activePanel === 'monitor') return;
    try {
      const m = await request('/api/monitor', { action: 'state' });
      updateSidebarTelemetry(m.completed_hz, m.frames?.at(-1)?.gpu_ms ?? null);
    } catch {}
  };
  tick();
  sidebarTimer = setInterval(tick, 4000);
}

async function show(key) {
  const gen = ++revision;
  stopPanel?.();
  stopPanel = null;
  clearInterval(watchTimer);
  activePanel = key;
  root.replaceChildren();
  setNotice('');

  const meta = PANEL_META[key] || { title: key, eyebrow: 'OPENKYLIN XR' };
  $('#heading').textContent = meta.title;
  $('#panel-eyebrow').textContent = meta.eyebrow;
  document.querySelectorAll('[data-panel]').forEach(btn => {
    btn.setAttribute('aria-current', btn.dataset.panel === key ? 'page' : 'false');
  });

  const dest = el('div');
  root.append(dest);
  try {
    if (key === 'monitor') {
      stopPanel = renderMonitor(dest);
    } else if (key === 'replay') {
      const cleanup = await mountReplay(dest, request);
      if (gen === revision) stopPanel = cleanup;
      else cleanup?.();
    } else {
      const handlers = {
        settings: renderSettings,
        desktop: renderDesktop,
        agent: renderAgent,
        session: renderSession,
        files: renderFiles,
        terminal: renderTerminal
      };
      await handlers[key](dest);
    }
  } catch (err) {
    if (gen === revision) setNotice(err);
  }
}

async function connectWithToken(candidateToken, saveToSession) {
  bearer = candidateToken.trim();
  try {
    const info = await request('/api/connect');
    $('#login-error').textContent = '';
    tokenInput.value = '';
    if (saveToSession) sessionStorage.setItem(SESSION_TOKEN_KEY, bearer);
    else sessionStorage.removeItem(SESSION_TOKEN_KEY);

    $('#login-shell').hidden = true;
    $('#login').hidden = true;
    $('#workspace').hidden = false;
    $('#connection').textContent = location.hostname + ' 已连接';
    document.querySelector('[data-panel="terminal"]').hidden = !info.terminal_enabled;
    startSidebarHeartbeat();
    await show('monitor');
  } catch (err) {
    bearer = '';
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    $('#login-error').textContent = err.message || '令牌校验失败';
  }
}

$('#toggle-token').onclick = () => {
  const showText = tokenInput.type === 'password';
  tokenInput.type = showText ? 'text' : 'password';
  $('#toggle-token').textContent = showText ? '隐藏' : '显示';
};

$('#login').onsubmit = async e => {
  e.preventDefault();
  await connectWithToken(tokenInput.value, $('#remember-session').checked);
};

document.querySelectorAll('[data-panel]').forEach(btn => {
  btn.onclick = () => show(btn.dataset.panel);
});

$('#refresh').onclick = () => show(activePanel);

$('#disconnect').onclick = () => {
  bearer = '';
  sessionStorage.removeItem(SESSION_TOKEN_KEY);
  stopPanel?.();
  clearInterval(watchTimer);
  clearInterval(sidebarTimer);
  location.reload();
};

const savedToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
if (savedToken && savedToken.length >= 32) {
  connectWithToken(savedToken, true);
}
