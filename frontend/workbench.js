import { mountReplay } from './replay.js';
const $ = s => document.querySelector(s);
const token = $('#token'),
  root = $('#panel');
let bearer = '',
  panel = 'settings',
  revision = 0,
  stopPanel,
  watch;
const names = {
  settings: '系统设置',
  desktop: '空间桌面',
  agent: 'DSH 助手',
  session: '会话与设备',
  files: '媒体与日志',
  replay: '遥控与回放',
  monitor: '实时监控与画面预览',
  terminal: '开发者终端'
};
const skins = {
  optical_crystal_core: '澄光晶核',
  origami_sky_bird: '折纸晶鸟',
  porcelain_spirit: '瓷釉小宠',
  light_only: '纯光影'
};
const titles = {
  qingkong: '晴空',
  liuxia: '流霞',
  xingye: '星野',
  lingtou: '灵透'
};
function el(tag, text, props = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  Object.assign(node, props);
  return node;
}
function notice(error) {
  $('#notice').textContent = error?.message ?? String(error);
}
function action(text, fn) {
  const b = el('button', text, {
    type: 'button'
  });
  b.onclick = async () => {
    b.disabled = true;
    try {
      $('#notice').textContent = '';
      await fn();
    } catch (e) {
      notice(e);
    } finally {
      b.disabled = false;
    }
  };
  return b;
}
function card(parent, title) {
  const c = el('section', null, {
    className: 'card'
  });
  c.append(el('h2', title));
  parent.append(c);
  return c;
}
function row(parent, ...items) {
  const c = el('div', null, {
    className: 'row'
  });
  c.append(...items);
  parent.append(c);
  return c;
}
function pre(parent, v) {
  const p = el('pre', typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  parent.append(p);
  return p;
}
async function call(path, data, opts = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + bearer,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(data),
    cache: 'no-store',
    ...opts
  });
  if (!res.ok) {
    let e;
    try {
      e = (await res.json()).error;
    } catch {}
    throw new Error(e || 'HTTP ' + res.status);
  }
  return res;
}
async function request(path, data = {}) {
  const v = await (await call(path, data)).json();
  if (v.ok === false) throw new Error(v.error || '操作被服务拒绝');
  return v;
}
function pick(parent, values, chosen, change, display = {}) {
  const s = el('select');
  for (const v of values) {
    const o = el('option', display[v] ?? titles[String(v).replace('aether.', '')] ?? v, {
      value: v
    });
    s.append(o);
  }
  s.value = chosen ?? '';
  s.onchange = async () => {
    s.disabled = true;
    try {
      await change(s.value);
    } catch (e) {
      s.value = chosen ?? '';
      notice(e);
    } finally {
      s.disabled = false;
    }
  };
  parent.append(s);
  return s;
}
async function settings(dest) {
  const wrap = await request('/api/settings', {
    action: 'state'
  });
  const s = wrap.result;
  const update = async (action, value) => {
    await request('/api/settings', {
      action,
      value
    });
    await show('settings');
  };
  const a = card(dest, '天象与伴生体');
  row(a, el('label', '天象'));
  pick(a, s.presets, s.active_theme, v => update('preset', v));
  a.append(el('label', '皮肤'));
  pick(a, Object.keys(skins), s.skin, v => update('skin', v), skins);
  row(a, action('保存当前主题', () => update('save', null)));
  if (s.saved?.length) {
    a.append(el('label', '恢复已保存的主题'));
    pick(a, s.saved, '', v => update('restore', v));
  }
  const c = card(dest, '设备与隐私');
  const labels = {
    wifi: 'Wi-Fi',
    bluetooth: '蓝牙',
    mute: '静音',
    power_saver: '节能',
    passthrough: '透视',
    double_tap: '双敲透视',
    convergence: '全屏收敛',
    snapshot_access: '允许申请受保护快照'
  };
  for (const [k, v] of Object.entries({
    ...s.controls,
    convergence: s.fullscreen_convergence,
    snapshot_access: s.snapshot_access
  })) {
    if (typeof v === 'boolean') row(c, el('span', labels[k] || k), action(v ? '已开启' : '已关闭', () => update(k, !v)));
  }
  for (const [key, val] of Object.entries(s.levels ?? {})) {
    const i = el('input', null, {
      type: 'number',
      min: key === 'brightness' ? 1 : 0,
      max: 100,
      value: val
    });
    row(c, el('label', key === 'volume' ? '音量 %' : '亮度 %'), i, action('应用', () => update(key, Number(i.value))));
  }
  const audit = card(dest, '快照审计 · 最近 64 条');
  pre(audit, s.snapshot_events?.length ? s.snapshot_events : '暂无事件');
}
async function desktop(dest) {
  const state = await request('/api/desktop', {
    action: 'state'
  });
  const wm = intent => request('/api/desktop', {
    action: 'window',
    intent
  });
  const c = card(dest, '活动窗口');
  for (const w of state.windows || []) {
    const id = {
      surface_id: w.surface_id,
      window_server_generation: w.window_server_generation
    };
    row(c, el('strong', w.title || w.app_id || w.surface_id), action('置顶', async () => {
      await wm({
        ...id,
        intent: 'focus'
      });
      await show('desktop');
    }), action('居中', async () => {
      const pos = w.position_m.slice();
      pos[0] = 0;
      await wm({
        ...id,
        intent: 'move',
        position_m: pos
      });
      await show('desktop');
    }), action('关闭', async () => {
      await wm({
        ...id,
        intent: 'close'
      });
      await show('desktop');
    }));
  }
  if (!state.windows?.length) c.append(el('p', '当前没有窗口'));
  const launch = el('input', null, {
    placeholder: '应用 ID'
  });
  row(c, launch, action('启动应用', () => wm({
    intent: 'launch',
    app_id: launch.value
  })), action('并排排列', async () => {
    const win = state.windows.slice(0, 4);
    if (win.length < 2) throw Error('至少需要两扇窗口');
    await wm({
      intent: 'layout',
      windows: win.map((w, i) => ({
        surface_id: w.surface_id,
        window_server_generation: w.window_server_generation,
        position_m: [(i - (win.length - 1) / 2) * .65, w.position_m[1], w.position_m[2]]
      }))
    });
    await show('desktop');
  }));
  const t = card(dest, '焦点文本与剪贴板');
  const text = el('textarea', null, {
    'ariaLabel': '输入文本'
  });
  t.append(text);
  row(t, action('输入到焦点窗', () => request('/api/desktop', {
    action: 'text',
    text: text.value
  })), action('写入会话剪贴板', () => request('/api/desktop', {
    action: 'clipboard-write',
    text: text.value
  })), action('读取会话剪贴板', async () => {
    text.value = (await request('/api/desktop', {
      action: 'clipboard-read'
    })).text || '';
  }));
}
async function agent(dest) {
  const c = card(dest, '受管 xros 会话');
  const input = el('textarea', null, {
    placeholder: '输入空间编舞指令'
  });
  c.append(input);
  const events = el('pre', '', {
    ariaLive: 'polite'
  });
  const ctrl = new AbortController();
  stopPanel = () => ctrl.abort();
  row(c, action('发送', async () => {
    events.textContent = '';
    const response = await call('/api/dsh', {
      prompt: input.value
    }, {
      signal: ctrl.signal
    });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      pending += part.value;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const e = JSON.parse(line);
        events.textContent += (e.type === 'final' ? e.text : e.type === 'tool_call' ? e.tool + ' → ' + e.id : e.type === 'tool_result' ? e.id + ' · ' + e.status : e.error || e.type) + '\n';
        events.scrollTop = events.scrollHeight;
      }
    }
  }));
  c.append(events);
  const cards = card(dest, 'A2XRUI 实时部件与提交增量');
  const stats = pre(cards, '等待桌面数据');
  let previous,
    reading = false;
  const sample = async () => {
    if (reading || ctrl.signal.aborted) return;
    reading = true;
    try {
      const s = await request('/api/desktop', {
        action: 'state'
      });
      const cur = s.stats?.shm_commits;
      stats.textContent = JSON.stringify({
        widgets: s.widget_outline ?? null,
        shm_commits: cur ?? null,
        shm_commit_delta: previous == null || cur == null ? null : cur - previous,
        scene_transactions: s.stats?.scene_transactions ?? null
      }, null, 2);
      previous = cur;
    } catch (e) {
      stats.textContent = e.message;
    } finally {
      reading = false;
    }
  };
  await sample();
  if (!ctrl.signal.aborted) watch = setInterval(sample, 1000);
}
async function session(dest) {
  const s = await request('/api/session', {
    action: 'state'
  });
  const c = card(dest, '会话管理器与切片');
  pre(c, s);
  if (s.manager?.display_modes?.length > 1) {
    c.append(el('label', '显示模式'));
    pick(c, s.manager.display_modes, s.manager.display_mode, async mode => {
      await request('/api/session', {
        action: 'switch',
        mode
      });
      await show('session');
    });
  }
  const d = card(dest, 'Synapse 五域');
  const r = await request('/api/synapse', {
    op: 'status'
  });
  for (const realm of r.realms) {
    const change = async state => {
      await request('/api/synapse', {
        op: 'schedule',
        realm: realm.realm,
        state
      });
      await show('session');
    };
    const group = row(d, el('strong', realm.realm), el('span', realm.state ?? '未连接'));
    if (realm.state) group.append(action('冻结', () => change('frozen')), action('唤醒', () => change('active')));
  }
}
async function files(dest) {
  for (const library of ['media', 'logs']) {
    const title = library === 'media' ? '用户媒体' : '用户日志';
    const c = card(dest, title);
    const content = el('div');
    c.append(content);
    async function browse(directory) {
      const view = el('div');
      content.replaceChildren(view);
      const api = (action, more = {}) => request('/api/files', {
        library,
        directory,
        action,
        ...more
      });
      if (directory.length) row(view, action('上一级', () => browse(directory.slice(0, -1))), el('span', directory.join(' / ')));
      try {
        const list = await api('list');
        for (const item of list.entries) {
          if (item.directory) {
            row(view, action(item.name + ' /', () => browse([...directory, item.name])));
            continue;
          }
          row(view, el('span', item.name + ' · ' + item.bytes + ' B'), action('下载', async () => {
            const response = await call('/api/files/download', {
              library,
              directory,
              name: item.name
            });
            const url = URL.createObjectURL(await response.blob());
            const a = el('a', null, {
              href: url,
              download: item.name
            });
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }));
        }
        const upload = el('input', null, {
          type: 'file'
        });
        row(view, upload, action('上传文件', async () => {
          const file = upload.files[0];
          if (!file || file.size > 512 * 1024 * 1024) throw Error('请选择不超过 512 MiB 的文件');
          const meta = new TextEncoder().encode(JSON.stringify({library, directory, name: file.name}));
          await call('/api/files/upload', null, {headers: {Authorization: 'Bearer ' + bearer,
            'Content-Type': 'application/octet-stream', 'X-XR-File': btoa(String.fromCharCode(...meta))}, body: file});
          await browse(directory);
        }));
      } catch (e) {
        view.append(el('p', e.message));
      }
    }
    await browse([]);
  }
}
function pty(dest) {
  const c = card(dest, '隔离终端');
  const secret = el('input', null, {
      type: 'password',
      placeholder: '独立终端令牌',
      autocomplete: 'off'
    }),
    log = el('pre', ''),
    line = el('input', null, {
      placeholder: '命令'
    });
  let ws;
  stopPanel = () => ws?.close();
  row(c, secret, action('打开终端', async () => {
    const {
      ticket
    } = await request('/api/terminal', {
      credential: secret.value
    });
    secret.value = '';
    ws = new WebSocket('ws://' + location.host + '/terminal', 'xr-pty.' + ticket);
    ws.binaryType = 'arraybuffer';
    const decoder = new TextDecoder();
    ws.onmessage = e => {
      log.textContent = (log.textContent + decoder.decode(e.data, {
        stream: true
      })).slice(-65536);
      log.scrollTop = log.scrollHeight;
    };
    ws.onclose = () => {
      log.textContent += '\n终端已关闭\n';
    };
  }));
  c.append(log);
  row(c, line, action('发送', () => {
    ws.send(line.value + '\n');
    line.value = '';
  }), action('中断', () => ws.send('\u0003')), action('断开', () => ws.close()));
  line.onkeydown = e => {
    if (e.key === 'Enter' && ws?.readyState === 1) {
      ws.send(line.value + '\n');
      line.value = '';
    }
  };
}
function monitor(dest) {
  const timing = card(dest, '实时呈现');
  const stats = el('output');
  timing.append(stats);
  const view = card(dest, '按需预览');
  const select = el('select');
  for (const [value,text] of [['display','头显左眼'],['0','跟踪相机 1'],['1','跟踪相机 2'],['2','跟踪相机 3'],['3','跟踪相机 4'],['4','彩色相机 · 左'],['5','彩色相机 · 右']]) {
    select.append(el('option',text,{value}));
  }
  const canvas = el('canvas');
  canvas.hidden = true;
  const button = el('button','开始预览');
  row(view,select,button);
  view.append(canvas);
  let preview = false, closed = false, timer;
  const abort = new AbortController();
  button.onclick = () => {
    preview = !preview;
    button.textContent = preview ? '停止预览' : '开始预览';
    canvas.hidden = !preview;
  };
  async function poll() {
    try {
      const post = async data => (await call('/api/monitor', data, {signal:abort.signal})).json();
      const m = await post({action:'state'});
      const gpu = m.frames.at(-1)?.gpu_ms;
      stats.textContent = [m.phase, m.completed_hz == null ? '等待呈现计数' : m.completed_hz.toFixed(1)+' Hz',
        gpu == null ? '等待 GPU 时间戳' : 'GPU '+gpu.toFixed(2)+' ms'].filter(Boolean).join(' · ');
      if (preview) {
        const source = select.value;
        const f = await post(source === 'display' ? {action:'display'} : {action:'camera',camera:Number(source)});
        if (preview && source === select.value && !closed) {
          const rgb = atob(f.rgb), ctx = canvas.getContext('2d');
          canvas.width=f.width; canvas.height=f.height;
          const img=ctx.createImageData(f.width,f.height);
          for(let i=0,j=0;i<rgb.length;i+=3,j+=4) {
            img.data[j]=rgb.charCodeAt(i); img.data[j+1]=rgb.charCodeAt(i+1);
            img.data[j+2]=rgb.charCodeAt(i+2); img.data[j+3]=255;
          }
          ctx.putImageData(img,0,0);
        }
      }
      if(!closed) notice('');
    } catch(e) { if(!closed) notice(e); }
    if(!closed) timer=setTimeout(poll,1000);
  }
  poll();
  return () => { closed=true; clearTimeout(timer); abort.abort(); };
}
async function show(key) {
  const generation = ++revision;
  stopPanel?.();
  stopPanel = null;
  clearInterval(watch);
  panel = key;
  root.replaceChildren();
  $('#notice').textContent = '';
  $('#heading').textContent = names[key];
  document.querySelectorAll('[data-panel]').forEach(b => b.setAttribute('aria-current', b.dataset.panel === key ? 'page' : 'false'));
  const dest = el('div');
  root.append(dest);
  try {
    if (key === 'monitor') {
      stopPanel = monitor(dest);
    } else if (key === 'replay') {
      const clean = await mountReplay(dest, request);
      if (generation === revision) stopPanel = clean;else clean?.();
    } else {
      const render = {
        settings,
        desktop,
        agent,
        session,
        files,
        terminal: pty
      }[key];
      await render(dest);
    }
  } catch (e) {
    if (generation === revision) notice(e);
  }
}
$('#login').onsubmit = async e => {
  e.preventDefault();
  bearer = token.value;
  try {
    const s = await request('/api/connect');
    $('#login-error').textContent = '';
    token.value = '';
    $('#login').hidden = true;
    $('#workspace').hidden = false;
    $('#connection').textContent = '本地会话已连接';
    document.querySelector('[data-panel=terminal]').hidden = !s.terminal_enabled;
    await show('settings');
  } catch (e) {
    bearer = '';
    $('#login-error').textContent = e.message;
  }
};
document.querySelectorAll('[data-panel]').forEach(b => b.onclick = () => show(b.dataset.panel));
$('#refresh').onclick = () => show(panel);
$('#disconnect').onclick = () => {
  bearer = '';
  stopPanel?.();
  clearInterval(watch);
  location.reload();
};
