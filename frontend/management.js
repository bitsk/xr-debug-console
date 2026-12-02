// SPDX-License-Identifier: GPL-3.0-or-later
import { mountReplay } from './replay.js';

const $ = s => document.querySelector(s);
const tokenInput = $('#token');
const root = $('#panel');

let bearer = '';
let activePanel = null;
let revision = 0;
let stopPanel = null;

const PANEL_META = {
  settings: { title: '系统设置' },
  desktop: { title: '空间桌面' },
  agent: { title: 'DSH 助手' },
  session: { title: '会话与设备' },
  files: { title: '媒体与日志' },
  replay: { title: '遥控与回放' },
  terminal: { title: '开发者终端' }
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
  const headers = { ...window.mixOperator.headers(), ...(opts.headers || {}) };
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
async function renderSettings(dest) {
  const wrap = await request('/api/settings', { action: 'state' });
  const s = wrap.result || {};
  const activeKey = normalizePreset(s.active_theme);

  const applySetting = async (action, value, feedback = '') => {
    await request('/api/settings', { action, value });
    if (!dest.isConnected) return;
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
  let timer;
  if (!dest.isConnected) return;
  stopPanel = () => { ctrl.abort(); clearInterval(timer); };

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
  if (!ctrl.signal.aborted) timer = setInterval(sample, 1000);
}

/* ---------- 5. Session & Synapse ---------- */
function ffrStatus(status) {
  if (!status) return 'FFR · 等待 Direct 读数';
  if (!status.available) return 'FFR · 硬件未提供';
  return status.enabled ? 'FFR · 已启用' : 'FFR · 已停用';
}

async function renderSession(dest) {
  const [s, syn, monitor] = await Promise.all([
    request('/api/session', { action: 'state' }),
    request('/api/synapse', { op: 'status' }),
    request('/api/monitor', { action: 'state' }).catch(error => ({ error: error.message }))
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
  const ffr = el('p', '', { ariaLive: 'polite' });
  buttons.append(makeButton('读取 FFR', async () => {
    const status = (await request('/api/monitor', { action: 'state' })).ffr;
    ffr.textContent = ffrStatus(status);
  }));
  ffr.textContent = ffrStatus(monitor.ffr);
  tests.append(buttons, result, ffr);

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


function clearPanel() {
  revision++;
  stopPanel?.();
  stopPanel = null;
  root.replaceChildren();
  setNotice('');
}

async function show(key) {
  clearPanel();
  activePanel = key;
  $('#observations').hidden = key !== null;
  $('#management').hidden = key === null;
  $('#export').hidden = key !== null;
  if (!key) return;
  const gen = revision;
  $('#management-heading').textContent = PANEL_META[key].title;
  const dest = el('div');
  root.append(dest);
  try {
    const handlers = {
      settings: renderSettings, desktop: renderDesktop, agent: renderAgent,
      session: renderSession, files: renderFiles, terminal: renderTerminal
    };
    if (key === 'replay') {
      const cleanup = await mountReplay(dest, request);
      if (gen === revision) stopPanel = cleanup;
      else cleanup?.();
    } else {
      await handlers[key](dest);
    }
  } catch (err) {
    if (gen === revision) setNotice(err);
  }
}

window.mixOperator = {
  headers: () => bearer ? { Authorization: 'Bearer ' + bearer } : {},
  stateProtocols: () => ['xr-state', 'operator.' + btoa(bearer).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')],
  active: () => Boolean(bearer),
  videoToken: () => bearer
};
$('#login').onsubmit = async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  bearer = tokenInput.value.trim();
  try {
    const info = await request('/api/connect');
    tokenInput.value = '';
    $('#login-shell').hidden = true;
    $('.rail').hidden = false;
    $('.topbar').hidden = false;
    $('#workspace').hidden = false;
    $('[data-view-target="terminal"]').hidden = !info.terminal_enabled;
    window.dispatchEvent(new Event('mix-operator-ready'));
  } catch (err) {
    bearer = '';
    $('#login-error').textContent = err.message || '令牌校验失败';
  } finally {
    submit.disabled = false;
  }
};

window.addEventListener('mix-view', event => {
  if (bearer) void show(Object.hasOwn(PANEL_META, event.detail) ? event.detail : null);
});
$('#refresh').onclick = () => show(activePanel);
$('#disconnect').onclick = () => location.reload();
window.addEventListener('pagehide', clearPanel);
window.addEventListener('pageshow', event => {
  if (event.persisted && activePanel) void show(activePanel);
});
document.addEventListener('visibilitychange', () => {
  if (!activePanel) return;
  if (document.hidden) clearPanel();
  else void show(activePanel);
});
