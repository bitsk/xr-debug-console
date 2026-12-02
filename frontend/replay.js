// Local, operator-authenticated developer session. Only the running isolated
// driver can accept these commands; key events never leave this page.
export function mountReplay(container,request) {
  const root=document.createElement('section');
  root.innerHTML='<h2>空间遥控与回放</h2><div class="replay-screen" tabindex="0" style="position:relative;min-height:9em;background:#18212b;color:#fff;display:grid;place-items:center"><canvas width="480" height="245" aria-label="隔离会话预览"></canvas><span style="position:absolute;pointer-events:none">＋</span></div><p>点击遥控区锁定鼠标。WASD 移动，Q/E 升降，Z/X 滚转。左右键分别选择左右手，Shift / Space 抓握，方向键控制摇杆，M 打开授权演练。Esc 释放遥控。</p><div></div><output role="status"></output>';
  container.append(root);
  const screen=root.querySelector('.replay-screen'), bar=root.querySelector('div:not(.replay-screen)'), status=root.querySelector('output'),canvas=root.querySelector('canvas');
  const ctx=canvas.getContext('2d');
  const call=(op,data={})=>request('/api/replay/'+op,data);
  const keys=new Set(),btn=[false,false];let pos=[0,0,0],angles=[0,0,0],busy=false,active=false,last=0,sent=0,previewing=false;
  function show(t){status.textContent=t;}
  function action(name,handler){const b=document.createElement('button');b.type='button';b.textContent=name;b.onclick=async()=>{try{await handler();}catch(e){show(e.message);}};bar.append(b);}
  function state() {
    const yaw=angles[0]*Math.PI/180,pitch=angles[1]*Math.PI/180;
    const hand=i=>({origin:[pos[0]+(i?0.12:-0.12)*Math.cos(yaw),pos[1]-0.06,pos[2]-(i?0.12:-0.12)*Math.sin(yaw)],
      direction:[-Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),-Math.cos(yaw)*Math.cos(pitch)],
      trigger:btn[i],grip:keys.has(i?'Space':'ShiftLeft'),menu:i===1&&keys.has('KeyM'),
      stick:[Number(keys.has('ArrowRight'))-Number(keys.has('ArrowLeft')),Number(keys.has('ArrowUp'))-Number(keys.has('ArrowDown'))]});
    return {head:{position:pos.slice(),angles:angles.slice()},hands:[hand(0),hand(1)]};
  }
  async function send(){if(busy)return;busy=true;try{await call('pose',state());}catch(e){show(e.message);document.exitPointerLock();}finally{busy=false;}}
  function update(t){if(!active||!root.isConnected)return;
    const dt=Math.min(.09,(t-last)/1000);last=t;
    const x=Number(keys.has('KeyD'))-Number(keys.has('KeyA')),z=Number(keys.has('KeyS'))-Number(keys.has('KeyW')),a=angles[0]*Math.PI/180;
    pos[0]+=dt*(x*Math.cos(a)+z*Math.sin(a));pos[2]+=dt*(-x*Math.sin(a)+z*Math.cos(a));pos[1]+=dt*(Number(keys.has('KeyE'))-Number(keys.has('KeyQ')));
    pos=pos.map(v=>Math.min(24,Math.max(-24,v)));angles[2]=Math.max(-90,Math.min(90,angles[2]+dt*45*(Number(keys.has('KeyX'))-Number(keys.has('KeyZ')))));
    if(t-sent>45){sent=t;send();}requestAnimationFrame(update);
  }
  screen.onclick=()=>{if(!active)screen.requestPointerLock()?.catch(e=>show(e.message));};
  screen.oncontextmenu=e=>e.preventDefault();
  screen.onmousemove=e=>{if(active){angles[0]=(angles[0]-e.movementX*.18+540)%360-180;angles[1]=Math.max(-88,Math.min(88,angles[1]-e.movementY*.18));}};
  screen.onmousedown=e=>{if(active&&[0,2].includes(e.button))btn[e.button===2?1:0]=true;};
  screen.onmouseup=e=>{if([0,2].includes(e.button))btn[e.button===2?1:0]=false;};
  const key=e=>{if(active){e.preventDefault();if(e.type==='keydown')keys.add(e.code);else keys.delete(e.code);}};
  const focus=()=>{active=document.pointerLockElement===screen;
    if(active){last=performance.now();requestAnimationFrame(update);}else{keys.clear();btn.fill(false);send();}};
  document.addEventListener('pointerlockchange',focus);document.addEventListener('keydown',key);document.addEventListener('keyup',key);
  const disconnect=new MutationObserver(()=>{if(!root.isConnected){active=false;previewing=false;document.removeEventListener('pointerlockchange',focus);document.removeEventListener('keydown',key);document.removeEventListener('keyup',key);disconnect.disconnect();}});
  disconnect.observe(container,{childList:true,subtree:true});
  action('会话状态',async()=>{const v=await call('status');show('采样 '+v.sequence+'，错过 '+v.missed_ticks+' 个定时点。');});
  action('实时预览',async()=>{previewing=!previewing;while(previewing&&root.isConnected){try{const v=await call('preview');const raw=atob(v.rgb),pixels=ctx.createImageData(v.width,v.height);for(let i=0,j=0;i<raw.length;i+=3,j+=4){pixels.data[j]=raw.charCodeAt(i);pixels.data[j+1]=raw.charCodeAt(i+1);pixels.data[j+2]=raw.charCodeAt(i+2);pixels.data[j+3]=255;}canvas.width=v.width;canvas.height=v.height;ctx.putImageData(pixels,0,0);}catch(e){show(e.message);previewing=false;}await new Promise(ok=>setTimeout(ok,450));}});
  action('开始轨迹',async()=>{await call('trace-start');show('正在记录 800 Hz 输入。');});
  action('保存轨迹',async()=>{const v=await call('trace-stop');show('motion.trace，'+v.samples+' 个样本。');});
  action('回放轨迹',async()=>{await call('trace-play');show('正在回放 motion.trace。');});
  action('载入剧本',()=>file.click());
  const file=document.createElement('input');file.type='file';file.accept='.json';file.hidden=true;bar.append(file);
  file.onchange=async()=>{try{if(file.files[0].size>63000)throw Error('剧本超过 63 KB');const spec=JSON.parse(await file.files[0].text());await call('play',{events:spec.events??spec});show('剧本已启动。');}catch(e){show(e.message);}};
  action('录制 30 秒',async()=>{const v=await call('record');show(v.media+' · '+v.report);});
}
