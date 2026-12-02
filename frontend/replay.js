// SPDX-License-Identifier: GPL-3.0-or-later
// Isolated developer replay workbench. Production wear sessions strictly reject
// virtual pose and controller injection to preserve the TrustedGateCard boundary.
export function mountReplay(container, request) {
  const card = document.createElement('section');
  card.className = 'card';

  const head = document.createElement('div');
  head.className = 'card-head';
  const titleWrap = document.createElement('div');
  const h2 = document.createElement('h2');
  h2.textContent = '免戴机 6DoF 虚拟遥控与 800 Hz 剧本回放';
  const sub = document.createElement('p');
  sub.className = 'card-sub';
  sub.textContent = '仅在显式启动的隔离虚拟调试会话中生效；正常戴机生产会话严禁虚拟输入。';
  titleWrap.append(h2, sub);
  const lockPill = document.createElement('span');
  lockPill.className = 'pill pill-warn';
  lockPill.textContent = '隔离会话专用';
  head.append(titleWrap, lockPill);

  const viewport = document.createElement('div');
  viewport.className = 'replay-viewport';
  viewport.tabIndex = 0;

  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 245;
  canvas.setAttribute('aria-label', '隔离会话预览');

  const reticle = document.createElement('span');
  reticle.className = 'replay-reticle';
  reticle.textContent = '＋';

  const hud = document.createElement('div');
  hud.className = 'replay-hud';
  hud.textContent = '点击视口锁定鼠标 · Pos (0.00, 0.00, 0.00) · Yaw 0.0° Pitch 0.0°';

  viewport.append(canvas, reticle, hud);

  const kbdStrip = document.createElement('div');
  kbdStrip.className = 'kbd-strip';
  const hints = [
    ['WASD', '水平移动'],
    ['Q / E', '升降'],
    ['Z / X', '滚转'],
    ['鼠标左/右键', '左右手扳机'],
    ['Shift / Space', '左右手抓握'],
    ['方向键', '摇杆'],
    ['M', '授权演练'],
    ['Esc', '释放鼠标']
  ];
  for (const [keyText, desc] of hints) {
    const span = document.createElement('span');
    const kbd = document.createElement('kbd');
    kbd.textContent = keyText;
    span.append(kbd, ' ' + desc);
    kbdStrip.append(span);
  }

  const bar = document.createElement('div');
  bar.className = 'row';

  const status = document.createElement('output');
  status.className = 'notice-banner';
  status.setAttribute('role', 'status');

  card.append(head, viewport, kbdStrip, bar, status);
  container.append(card);

  const ctx = canvas.getContext('2d');
  const call = (op, data = {}) => request('/api/replay/' + op, data);
  const keys = new Set();
  const btn = [false, false];
  let pos = [0, 0, 0];
  let angles = [0, 0, 0];
  let busy = false;
  let active = false;
  let last = 0;
  let sent = 0;
  let previewing = false;
  let closed = false;

  function showStatus(text, ok = false) {
    status.textContent = text;
    status.classList.toggle('notice-ok', ok);
  }

  function refreshHud() {
    const p = pos.map(v => v.toFixed(2)).join(', ');
    hud.textContent = `${active ? '已锁定遥控' : '点击视口锁定鼠标'} · Pos (${p}) · Yaw ${angles[0].toFixed(1)}° Pitch ${angles[1].toFixed(1)}°`;
  }

  function addAction(name, handler, variant = 'btn-secondary btn-sm') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ' + variant;
    b.textContent = name;
    b.onclick = async () => {
      b.disabled = true;
      try {
        await handler(b);
      } catch (e) {
        showStatus(e.message, false);
      } finally {
        b.disabled = false;
      }
    };
    bar.append(b);
    return b;
  }

  function posePayload() {
    const yaw = (angles[0] * Math.PI) / 180;
    const pitch = (angles[1] * Math.PI) / 180;
    const hand = i => ({
      origin: [
        pos[0] + (i ? 0.12 : -0.12) * Math.cos(yaw),
        pos[1] - 0.06,
        pos[2] - (i ? 0.12 : -0.12) * Math.sin(yaw)
      ],
      direction: [
        -Math.sin(yaw) * Math.cos(pitch),
        Math.sin(pitch),
        -Math.cos(yaw) * Math.cos(pitch)
      ],
      trigger: btn[i],
      grip: keys.has(i ? 'Space' : 'ShiftLeft'),
      menu: i === 1 && keys.has('KeyM'),
      stick: [
        Number(keys.has('ArrowRight')) - Number(keys.has('ArrowLeft')),
        Number(keys.has('ArrowUp')) - Number(keys.has('ArrowDown'))
      ]
    });
    return {
      head: { position: pos.slice(), angles: angles.slice() },
      hands: [hand(0), hand(1)]
    };
  }

  async function sendPose() {
    if (busy || closed) return;
    busy = true;
    try {
      await call('pose', posePayload());
    } catch (e) {
      showStatus(e.message, false);
      if (document.pointerLockElement === viewport) document.exitPointerLock();
    } finally {
      busy = false;
    }
  }

  function tick(t) {
    if (!active || closed || !card.isConnected) return;
    const dt = Math.min(0.09, (t - last) / 1000);
    last = t;
    const x = Number(keys.has('KeyD')) - Number(keys.has('KeyA'));
    const z = Number(keys.has('KeyS')) - Number(keys.has('KeyW'));
    const a = (angles[0] * Math.PI) / 180;
    pos[0] += dt * (x * Math.cos(a) + z * Math.sin(a));
    pos[2] += dt * (-x * Math.sin(a) + z * Math.cos(a));
    pos[1] += dt * (Number(keys.has('KeyE')) - Number(keys.has('KeyQ')));
    pos = pos.map(v => Math.min(24, Math.max(-24, v)));
    angles[2] = Math.max(-90, Math.min(90, angles[2] + dt * 45 * (Number(keys.has('KeyX')) - Number(keys.has('KeyZ')))));
    refreshHud();
    if (t - sent > 45) {
      sent = t;
      sendPose();
    }
    requestAnimationFrame(tick);
  }

  viewport.onclick = () => {
    if (!active) viewport.requestPointerLock?.()?.catch?.(e => showStatus(e.message, false));
  };
  viewport.oncontextmenu = e => e.preventDefault();
  viewport.onmousemove = e => {
    if (!active) return;
    angles[0] = ((angles[0] - e.movementX * 0.18 + 540) % 360) - 180;
    angles[1] = Math.max(-88, Math.min(88, angles[1] - e.movementY * 0.18));
    refreshHud();
  };
  viewport.onmousedown = e => {
    if (active && [0, 2].includes(e.button)) btn[e.button === 2 ? 1 : 0] = true;
  };
  viewport.onmouseup = e => {
    if ([0, 2].includes(e.button)) btn[e.button === 2 ? 1 : 0] = false;
  };

  const onKey = e => {
    if (!active) return;
    e.preventDefault();
    if (e.type === 'keydown') keys.add(e.code);
    else keys.delete(e.code);
  };
  const onPointerLock = () => {
    active = document.pointerLockElement === viewport;
    refreshHud();
    if (active) {
      last = performance.now();
      requestAnimationFrame(tick);
    } else {
      keys.clear();
      btn.fill(false);
      sendPose();
    }
  };

  document.addEventListener('pointerlockchange', onPointerLock);
  document.addEventListener('keydown', onKey);
  document.addEventListener('keyup', onKey);

  addAction('查询会话状态', async () => {
    const v = await call('status');
    lockPill.textContent = '隔离会话在线';
    lockPill.className = 'pill pill-ok';
    showStatus(`采样序号 ${v.sequence} · 错过定时点 ${v.missed_ticks}`, true);
  }, 'btn-primary btn-sm');

  addAction('切换隔离预览', async b => {
    previewing = !previewing;
    b.textContent = previewing ? '停止预览' : '切换隔离预览';
    while (previewing && !closed && card.isConnected) {
      try {
        const v = await call('preview');
        const raw = atob(v.rgb);
        const pixels = ctx.createImageData(v.width, v.height);
        for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
          pixels.data[j] = raw.charCodeAt(i);
          pixels.data[j + 1] = raw.charCodeAt(i + 1);
          pixels.data[j + 2] = raw.charCodeAt(i + 2);
          pixels.data[j + 3] = 255;
        }
        canvas.width = v.width;
        canvas.height = v.height;
        ctx.putImageData(pixels, 0, 0);
      } catch (e) {
        showStatus(e.message, false);
        previewing = false;
        b.textContent = '切换隔离预览';
      }
      await new Promise(ok => setTimeout(ok, 450));
    }
  });

  addAction('开始录轨迹', async () => {
    await call('trace-start');
    showStatus('正在记录 800 Hz 头部与手柄输入轨迹。', true);
  });
  addAction('保存轨迹', async () => {
    const v = await call('trace-stop');
    showStatus(`已保存 motion.trace（${v.samples} 样本）。`, true);
  });
  addAction('回放轨迹', async () => {
    await call('trace-play');
    showStatus('正在按 800 Hz 回放 motion.trace。', true);
  });

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json';
  fileInput.hidden = true;
  bar.append(fileInput);
  addAction('载入 JSON 剧本', () => fileInput.click());
  fileInput.onchange = async () => {
    try {
      const f = fileInput.files?.[0];
      if (!f) return;
      if (f.size > 63000) throw new Error('剧本文件不得超过 63 KB');
      const spec = JSON.parse(await f.text());
      await call('play', { events: spec.events ?? spec });
      showStatus(`已启动剧本：${f.name}`, true);
    } catch (e) {
      showStatus(e.message, false);
    }
  };

  addAction('录制 30 秒 MP4', async () => {
    const v = await call('record');
    showStatus(`录制完成：${v.media} · ${v.report}`, true);
  });

  addAction('重置视角', () => {
    pos = [0, 0, 0];
    angles = [0, 0, 0];
    refreshHud();
    return sendPose();
  }, 'btn-ghost btn-sm');

  return () => {
    closed = true;
    active = false;
    previewing = false;
    document.removeEventListener('pointerlockchange', onPointerLock);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('keyup', onKey);
  };
}
