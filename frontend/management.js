// SPDX-License-Identifier: GPL-3.0-or-later
import { mountReplay } from './replay.js';

const $ = s => document.querySelector(s);
const tokenInput = $('#token');
const root = $('#panel');

let bearer = '';
let localSettings = false;
let activePanel = null;
let revision = 0;
let stopPanel = null;

const PANEL_META = {
  settings: { title: '系统设置' },
  desktop: { title: '空间桌面' },
  agent: { title: '知微助手' },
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

const runtimeLabels = {
  idle: '尚未检查', checking: '正在刷新系统软件源', installing: '正在安装，请留意系统授权',
  available: '可更新至', updated: '已更新并验证配置', no_update: '软件源未提供新版本',
  missing: '未安装受管运行包', changed: '可用版本已变化，请重新检查',
  unsupported: '新版本需要配套的知微升级', service_error: '请检查 PackageKit 服务与系统授权',
  busy: '任务进行中，请在完成后重试', failed: '操作失败，请检查软件源、授权和运行包'
};

function mountZhiwei(dest, signal, onCatalog) {
  const card = makeCard(dest, '知微设置', '下一次请求使用新配置。每个供应商单独保存密钥。');
  card.classList.add('zhiwei-settings');
  const feedback = el('p', '正在读取设置…', { className: 'card-sub', role: 'status' });
  card.append(feedback);
  const field = (title, input) => {
    const label = el('label', title);
    label.append(input);
    return label;
  };
  const provider = el('select');
  const model = el('select');
  const scope = el('select');
  scope.append(new Option('设为默认', 'default'), new Option('仅本次桌面会话', 'session'));
  const manual = el('input', null, { maxLength: 80, hidden: true, ariaLabel: '手动指定模型 ID', autocomplete: 'off' });
  model.onchange = () => { manual.hidden = model.value !== ''; };
  const secret = el('input', null, {
    type: 'password', autocomplete: 'new-password', spellcheck: false, maxLength: 4096,
    disabled: !localSettings, autocapitalize: 'none'
  });
  const configured = el('span', null, { className: 'pill' });
  const version = el('span', null, { role: 'status' });
  const operations = el('div', null, { className: 'row' });
  const form = el('div', null, { className: 'zhiwei-fields' });
  form.append(field('供应商', provider), field('模型', model), field('API Key', secret), field('生效范围', scope));
  form.children[1].append(manual);
  const runtime = el('div', null, { className: 'row-between zhiwei-runtime' });
  const query = async value => (await request('/api/settings', { action: 'zhiwei', value }, { signal })).result;
  let snapshot, timer;
  const updateRuntime = state => {
    clearTimeout(timer);
    const busy = ['checking', 'installing'].includes(state.status);
    const progress = busy && state.percent >= 0 && state.percent <= 100 ? ' · ' + state.percent + '%' : '';
    version.textContent = 'DSH 内核 · ' + (state.current || '无受管版本') + '　' +
      (runtimeLabels[state.status] || '状态未知') + (state.status === 'available' ? ' ' + state.candidate : '') + progress;
    const check = makeButton('检查更新', async () => {
      updateRuntime((await query({ op: 'check' })).runtime);
    });
    check.disabled = busy;
    operations.replaceChildren(check);
    if (state.status === 'available' && localSettings) {
      operations.append(makeButton('安装更新', async () => {
        if (!confirm('确认安装系统软件源中的 xr-dsh-runtime ' + state.candidate + '？')) return;
        updateRuntime((await query({ op: 'install', version: state.candidate })).runtime);
      }, 'btn-primary'));
    }
    if (busy && !signal.aborted) timer = setTimeout(async () => {
      try {
        updateRuntime((await query({ op: 'status' })).runtime);
      } catch (err) {
        if (!signal.aborted) {
          version.textContent = '读取更新状态失败，请刷新页面';
          check.disabled = false;
        }
      }
    }, 1000);
  };
  const refreshModels = () => {
    const item = snapshot.providers.find(p => p.id === provider.value);
    secret.value = '';
    model.replaceChildren(...item.models.map(id => new Option(id, id)));
    model.append(new Option('手动指定模型 ID…', ''));
    manual.hidden = true;
    manual.value = '';
    if (item.id === snapshot.provider) model.value = snapshot.model;
    configured.textContent = item.configured ? '密钥已保存' : '未配置密钥';
    configured.className = 'pill ' + (item.configured ? 'pill-ok' : 'pill-warn');
    secret.placeholder = !localSettings ? '仅限本机或 SSH 转发' : item.configured ? '留空保留原密钥' : '输入供应商密钥';
    clear.hidden = !localSettings || !item.configured;
    probe.disabled = !item.configured;
  };
  provider.onchange = refreshModels;
  const submit = async (value, notice) => {
    secret.value = '';
    provider.disabled = model.disabled = save.disabled = clear.disabled = true;
    try {
      snapshot = await query(value);
      if (value.op !== 'clear') provider.value = snapshot.provider;
      scope.value = snapshot.scope;
      refreshModels();
      feedback.textContent = notice;
    } finally {
      provider.disabled = model.disabled = save.disabled = clear.disabled = false;
    }
  };
  const probe = makeButton('验证并获取模型', async () => {
    if (secret.value) throw new Error('请先保存新密钥，再验证连接');
    const id = provider.value;
    feedback.textContent = '正在请求供应商模型列表…';
    let result = await query({op:'probe', provider:id});
    while (!signal.aborted && result.probe.status === 'checking') {
      await new Promise(resolve => setTimeout(resolve, 500));
      result = await query({op:'status'});
    }
    if (provider.value !== id || signal.aborted) return;
    if (result.probe.status !== 'connected' || result.probe.provider !== id) {
      feedback.textContent = '未获取模型，请检查密钥、网络和访问权限';
      return;
    }
    const selected = model.value;
    snapshot = result;
    const models = snapshot.providers.find(p => p.id === id).models;
    model.replaceChildren(...models.map(m => new Option(m, m)), new Option('手动指定模型 ID…', ''));
    model.value = selected;
    feedback.textContent = '已连接，供应商返回 ' + result.probe.models.length + ' 个模型';
  });
  const save = makeButton('保存配置', async () => {
    const value = { op: 'save', provider: provider.value, model: model.value || manual.value.trim(), scope: scope.value };
    if (!/^[a-z0-9][a-z0-9.-]{0,79}$/.test(value.model)) throw new Error('请填写有效模型 ID');
    if (secret.value) value.api_key = secret.value;
    await submit(value, '已保存，下一次请求生效');
  }, 'btn-primary');
  const clear = makeButton('删除密钥', async () => {
    if (confirm('确认删除 ' + provider.selectedOptions[0].text + ' 的 API Key？')) {
      await submit({ op: 'clear', provider: provider.value }, '已删除该供应商的密钥');
    }
  }, 'btn-danger');
  signal.addEventListener('abort', () => { clearTimeout(timer); secret.value = ''; }, { once: true });
  query({ op: 'status' }).then(state => {
    if (signal.aborted) return;
    snapshot = state;
    provider.replaceChildren(...state.providers.map(p => new Option(p.name, p.id)));
    provider.value = state.provider;
    scope.value = state.scope;
    refreshModels();
    const actions = el('div', null, { className: 'row' });
    const restore = makeButton('使用默认模型', () => submit({ op: 'use_default' }, '已恢复默认模型'));
    actions.append(save, probe, restore, clear, configured, feedback);
    feedback.textContent = '';
    runtime.append(version, operations);
    const summary = el('p', null, { className: 'card-sub' });
    const renderEngines = data => {
      onCatalog?.(data);
      const labels = { unverified:'尚未检测', checking:'检测中', ready:'可用', unavailable:'不可用',
        unsupported:'协议不支持', login_required:'需独立登录' };
      summary.textContent = '本机 · 知微 ' + (data.zhiwei_version || '版本未知') + ' · DSH 主引擎　' +
        data.engines.slice(1).map(e => (e.id === 'codex' ? 'Codex' : 'Antigravity') +
          ' · ' + (e.installed ? labels[e.state] : '未安装')).join('　');
    };
    renderEngines(state);
    if (localSettings) actions.append(makeButton('检测辅助引擎', async () => {
      let data = await query({op:'engines'});
      renderEngines(data);
      while (!signal.aborted && data.engines.some(e => e.state === 'checking')) {
        await new Promise(resolve => setTimeout(resolve, 700));
        data = await query({op:'status'});
        renderEngines(data);
      }
    }));
    card.append(summary, form, actions);
    if (!localSettings) card.append(el('p', '通过 SSH 将设备调试端口转发到本机同一端口，以管理密钥和安装更新。', { className: 'card-sub' }));
    card.append(runtime);
    updateRuntime(state.runtime);
  }).catch(err => { if (!signal.aborted) feedback.textContent = '无法读取知微设置 · ' + err.message; });
}

async function renderSettings(dest) {
  const ctrl = new AbortController();
  stopPanel = () => ctrl.abort();
  mountZhiwei(dest, ctrl.signal);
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

  const chatCard = makeCard(layout, '知微 · 空间助手', '本机运行。DSH 可调用受管空间工具，辅助引擎仅接收本次输入。');
  const feed = el('div', null, { className: 'chat-feed', ariaLive: 'polite' });
  const emptyHint = el('div', '发送自然语言指令让空间智能体为你切换天象、整理多窗布局、弹出 A2XRUI 控制卡或诊断系统状态。', { className: 'chat-empty' });
  feed.append(emptyHint);

  const prompts = [
    '切换到星野天象，准备夜间阅读',
    '将我指向的两个窗口并排比较，目标不明确时先问我',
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
  const engine = el('select', null, { ariaLabel: '本次任务引擎' });
  engine.append(new Option('DSH · 空间主引擎', 'dsh'));
  mountZhiwei(dest, ctrl.signal, state => {
    engine.length = 1;
    for (const item of state.engines.slice(1)) {
      const choice = new Option((item.id === 'codex' ? 'Codex' : 'Antigravity') +
        (!item.installed ? ' · 未安装' : !localSettings ? ' · 请使用本机连接' : item.state === 'ready' ? ' · 独立登录' : ' · 请检测引擎'), item.id);
      choice.disabled = !item.installed || !localSettings || item.state !== 'ready';
      engine.append(choice);
    }
  });
  const task = async value => (await request('/api/settings', {action: 'zhiwei_task', value}, {signal: ctrl.signal})).result;
  const follow = async current => {
    emptyHint.remove();
    const box = el('div', null, { className: 'chat-msg chat-assistant' });
    const output = el('div');
    const tools = el('div');
    const cancel = makeButton('取消任务', () => task({op:'cancel', id:current.id}), 'btn-danger btn-sm');
    const handoff = makeButton('整理交接草稿', async () => {
      const calls = new Map();
      const facts = [];
      current.events.forEach((event, i) => {
        if (event.type === 'tool_call') calls.set(event.call, event.tool);
        if (event.type === 'tool_result' && calls.has(event.call)) {
          facts.push('事件 ' + (i+1) + ' · ' + calls.get(event.call) + ' · ' + event.status);
        }
      });
      if (input.value && !confirm('用交接草稿替换输入框中的文字？')) return;
      input.value = ['来自 ' + current.engine + ' 的任务，状态为 ' + current.status, ...facts,
        '原答复（请核实）', current.text || '无', '下一步目标（请补充）'].join('\n');
      engine.value = 'dsh';
      input.focus();
      setNotice('请核对并删去敏感内容，选择目标引擎后再发送。', true);
    }, 'btn-secondary btn-sm');
    box.append(el('strong', current.engine), tools, output, cancel, handoff);
    feed.append(box);
    while (!ctrl.signal.aborted) {
      tools.replaceChildren(...current.events.map(e => el('div',
        e.type === 'step_start' ? '开始下一步' :
          e.type === 'tool_call' ? '调用 ' + e.tool : '工具结果 · ' + e.status, { className: 'chat-tool' })));
      const running = current.status === 'running';
      cancel.hidden = !running;
      handoff.hidden = running;
      output.textContent = current.text || ({ running: '处理中…', cancelled: '任务已取消',
        failed: '任务未完成，请检查登录、凭据、服务与网络。' })[current.status];
      feed.scrollTop = feed.scrollHeight;
      if (!running) return;
      await new Promise(resolve => setTimeout(resolve, 500));
      if (ctrl.signal.aborted) return;
      current = await task({op:'read', id:current.id});
    }
  };
  const resume = el('select', null, { ariaLabel: '最近任务' });
  const updateList = async () => {
    const list = await task({op:'list'});
    resume.replaceChildren(new Option('最近任务 · 保留十分钟', ''), ...list.reverse().map(item =>
      new Option(item.engine + ' · ' + item.id.slice(0,6) + ' · ' +
        ({running:'进行中', completed:'已完成', failed:'失败', cancelled:'已取消'})[item.status], item.id)));
  };
  resume.onchange = async () => {
    if (!resume.value) return;
    try { await follow(await task({op:'read', id:resume.value})); } catch (err) { if (!ctrl.signal.aborted) setNotice(err); }
  };
  const taskBar = el('div', null, {className:'grid-2'});
  taskBar.append(engine, resume);
  chatCard.append(taskBar);
  updateList().catch(err => { if (!ctrl.signal.aborted) setNotice(err); });

  const sendPrompt = async () => {
    const promptText = input.value.trim();
    if (!promptText) return;
    if (engine.value !== 'dsh' && !confirm('仅将输入框中的文字发送给 ' + engine.selectedOptions[0].text + '？不会接续原引擎会话或转交密钥。')) return;
    const current = await task({ op:'start', host:'local', engine:engine.value, prompt:promptText });
    emptyHint.remove();
    feed.append(el('div', promptText, { className: 'chat-msg chat-user' }));
    if (input.value.trim() === promptText) input.value = '';
    feed.scrollTop = feed.scrollHeight;
    await updateList();
    await follow(current);
    await updateList();
  };

  const sendBtn = makeButton('发送指令', sendPrompt, 'btn-primary');
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendBtn.click();
    }
  };

  const actionRow = el('div', null, { className: 'row-between' });
  actionRow.append(el('span', '关闭页面后任务继续运行，可从最近任务查看结果。', { className: 'card-sub' }), sendBtn);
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
  const scope = el('select');
  scope.append(new Option('设为默认', 'default'), new Option('仅本次桌面会话', 'session'));
  const manual = el('input', null, { maxLength: 80, hidden: true, ariaLabel: '手动指定模型 ID', autocomplete: 'off' });
  model.onchange = () => { manual.hidden = model.value !== ''; };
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
    localSettings = info.local_settings === true && window.isSecureContext;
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
