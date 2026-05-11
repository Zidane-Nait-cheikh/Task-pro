// ═══════════════════════════════════════════════════════════
//  Task Pro — Optimised Engine
//  Optimisations applied:
//   1. Debounced search (120ms)
//   2. Single-pass computeStats() — no repeated .filter()
//   3. Async localStorage via requestIdleCallback
//   4. Event-delegated drag & drop (no per-card listeners)
//   5. Smart DOM diffing — patch changed cards, don't rebuild
//   6. Targeted countdown refresh (skip charts)
//   7. Chart update guard (hash diff)
//   8. CDN scripts deferred (index.html)
// ═══════════════════════════════════════════════════════════

// ── API layer ───────────────────────────────────────────────
const API = '/api/tasks';
let serverAvailable = true;

// Auth token helpers
function getToken()       { return localStorage.getItem('taskpro_token'); }
function getStoredUser()  { try { return JSON.parse(localStorage.getItem('taskpro_user') || 'null'); } catch { return null; } }

// Update sidebar user pill from a user object { id, username, email }
function setUserPill(user) {
  if (!user) return;
  const pill    = document.getElementById('user-pill');
  const avatar  = document.getElementById('user-avatar');
  const nameEl  = document.getElementById('user-name');
  const emailEl = document.getElementById('user-email');
  if (!pill) return;
  nameEl.textContent  = user.username || 'User';
  emailEl.textContent = user.email    || '';
  avatar.textContent  = (user.username || 'U').charAt(0).toUpperCase();
}

// Called after successful login — re-init the app
async function onAuthSuccess(user) {
  setUserPill(user);
  // re-fetch tasks with the new token
  try {
    tasks = await apiFetch(API);
  } catch (_) {
    tasks = [];
  }
  if (tasks.length === 0) {
    try { await seedIfEmpty(); tasks = await apiFetch(API); } catch (_) {}
  }
  render();
  updateCharts();
}
window.addEventListener('taskpro:authed', e => onAuthSuccess(e.detail));

// ── LocalStorage fallback (used when server is unreachable / Netlify) ──
const localStore = {
  _load() { return JSON.parse(localStorage.getItem('taskpro_tasks') || '[]'); },
  _save(t) { localStorage.setItem('taskpro_tasks', JSON.stringify(t)); },
  async route(url, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const body   = opts.body ? JSON.parse(opts.body) : null;
    let   list   = this._load();
    const parseSubs = v => typeof v === 'string' ? JSON.parse(v || '[]') : (v || []);

    if (method === 'GET' && url === API) return list;

    if (method === 'POST' && url === API) {
      const t = {
        id: body.id || uid(), name: body.name || '', desc: body.desc || '',
        status: body.status || 'todo', priority: body.priority || 'medium',
        due: body.due || '', category: body.category || '',
        progress: body.progress || 0, subtasks: parseSubs(body.subtasks),
        createdAt: body.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      list.unshift(t); this._save(list); return t;
    }

    const m = url.match(/\/api\/tasks\/([^/]+)$/);
    if (m) {
      const id = m[1], idx = list.findIndex(t => t.id === id);
      if (method === 'GET') { if (idx===-1) throw new Error('Not found'); return list[idx]; }
      if (method === 'PUT') {
        if (idx===-1) throw new Error('Not found');
        list[idx] = { ...list[idx], ...body,
          subtasks: body.subtasks !== undefined ? parseSubs(body.subtasks) : list[idx].subtasks,
          updatedAt: new Date().toISOString() };
        this._save(list); return list[idx];
      }
      if (method === 'PATCH') {
        if (idx===-1) throw new Error('Not found');
        const patch = {};
        Object.entries(body).forEach(([k,v]) => { patch[k] = k==='subtasks' ? parseSubs(v) : v; });
        list[idx] = { ...list[idx], ...patch, updatedAt: new Date().toISOString() };
        this._save(list); return list[idx];
      }
      if (method === 'DELETE') {
        if (idx===-1) throw new Error('Not found');
        list.splice(idx,1); this._save(list); return { deleted: id };
      }
    }
    if (url.includes('/api/notify/')) return { sent: false, offline: true };
    throw new Error(`localStore: unhandled ${method} ${url}`);
  }
};

async function apiFetch(url, options = {}) {
  if (!serverAvailable) return localStore.route(url, options);
  const token = getToken();
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(url, { headers, ...options });
  if (res.status === 401) {
    // Token expired or missing — show login screen
    if (window.showAuthOverlay) window.showAuthOverlay();
    const err = new Error('Please sign in');
    err.isAuthError = true;
    throw err;
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

// ── State ──────────────────────────────────────────────────
let tasks         = [];   // loaded from DB on init
let currentFilter = 'all';
let currentSort   = 'created';
let currentView   = 'list';
let editingId     = null;
let deletingId    = null;
let searchQuery       = '';
let currentDateFilter = '';   // ISO date string, set when clicking a week-view day
let donutChart    = null;
let barChart      = null;
let ganttChart    = null;
let categoryChart = null;
let trendChart    = null;
let dragSrcId     = null;
let prevCounts    = { total:0, inprogress:0, done:0, overdue:0 };
let _lastStatsHash = '';

// ── Helpers ────────────────────────────────────────────────
const uid  = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
const esc  = s  => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const cap  = s  => s.charAt(0).toUpperCase() + s.slice(1);
// save() — drag-drop reorder is in-memory only; server has no reorder endpoint
function save() { /* order preserved in-memory; no server-side reorder needed */ }

// ① Debounce
function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function fmtDate(d) {
  if (!d) return null;
  return new Date(d + 'T00:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'});
}
function isOverdue(d) {
  if (!d) return false;
  const t = new Date(); t.setHours(0,0,0,0);
  return new Date(d + 'T00:00:00') < t;
}
function daysUntil(d) {
  if (!d) return null;
  const t = new Date(); t.setHours(0,0,0,0);
  return Math.round((new Date(d + 'T00:00:00') - t) / 86400000);
}
function dueBadge(task) {
  if (!task.due || task.status === 'done') return '';
  const n = daysUntil(task.due);
  if (n < 0)  return `<span class="due-badge text-[11px] px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-400" data-task-id="${task.id}">⚠ ${Math.abs(n)}d overdue</span>`;
  if (n === 0) return `<span class="due-badge text-[11px] px-2 py-0.5 rounded-full bg-amber-400/10 text-amber-300" data-task-id="${task.id}">Due today</span>`;
  if (n === 1) return `<span class="due-badge text-[11px] px-2 py-0.5 rounded-full bg-amber-400/10 text-amber-300" data-task-id="${task.id}">Tomorrow</span>`;
  if (n <= 3)  return `<span class="due-badge text-[11px] px-2 py-0.5 rounded-full bg-amber-400/10 text-amber-400" data-task-id="${task.id}">${n}d left</span>`;
  return `<span class="due-badge text-[11px] px-2 py-0.5 rounded-full bg-white/5 text-gray-500" data-task-id="${task.id}">${fmtDate(task.due)}</span>`;
}

// ② Single-pass stats aggregation
function computeStats() {
  const s = {
    total:0, todo:0, inprogress:0, done:0, overdue:0,
    byPriority:{ high:{todo:0,inprogress:0,done:0}, medium:{todo:0,inprogress:0,done:0}, low:{todo:0,inprogress:0,done:0} },
    byCat:{},
    withDue:[],
    byDay:{ created:{}, completed:{} },
  };
  const today7 = Array.from({length:7}, (_,i) => {
    const d = new Date(); d.setDate(d.getDate()-(6-i)); return d.toISOString().slice(0,10);
  });
  today7.forEach(k => { s.byDay.created[k]=0; s.byDay.completed[k]=0; });

  tasks.forEach(t => {
    s.total++;
    s[t.status]++;
    s.byPriority[t.priority][t.status]++;
    if (isOverdue(t.due) && t.status!=='done') s.overdue++;
    if (t.due) s.withDue.push(t);
    const cat = t.category||'(none)';
    if (!s.byCat[cat]) s.byCat[cat]={todo:0,inprogress:0,done:0};
    s.byCat[cat][t.status]++;
    const ck = t.createdAt?.slice(0,10);
    if (ck && s.byDay.created[ck] !== undefined) s.byDay.created[ck]++;
    if (t.status==='done' && ck && s.byDay.completed[ck] !== undefined) s.byDay.completed[ck]++;
  });
  return s;
}

// ── Animated Counter ────────────────────────────────────────
function animateCount(el, from, to, dur = 350) {
  if (from === to || !el) return;
  // Pop the number element
  el.classList.remove('num-pop');
  void el.offsetWidth; // reflow to restart animation
  el.classList.add('num-pop');
  setTimeout(() => el.classList.remove('num-pop'), 400);
  const start = performance.now();
  const diff  = to - from;
  const step  = ts => {
    const p = Math.min((ts-start)/dur, 1);
    const e = p < .5 ? 2*p*p : -1+(4-2*p)*p;
    el.textContent = Math.round(from + diff*e);
    if (p < 1) requestAnimationFrame(step); else el.textContent = to;
  };
  requestAnimationFrame(step);
}

// ── Toast ───────────────────────────────────────────────────
function toast(msg, type='success', duration=3000) {
  const icons  = { success:'<svg style="width:14px;height:14px;flex-shrink:0" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>', error:'<svg style="width:14px;height:14px;flex-shrink:0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" d="M6 18L18 6M6 6l12 12"/></svg>', info:'<svg style="width:14px;height:14px;flex-shrink:0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path stroke-linecap="round" d="M12 8v4M12 16h.01"/></svg>' };
  const colors = { success:'toast-success', error:'toast-error', info:'toast-info' };
  const iColor = { success:'text-green-400', error:'text-rose-400', info:'text-brand' };
  const el = document.createElement('div');
  el.className = `toast ${colors[type]}`;
  el.innerHTML = `<span class="text-base ${iColor[type]} flex-shrink-0">${icons[type]}</span>
    <span class="flex-1">${esc(msg)}</span>
    <button class="text-gray-600 hover:text-gray-300 ml-2 flex-shrink-0 flex items-center" onclick="this.parentElement.remove()"><svg style="width:12px;height:12px" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" d="M6 18L18 6M6 6l12 12"/></svg></button>`;
  document.getElementById('toast-container').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(()=>el.remove(), 300); }, duration);
}

// ── Ripple ──────────────────────────────────────────────────
function addRipple(e) {
  const btn = e.currentTarget;
  const c = document.createElement('span');
  const d = Math.max(btn.clientWidth, btn.clientHeight);
  const r = btn.getBoundingClientRect();
  c.className = 'ripple';
  c.style.cssText = `width:${d}px;height:${d}px;left:${e.clientX-r.left-d/2}px;top:${e.clientY-r.top-d/2}px`;
  btn.appendChild(c);
  setTimeout(()=>c.remove(), 600);
}

// ── Confetti ────────────────────────────────────────────────
let confettiRunning = false;
function launchConfetti() {
  if (confettiRunning) return;
  confettiRunning = true;
  const canvas = document.getElementById('confetti-canvas');
  const ctx = canvas.getContext('2d');
  canvas.width = window.innerWidth; canvas.height = window.innerHeight;
  canvas.style.display = 'block';
  const colors = ['#7c6fff','#4ade80','#38bdf8','#f59e0b','#fb7185','#a78bfa'];
  const pieces = Array.from({length:120}, () => ({
    x:Math.random()*canvas.width, y:Math.random()*-canvas.height,
    r:Math.random()*6+3, color:colors[Math.floor(Math.random()*colors.length)],
    tiltAngle:0, tiltSpeed:Math.random()*.1+.05, vy:Math.random()*2+1.5, vx:Math.random()*2-1,
  }));
  let frame = 0;
  function draw() {
    ctx.clearRect(0,0,canvas.width,canvas.height);
    pieces.forEach(p => {
      p.tiltAngle += p.tiltSpeed; p.y += p.vy; p.x += p.vx + Math.sin(frame/30)*.4;
      const tilt = Math.sin(p.tiltAngle)*12;
      ctx.beginPath(); ctx.lineWidth = p.r; ctx.strokeStyle = p.color;
      ctx.moveTo(p.x+tilt+p.r/2,p.y); ctx.lineTo(p.x+tilt,p.y+tilt+p.r/2); ctx.stroke();
    });
    frame++;
    if (frame < 200) requestAnimationFrame(draw);
    else { ctx.clearRect(0,0,canvas.width,canvas.height); canvas.style.display='none'; confettiRunning=false; }
  }
  requestAnimationFrame(draw);
}

// ── Charts ──────────────────────────────────────────────────
function initCharts() {
  Chart.defaults.color = '#9ca3af';
  Chart.defaults.font.size = 11;
  Chart.defaults.font.family = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const tip = { backgroundColor:'#1e1e2a', borderColor:'#374151', borderWidth:1, padding:10, titleColor:'#e5e7eb', bodyColor:'#9ca3af', cornerRadius:8, displayColors:true, boxWidth:8, boxHeight:8 };

  donutChart = new Chart(document.getElementById('donut-chart').getContext('2d'), {
    type:'doughnut',
    data:{ labels:['To Do','In Progress','Done'],
      datasets:[{ data:[0,0,0], backgroundColor:['#4b5563','#38bdf8','#4ade80'],
        borderColor:'#12121a', borderWidth:3, hoverOffset:8 }]},
    options:{ responsive:true, maintainAspectRatio:false, cutout:'74%',
      plugins:{ legend:{display:false}, tooltip:{...tip, callbacks:{label:ctx=>` ${ctx.label}: ${ctx.parsed}`}}},
      animation:{animateRotate:true, animateScale:true, duration:950, easing:'easeOutQuart'} }
  });

  barChart = new Chart(document.getElementById('bar-chart').getContext('2d'), {
    type:'bar',
    data:{ labels:['High','Medium','Low'], datasets:[
      { label:'To Do',       data:[0,0,0], backgroundColor:'rgba(75,85,99,.9)',   borderRadius:5, borderSkipped:false },
      { label:'In Progress', data:[0,0,0], backgroundColor:'rgba(56,189,248,.85)', borderRadius:5, borderSkipped:false },
      { label:'Done',        data:[0,0,0], backgroundColor:'rgba(74,222,128,.85)', borderRadius:5, borderSkipped:false },
    ]},
    options:{ responsive:true, maintainAspectRatio:false, plugins:{legend:{display:false},tooltip:tip},
      scales:{ x:{stacked:true,grid:{display:false},border:{display:false},ticks:{font:{size:11},color:'#6b7280'}},
               y:{stacked:true,grid:{color:'rgba(42,42,61,0.6)'},border:{display:false},ticks:{stepSize:1,font:{size:11},color:'#6b7280'}} },
      animation:{ duration:700, easing:'easeOutCubic', delay(ctx){ return ctx.dataIndex*60 + ctx.datasetIndex*15; } } }
  });

  ganttChart = new Chart(document.getElementById('gantt-chart').getContext('2d'), {
    type:'bar',
    data:{ labels:[], datasets:[
      { label:'Overdue',     data:[], backgroundColor:'rgba(248,113,113,.8)', borderRadius:4, borderSkipped:false },
      { label:'In Progress', data:[], backgroundColor:'rgba(56,189,248,.8)',  borderRadius:4, borderSkipped:false },
      { label:'Upcoming',    data:[], backgroundColor:'rgba(124,111,255,.8)', borderRadius:4, borderSkipped:false },
      { label:'Done',        data:[], backgroundColor:'rgba(74,222,128,.6)',  borderRadius:4, borderSkipped:false },
    ]},
    options:{ indexAxis:'y', responsive:true, maintainAspectRatio:false,
      plugins:{ legend:{display:true,position:'bottom',labels:{color:'#9ca3af',boxWidth:8,boxHeight:8,borderRadius:3,padding:8,font:{size:10},usePointStyle:true,pointStyle:'rectRounded'}},
        tooltip:{...tip, callbacks:{label:ctx=>{ const [s,e]=Array.isArray(ctx.raw)?ctx.raw:[0,0]; if(!s&&!e) return null; return ` ${ctx.dataset.label}: day ${s>=0?'+'+s:s} → ${e>=0?'+'+e:e}`; }}}},
      scales:{
        x:{grid:{color:'rgba(42,42,61,0.6)'},border:{display:false},ticks:{font:{size:10},color:'#6b7280',maxTicksLimit:6,callback:v=>v===0?'Today':(v>0?`+${v}d`:`${v}d`)}},
        y:{grid:{display:false},border:{display:false},
          afterFit(s){ s.width = Math.min(s.width, s.chart.width * 0.40); },
          ticks:{font:{size:10},color:'#9ca3af',
            callback(val,idx){ const lbl=this.chart.data.labels[idx]||''; const w=this.chart.width; const max=w<300?7:w<380?10:w<500?13:18; return lbl.length>max?lbl.slice(0,max-1)+'…':lbl; }}}
      },
      animation:{ duration:750, easing:'easeOutCubic', delay(ctx){ return ctx.dataIndex*55; } } }
  });

  categoryChart = new Chart(document.getElementById('category-chart').getContext('2d'), {
    type:'bar',
    data:{ labels:[], datasets:[
      { label:'To Do',       data:[], backgroundColor:'rgba(75,85,99,.9)',   borderRadius:5, borderSkipped:false },
      { label:'In Progress', data:[], backgroundColor:'rgba(56,189,248,.85)', borderRadius:5, borderSkipped:false },
      { label:'Done',        data:[], backgroundColor:'rgba(74,222,128,.85)', borderRadius:5, borderSkipped:false },
    ]},
    options:{ indexAxis:'y', responsive:true, maintainAspectRatio:false,
      plugins:{legend:{display:true,position:'bottom',labels:{color:'#9ca3af',boxWidth:8,boxHeight:8,borderRadius:3,padding:8,font:{size:10},usePointStyle:true,pointStyle:'rectRounded'}},tooltip:tip},
      scales:{
        x:{stacked:true,grid:{color:'rgba(42,42,61,0.6)'},border:{display:false},ticks:{stepSize:1,font:{size:10},color:'#6b7280',maxTicksLimit:6}},
        y:{stacked:true,grid:{display:false},border:{display:false},
          afterFit(s){ s.width = Math.min(s.width, s.chart.width * 0.38); },
          ticks:{font:{size:10},color:'#9ca3af',
            callback(val,idx){ const lbl=this.chart.data.labels[idx]||''; const w=this.chart.width; const max=w<300?8:w<400?11:w<520?14:20; return lbl.length>max?lbl.slice(0,max-1)+'…':lbl; }}}
      },
      animation:{ duration:650, easing:'easeOutCubic', delay(ctx){ return ctx.dataIndex*70 + ctx.datasetIndex*20; } } }
  });

  const dayLabels = Array.from({length:7}, (_,i)=>{
    const d=new Date(); d.setDate(d.getDate()-(6-i));
    return d.toLocaleDateString('en-US',{weekday:'short',month:'numeric',day:'numeric'});
  });
  trendChart = new Chart(document.getElementById('trend-chart').getContext('2d'), {
    type:'line',
    data:{ labels:dayLabels, datasets:[
      { label:'Created',   data:[0,0,0,0,0,0,0], borderColor:'#7c6fff', backgroundColor:'rgba(124,111,255,.15)', fill:true, tension:.45, pointRadius:3, pointHoverRadius:5, pointBackgroundColor:'#7c6fff', pointBorderColor:'#12121a', pointBorderWidth:1.5, borderWidth:2.5 },
      { label:'Completed', data:[0,0,0,0,0,0,0], borderColor:'#4ade80', backgroundColor:'rgba(74,222,128,.1)',  fill:true, tension:.45, pointRadius:3, pointHoverRadius:5, pointBackgroundColor:'#4ade80', pointBorderColor:'#12121a', pointBorderWidth:1.5, borderWidth:2.5 },
    ]},
    options:{ responsive:true, maintainAspectRatio:false,
      plugins:{legend:{display:false},tooltip:{...tip,mode:'index',intersect:false}},
      scales:{ x:{grid:{display:false},border:{display:false},ticks:{font:{size:10},color:'#6b7280',maxRotation:0,maxTicksLimit:7,
            callback(val,idx){ const lbl=this.getLabelForValue(val)||''; const w=this.chart.width; return w<350 && idx%2!==0 ? '' : lbl; }}},
               y:{grid:{color:'rgba(42,42,61,0.5)'},border:{display:false},ticks:{stepSize:1,font:{size:10},color:'#6b7280'},min:0} },
      animation:{duration:1100, easing:'easeInOutQuart'}, interaction:{mode:'nearest',axis:'x',intersect:false} }
  });
}

// ⑦ Chart update guard + ② single-pass stats
function updateCharts() {
  const s = computeStats();

  // ⑦ Skip if nothing changed
  const hash = `${s.total}|${s.todo}|${s.inprogress}|${s.done}|${s.overdue}`;
  if (hash === _lastStatsHash) return;
  _lastStatsHash = hash;

  // Animated stat counters
  animateCount(document.getElementById('stat-total'),     prevCounts.total,      s.total);
  animateCount(document.getElementById('stat-inprogress'),prevCounts.inprogress, s.inprogress);
  animateCount(document.getElementById('stat-done'),      prevCounts.done,       s.done);
  animateCount(document.getElementById('stat-overdue'),   prevCounts.overdue,    s.overdue);
  prevCounts = { total:s.total, inprogress:s.inprogress, done:s.done, overdue:s.overdue };

  // Donut
  donutChart.data.datasets[0].data = [s.todo, s.inprogress, s.done];
  donutChart.update();
  document.getElementById('donut-center').textContent = s.total;
  const lt = document.getElementById('legend-todo'); if(lt) lt.textContent = s.todo;
  const li = document.getElementById('legend-inprogress'); if(li) li.textContent = s.inprogress;
  const ld = document.getElementById('legend-done'); if(ld) ld.textContent = s.done;

  // Bar
  const prios = ['high','medium','low'];
  barChart.data.datasets[0].data = prios.map(p=>s.byPriority[p].todo);
  barChart.data.datasets[1].data = prios.map(p=>s.byPriority[p].inprogress);
  barChart.data.datasets[2].data = prios.map(p=>s.byPriority[p].done);
  barChart.update();

  // Priority bars
  prios.forEach(p => {
    const bp = s.byPriority[p];
    const total_p = bp.todo + bp.inprogress + bp.done;
    const pct = total_p===0 ? 0 : Math.round(bp.done/total_p*100);
    document.getElementById(`pct-${p}`).textContent = pct+'%';
    document.getElementById(`bar-${p}`).style.width = pct+'%';
  });
  const oPct = s.total===0 ? 0 : Math.round(s.done/s.total*100);
  document.getElementById('pct-overall').textContent = oPct+'%';
  document.getElementById('bar-overall').style.width = oPct+'%';

  // Ring
  const circ = 163.36;
  document.getElementById('ring-circle').style.strokeDashoffset = circ-(oPct/100)*circ;
  document.getElementById('ring-pct').textContent   = oPct+'%';
  document.getElementById('ring-label').textContent = `${s.done} / ${s.total} done`;

  // Badges
  document.getElementById('badge-all').textContent        = s.total;
  document.getElementById('badge-todo').textContent       = s.todo;
  document.getElementById('badge-inprogress').textContent = s.inprogress;
  document.getElementById('badge-done').textContent       = s.done;

  // ── Gantt ──────────────────────────────────────
  const withDue = s.withDue.sort((a,b)=>new Date(a.due)-new Date(b.due));
  const gl=[],go=[],gi=[],gu=[],gd=[];
  withDue.forEach(t => {
    const n = daysUntil(t.due);
    const name = t.name.length>20 ? t.name.slice(0,18)+'…' : t.name;
    gl.push(name);
    const bar = n<0 ? [n,0] : [0, Math.max(n,.3)];
    go.push(t.status!=='done'&&n<0  ? bar : null);
    gi.push(t.status==='inprogress' ? bar : null);
    gu.push(t.status==='todo'&&n>=0 ? bar : null);
    gd.push(t.status==='done'       ? bar : null);
  });
  ganttChart.data.labels=[...gl];
  ganttChart.data.datasets[0].data=go; ganttChart.data.datasets[1].data=gi;
  ganttChart.data.datasets[2].data=gu; ganttChart.data.datasets[3].data=gd;
  ganttChart.update();

  // ── Category ───────────────────────────────────
  const catNames = Object.keys(s.byCat).sort((a,b)=>{
    const ta=s.byCat[a].todo+s.byCat[a].inprogress+s.byCat[a].done;
    const tb=s.byCat[b].todo+s.byCat[b].inprogress+s.byCat[b].done;
    return tb-ta;
  });
  categoryChart.data.labels = catNames;
  categoryChart.data.datasets[0].data = catNames.map(c=>s.byCat[c].todo);
  categoryChart.data.datasets[1].data = catNames.map(c=>s.byCat[c].inprogress);
  categoryChart.data.datasets[2].data = catNames.map(c=>s.byCat[c].done);
  categoryChart.update();
  const catCountEl = document.getElementById('cat-count');
  if (catCountEl) catCountEl.textContent = `${catNames.filter(c=>c!=='(none)').length} categories`;

  // ── Trend ──────────────────────────────────────
  const dayKeys = Object.keys(s.byDay.created);
  trendChart.data.datasets[0].data = dayKeys.map(k=>s.byDay.created[k]);
  trendChart.data.datasets[1].data = dayKeys.map(k=>s.byDay.completed[k]);
  trendChart.update();

  // ── Workload Gauge ─────────────────────────────
  const open  = s.todo + s.inprogress;
  const wPct  = s.total===0 ? 0 : Math.round(open/s.total*100);
  const arc   = document.getElementById('gauge-arc');
  const needle= document.getElementById('gauge-needle');
  if (arc)    { arc.style.strokeDashoffset = 157-(wPct/100)*157; arc.style.stroke = wPct<50?'#4ade80':wPct<80?'#fbbf24':'#f87171'; }
  if (needle) needle.style.transform = `rotate(${-90+(wPct/100)*180}deg)`;
  const g = id => document.getElementById(id);
  if (g('gauge-label'))   g('gauge-label').textContent   = wPct+'%';
  if (g('gauge-todo'))    g('gauge-todo').textContent    = s.todo;
  if (g('gauge-active'))  g('gauge-active').textContent  = s.inprogress;
  if (g('gauge-overdue')) g('gauge-overdue').textContent = s.overdue;
  if (g('gauge-done'))    g('gauge-done').textContent    = s.done;

  // Celebrate
  if (s.total > 0 && s.done === s.total) launchConfetti();
}

// ── Filter/Sort ─────────────────────────────────────────────
function getFiltered() {
  let r = [...tasks];
  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    r = r.filter(t => t.name.toLowerCase().includes(q) || (t.desc||'').toLowerCase().includes(q) || (t.category||'').toLowerCase().includes(q));
  }
  if (currentDateFilter) r = r.filter(t => t.due === currentDateFilter);
  if (['todo','inprogress','done'].includes(currentFilter)) r = r.filter(t=>t.status===currentFilter);
  else if (['high','medium','low'].includes(currentFilter)) r = r.filter(t=>t.priority===currentFilter);
  const po = {high:0,medium:1,low:2};
  r.sort((a,b)=>{
    if (currentSort==='priority') return po[a.priority]-po[b.priority];
    if (currentSort==='name')     return a.name.localeCompare(b.name);
    if (currentSort==='due') { if(!a.due&&!b.due) return 0; if(!a.due) return 1; if(!b.due) return -1; return new Date(a.due)-new Date(b.due); }
    return new Date(b.createdAt)-new Date(a.createdAt);
  });
  return r;
}

// ── Search highlight ─────────────────────────────────────────
function highlight(text, q) {
  if (!q) return esc(text);
  return esc(text).replace(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')})`, 'gi'),
    '<mark class="bg-brand/30 text-brand rounded px-0.5">$1</mark>');
}

// ── Tag helpers ──────────────────────────────────────────────
const statusTagCls = { todo:'bg-white/5 text-gray-500', inprogress:'bg-sky-400/10 text-sky-400', done:'bg-green-400/10 text-green-400' };
const statusLbl    = { todo:'To Do', inprogress:'In Progress', done:'Done' };
const prioTagCls   = { high:'bg-rose-500/10 text-rose-400', medium:'bg-amber-400/10 text-amber-400', low:'bg-teal-400/10 text-teal-400' };
const prioBorderCls= { high:'border-l-rose-500', medium:'border-l-amber-400', low:'border-l-teal-400' };

// ── Modal progress slider live update ───────────────────────
function updateProgSlider(v) {
  const val  = parseInt(v, 10);
  const fill = document.getElementById('task-progress-fill');
  const lbl  = document.getElementById('task-progress-val');
  if (fill) { fill.style.width = val+'%'; fill.style.background = val>0 ? progBg(val,false) : 'transparent'; }
  if (lbl)  { lbl.textContent = val+'%'; lbl.style.color = val>0 ? progColor(val,false) : '#9ca3af'; }
  // update thumb glow colour to match zone
  const slider = document.getElementById('task-progress');
  if (slider) slider.style.setProperty('--thumb-glow', val>0 ? progColor(val,false)+'44' : 'rgba(124,111,255,0.25)');
}

// ── Progress colour helpers ──────────────────────────────────
function progBg(p, done) {
  if (done || p === 100) return 'linear-gradient(135deg,#22c55e,#4ade80)';
  if (p >= 75) return 'linear-gradient(135deg,#7c6fff,#06b6d4)';
  if (p >= 50) return 'linear-gradient(135deg,#f59e0b,#7c6fff)';
  if (p >= 25) return 'linear-gradient(135deg,#f97316,#f59e0b)';
  if (p >   0) return 'linear-gradient(135deg,#ef4444,#f97316)';
  return 'transparent';
}
function progColor(p, done) {
  if (done || p === 100) return '#4ade80';
  if (p >= 75) return '#06b6d4';
  if (p >= 50) return '#7c6fff';
  if (p >= 25) return '#f59e0b';
  return '#f97316';
}

// ── ⑤ Build card once ───────────────────────────────────────
function buildCardInner(task, mini=false) {
  const done = task.status==='done';
  const q    = searchQuery;
  // Progress: derive from subtasks if any exist, else use manual value
  const subs    = task.subtasks || [];
  const subDone = subs.filter(s=>s.done).length;
  const prog    = subs.length ? Math.round(subDone/subs.length*100) : (task.progress ?? 0);
  const showProg = !mini; // always show progress bar in list view
  return `
    <button data-action="toggle" data-id="${task.id}"
      class="flex-shrink-0 mt-0.5 w-5 h-5 rounded-full border-2 ${done?'bg-green-500 border-green-500':'border-border hover:border-brand'} flex items-center justify-center transition-all">
      ${done?'<span class="text-white text-[10px] font-bold">✓</span>':''}
    </button>
    <div class="flex-1 min-w-0">
      <p class="card-name text-sm font-semibold mb-1 truncate ${done?'line-through text-gray-500':'text-gray-100'} cursor-pointer hover:text-brand transition-colors"
         data-action="detail" data-id="${task.id}">${highlight(task.name,q)}</p>
      ${(!mini&&task.desc)?`<p class="text-xs text-gray-500 mb-2 line-clamp-1">${highlight(task.desc,q)}</p>`:''}
      <div class="card-meta flex flex-wrap items-center gap-1.5">
        <span data-action="cycle-status" data-id="${task.id}" title="Click to change status"
          class="text-[11px] font-medium px-2 py-0.5 rounded-full cursor-pointer hover:opacity-80 transition-opacity ${statusTagCls[task.status]}">${statusLbl[task.status]}</span>
        <span class="text-[11px] font-medium px-2 py-0.5 rounded-full ${prioTagCls[task.priority]}">${cap(task.priority)}</span>
        ${task.category?`<span class="text-[11px] font-medium px-2 py-0.5 rounded-full bg-brand/10 text-brand">${highlight(task.category,q)}</span>`:''}
        ${dueBadge(task)}
        ${(()=>{const ss=task.subtasks||[];if(!ss.length)return '';const d=ss.filter(s=>s.done).length,t=ss.length,all=d===t;return `<span class="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full font-medium" style="background:${all?'rgba(74,222,128,.1)':'rgba(255,255,255,.05)'};color:${all?'#4ade80':'#6b7280'}">${all?'<svg style="width:9px;height:9px" fill="none" stroke="currentColor" stroke-width="3" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>':'<svg style="width:9px;height:9px" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>'}${d}/${t}</span>`;})()}
      </div>
      ${!mini && showProg ? `<div class="mt-2.5 flex items-center gap-2">
        <div class="flex-1 h-2 rounded-full overflow-hidden" style="background:rgba(255,255,255,0.06)">
          <div class="h-full rounded-full transition-all duration-700${prog>0&&prog<100&&!done?' prog-active':''}"
            style="width:${done?100:prog}%;background:${progBg(prog,done)};min-width:${prog>0?'6px':'0'}"></div>
        </div>
        <span class="text-[10px] flex-shrink-0 w-8 text-right font-semibold tabular-nums"
          style="color:${progColor(prog,done)}">${done?'100':prog}%</span>
      </div>` : ''}
    </div>
    <div class="card-actions flex gap-1 opacity-30 sm:opacity-0 group-hover:opacity-100 transition-all flex-shrink-0">
      <button data-action="detail" data-id="${task.id}" class="w-7 h-7 flex items-center justify-center rounded-lg bg-surface border border-border text-gray-500 hover:text-brand hover:border-brand/50 transition-all" title="View detail"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path stroke-linecap="round" d="M12 7v5l3 3"/></svg></button>
      <button data-action="edit"   data-id="${task.id}" class="w-7 h-7 flex items-center justify-center rounded-lg bg-surface border border-border text-gray-500 hover:text-white hover:border-brand transition-all" title="Edit"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/></svg></button>
      <button data-action="delete" data-id="${task.id}" class="w-7 h-7 flex items-center justify-center rounded-lg bg-surface border border-border text-gray-500 hover:text-rose-400 hover:border-rose-500/50 transition-all" title="Delete"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg></button>
    </div>`;
}

function makeCard(task, mini=false) {
  const card = document.createElement('div');
  card.className = `task-card group flex items-start gap-3.5 bg-surface-2 border border-border border-l-2 ${prioBorderCls[task.priority]} rounded-xl px-4 py-3.5 hover:border-brand/50 hover:bg-surface-3 hover:shadow-card hover:-translate-y-0.5 transition-all ${task.status==='done'?'opacity-60':''}`;
  card.dataset.id = task.id;
  card.dataset.status   = task.status;
  card.dataset.priority = task.priority;
  card.draggable = true;
  card.innerHTML = buildCardInner(task, mini);
  return card;
}

// ⑤ Patch a card in-place when only its content changed
function patchCard(card, task, mini=false) {
  const prevStatus   = card.dataset.status;
  const prevPriority = card.dataset.priority;
  const prevDone     = prevStatus === 'done';
  const nowDone      = task.status === 'done';

  // Only rebuild innerHTML if something changed (data-fingerprint)
  const subsFp = (task.subtasks||[]).map(s=>`${s.id}:${s.done}`).join(',');
  const fp = `${task.name}|${task.desc}|${task.status}|${task.priority}|${task.due}|${task.category}|${task.progress??0}|${subsFp}|${searchQuery}`;
  if (card.dataset.fp === fp) return; // nothing changed — skip
  card.dataset.fp = fp;

  // Update classes
  card.dataset.status   = task.status;
  card.dataset.priority = task.priority;
  card.className = `task-card group flex items-start gap-3.5 bg-surface-2 border border-border border-l-2 ${prioBorderCls[task.priority]} rounded-xl px-4 py-3.5 hover:border-brand/50 hover:bg-surface-3 hover:shadow-card hover:-translate-y-0.5 transition-all ${nowDone?'opacity-60':''}`;

  // Rebuild inner HTML (still faster than building a whole new card + DOM insertion)
  card.innerHTML = buildCardInner(task, mini);
}

// ── ⑤ Render: List (DOM-diffing) ────────────────────────────
function renderList() {
  const filtered = getFiltered();
  const list  = document.getElementById('task-list');
  const empty = document.getElementById('empty-state');
  document.getElementById('task-count').textContent = `${filtered.length} task${filtered.length!==1?'s':''}`;

  // Build a map of existing cards
  const existing = new Map();
  list.querySelectorAll('.task-card').forEach(el => existing.set(el.dataset.id, el));

  const newIds = new Set(filtered.map(t=>t.id));

  // Remove cards that no longer belong
  existing.forEach((el, id) => { if (!newIds.has(id)) el.remove(); });

  if (filtered.length===0) { empty.style.display='block'; return; }
  empty.style.display='none';

  // Insert/patch every card at its correct position (new cards go inline, not appended at end)
  filtered.forEach((task, i) => {
    let card = existing.get(task.id);
    if (!card) {
      card = makeCard(task, false);
      card.style.animationDelay = `${i * 38}ms`;
    } else {
      patchCard(card, task, false);
    }
    if (list.children[i] !== card) list.insertBefore(card, list.children[i] || null);
  });
}

// ── ⑤ Render: Kanban (DOM-diffing) ──────────────────────────
function renderKanban() {
  ['todo','inprogress','done'].forEach(col => {
    const container = document.getElementById(`kcol-${col}`);
    const badge     = document.getElementById(`kcol-badge-${col}`);

    const colTasks = tasks.filter(t => {
      if (searchQuery) { const q=searchQuery.toLowerCase(); if(!t.name.toLowerCase().includes(q)&&!(t.desc||'').toLowerCase().includes(q)) return false; }
      return t.status===col;
    });
    badge.textContent = colTasks.length;

    const existing = new Map();
    container.querySelectorAll('.kanban-card').forEach(el => existing.set(el.dataset.id, el));
    const newIds = new Set(colTasks.map(t=>t.id));
    existing.forEach((el,id) => { if(!newIds.has(id)) el.remove(); });

    if (colTasks.length===0) {
      if (!container.querySelector('.drop-hint')) {
        container.innerHTML = `<div class="drop-hint text-center py-6 text-gray-700 text-xs">Drop tasks here</div>`;
      }
      return;
    }
    container.querySelector('.drop-hint')?.remove();

    colTasks.forEach((task,i) => {
      let card = existing.get(task.id);
      if (!card) {
        card = makeCard(task, true);
        card.className = `kanban-card group flex items-start gap-2.5 bg-surface border border-border border-l-2 ${prioBorderCls[task.priority]} rounded-xl px-3 py-3 hover:border-brand/50 hover:shadow-card transition-all ${task.status==='done'?'opacity-60':''}`;
      } else {
        patchCard(card, task, true);
      }
      if (container.children[i] !== card) container.insertBefore(card, container.children[i]||null);
    });
  });
}

// ── ⑥ Targeted countdown refresh ────────────────────────────
function refreshDueBadges() {
  document.querySelectorAll('.due-badge[data-task-id]').forEach(badge => {
    const task = tasks.find(t=>t.id===badge.dataset.taskId);
    if (!task) return;
    const newHTML = dueBadge(task);
    if (badge.outerHTML !== (newHTML||'')) {
      const temp = document.createElement('span');
      temp.innerHTML = newHTML;
      badge.replaceWith(temp.firstChild || document.createTextNode(''));
    }
  });
}
setInterval(() => { if (tasks.some(t=>t.due)) refreshDueBadges(); }, 60000);

// ── Master render ────────────────────────────────────────────
function render() {
  updateCharts();
  renderWeekView();
  if (currentView==='list') renderList();
  else renderKanban();
}

// ── Week Calendar View ────────────────────────────────────────
function renderWeekView() {
  const container = document.getElementById('week-view');
  if (!container) return;
  const today = new Date(); today.setHours(0,0,0,0);
  const dow = today.getDay();
  const monday = new Date(today);
  monday.setDate(today.getDate() - (dow===0 ? 6 : dow-1));
  const dayNames = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const sunday = new Date(monday); sunday.setDate(monday.getDate()+6);
  const fmt = d => d.toLocaleDateString('en-US',{month:'short',day:'numeric'});
  const rangeEl = document.getElementById('week-range');
  if (rangeEl) rangeEl.textContent = `${fmt(monday)} – ${fmt(sunday)}`;
  const cards = Array.from({length:7}, (_,i) => {
    const d = new Date(monday); d.setDate(monday.getDate()+i);
    const iso = d.toISOString().slice(0,10);
    const isToday    = d.getTime()===today.getTime();
    const isPast     = d < today;
    const isSelected = currentDateFilter === iso;
    const active  = tasks.filter(t=>t.due===iso && t.status!=='done');
    const done    = tasks.filter(t=>t.due===iso && t.status==='done');
    const total   = active.length + done.length;
    const cellBg   = isSelected ? 'bg-brand/10 border-brand ring-1 ring-brand/30'
      : isToday   ? 'bg-brand/5 border-brand/40'
      : isPast && active.length ? 'bg-rose-500/5 border-rose-500/30'
      : 'bg-surface-2 border-border hover:border-gray-500 hover:bg-surface-3';
    const numColor = isToday || isSelected ? 'text-brand' : isPast ? 'text-gray-600' : 'text-white';
    const dayColor = isToday || isSelected ? 'text-brand' : 'text-gray-500';
    const badgeBg  = isPast && !isToday ? 'bg-rose-500/20 text-rose-400' : 'bg-brand/20 text-brand';

    const dots = [
      ...active.slice(0,3).map(t => `<div class="w-1.5 h-1.5 rounded-full flex-shrink-0 pointer-events-none" style="background:${isOverdue(t.due)?'#f87171':t.priority==='high'?'#f87171':t.priority==='low'?'#4ade80':'#7c6fff'}"></div>`),
      ...(active.length>3 ? [`<span class="text-[8px] text-gray-600 pointer-events-none">+${active.length-3}</span>`] : []),
    ].join('');

    const taskLines = active.slice(0,2).map(t =>
      `<div class="flex items-center gap-1 pointer-events-none">
         <div class="w-1 h-1 rounded-full flex-shrink-0" style="background:${isOverdue(t.due)?'#f87171':'#7c6fff88'}"></div>
         <span class="text-[9px] truncate ${isOverdue(t.due)?'text-rose-400':'text-gray-500'}" title="${esc(t.name)}">${esc(t.name)}</span>
       </div>`
    ).join('');

    return `<div class="week-day-card flex flex-col border-2 ${cellBg} rounded-2xl p-2 sm:p-2.5 cursor-pointer transition-all select-none relative overflow-hidden" data-date="${iso}" style="min-height:96px">
      ${isToday ? `<div class="absolute inset-0 pointer-events-none" style="background:radial-gradient(circle at 50% 0,rgba(124,111,255,.08) 0%,transparent 70%)"></div>` : ''}
      <div class="flex items-start justify-between mb-1 pointer-events-none">
        <span class="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider ${dayColor}">${dayNames[i]}</span>
        ${total ? `<span class="text-[8px] sm:text-[9px] px-1 py-0.5 rounded-full ${badgeBg} font-bold leading-none">${total}</span>` : ''}
      </div>
      <span class="text-2xl sm:text-3xl font-black ${numColor} leading-none mb-2 pointer-events-none">${d.getDate()}</span>
      <div class="mt-auto pointer-events-none">
        ${active.length || done.length ? `
          <div class="hidden sm:flex flex-col gap-0.5 mb-1.5">${taskLines}</div>
          <div class="flex items-center gap-1">${dots}${!active.length && done.length ? `<span class="text-[9px] text-green-400">✓${done.length}</span>` : ''}</div>
        ` : `<span class="text-[9px] text-gray-700">—</span>`}
      </div>
    </div>`;
  }).join('');

  container.innerHTML = `<div class="grid gap-2" style="grid-template-columns:repeat(7,minmax(68px,1fr))">${cards}</div>`;

  // Click handler — toggle date filter
  container.onclick = e => {
    const cell = e.target.closest('[data-date]'); if(!cell) return;
    const date = cell.dataset.date;
    currentDateFilter = currentDateFilter===date ? '' : date;
    const label = document.getElementById('date-filter-label');
    if (label) {
      if (currentDateFilter) {
        const d = new Date(currentDateFilter+'T00:00:00');
        label.textContent = d.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'});
        label.parentElement.classList.remove('hidden');
      } else {
        label.parentElement.classList.add('hidden');
      }
    }
    renderWeekView();
    if (currentView==='list') renderList();
    else renderKanban();
  };
}

// ── ④ Drag & Drop — event delegation (attach ONCE) ──────────
function initDragDrop() {
  const list = document.getElementById('task-list');

  // List drag-to-reorder
  list.addEventListener('dragstart', e => {
    const card = e.target.closest('.task-card');
    if (!card) return;
    dragSrcId = card.dataset.id;
    setTimeout(() => card.classList.add('dragging'), 0);
    e.dataTransfer.effectAllowed = 'move';
  });
  list.addEventListener('dragend', e => {
    e.target.closest('.task-card')?.classList.remove('dragging');
    list.querySelectorAll('.drop-indicator').forEach(d=>d.remove());
  });
  list.addEventListener('dragover', e => {
    e.preventDefault(); e.dataTransfer.dropEffect = 'move';
    const card = e.target.closest('.task-card');
    if (!card) return;
    list.querySelectorAll('.drop-indicator').forEach(d=>d.remove());
    const ind = document.createElement('div'); ind.className = 'drop-indicator';
    const mid = card.getBoundingClientRect().top + card.getBoundingClientRect().height/2;
    if (e.clientY < mid) card.parentElement.insertBefore(ind, card);
    else card.parentElement.insertBefore(ind, card.nextSibling);
  });
  list.addEventListener('dragleave', e => {
    if (!list.contains(e.relatedTarget)) list.querySelectorAll('.drop-indicator').forEach(d=>d.remove());
  });
  list.addEventListener('drop', e => {
    e.preventDefault();
    list.querySelectorAll('.drop-indicator').forEach(d=>d.remove());
    const card = e.target.closest('.task-card');
    if (!card || !dragSrcId || dragSrcId===card.dataset.id) return;
    const si = tasks.findIndex(t=>t.id===dragSrcId);
    const di = tasks.findIndex(t=>t.id===card.dataset.id);
    if (si<0||di<0) return;
    const [moved] = tasks.splice(si,1); tasks.splice(di,0,moved);
    save(); render();
  });

  // Kanban column listeners (once each)
  ['todo','inprogress','done'].forEach(col => {
    const colEl = document.querySelector(`.kanban-col[data-col="${col}"]`);
    if (!colEl) return;
    colEl.addEventListener('dragover', e => {
      e.preventDefault();
      document.querySelectorAll('.kanban-col').forEach(c=>c.classList.remove('drag-over'));
      colEl.classList.add('drag-over');
    });
    colEl.addEventListener('dragleave', e => {
      if (!colEl.contains(e.relatedTarget)) colEl.classList.remove('drag-over');
    });
    colEl.addEventListener('drop', e => {
      e.preventDefault(); colEl.classList.remove('drag-over');
      if (!dragSrcId) return;
      const task = tasks.find(t=>t.id===dragSrcId);
      if (!task || task.status===col) return;
      task.status = col; save(); render();
      toast(`Moved to ${statusLbl[col]}`, 'info');
      if (tasks.every(t=>t.status==='done') && tasks.length>0) launchConfetti();
    });
  });

  // Kanban card drag start/end via delegation on board
  const board = document.getElementById('kanban-board');
  board.addEventListener('dragstart', e => {
    const card = e.target.closest('.kanban-card');
    if (!card) return;
    dragSrcId = card.dataset.id;
    setTimeout(()=>card.classList.add('dragging'),0);
    e.dataTransfer.effectAllowed = 'move';
  });
  board.addEventListener('dragend', e => {
    e.target.closest('.kanban-card')?.classList.remove('dragging');
    document.querySelectorAll('.kanban-col').forEach(c=>c.classList.remove('drag-over'));
  });
}

// ── Inline status cycle ──────────────────────────────────────
const statusCycle = { todo:'inprogress', inprogress:'done', done:'todo' };
async function cycleStatus(id) {
  const task = tasks.find(t=>t.id===id); if (!task) return;
  const newStatus = statusCycle[task.status];
  try {
    const updated = await apiFetch(`${API}/${id}`, { method:'PATCH', body:JSON.stringify({ status: newStatus }) });
    tasks = tasks.map(t => t.id===id ? updated : t);
    _lastStatsHash=''; render();
    toast(`Status → ${statusLbl[newStatus]}`, 'info', 2000);
    if (newStatus==='done' && tasks.every(t=>t.status==='done') && tasks.length>0) setTimeout(launchConfetti,300);
  } catch(err) { toast(err.message,'error'); }
}

// ── Toggle done ──────────────────────────────────────────────
async function toggleTask(id) {
  const task = tasks.find(t=>t.id===id); if (!task) return;
  const newStatus = task.status==='done' ? 'todo' : 'done';
  try {
    const updated = await apiFetch(`${API}/${id}`, { method:'PATCH', body:JSON.stringify({ status: newStatus }) });
    tasks = tasks.map(t => t.id===id ? updated : t);
    _lastStatsHash=''; render();
    if (newStatus==='done') {
      toast(`"${task.name}" completed! 🎉`, 'success');
      if (tasks.every(t=>t.status==='done') && tasks.length>0) setTimeout(launchConfetti,400);
    }
  } catch(err) { toast(err.message,'error'); }
}

// ── View ─────────────────────────────────────────────────────
function setView(v) {
  currentView = v;
  const listEl   = document.getElementById('task-list');
  const kanbanEl = document.getElementById('kanban-board');
  const sortBar  = document.getElementById('sort-bar');
  const vList    = document.getElementById('view-list');
  const vKanban  = document.getElementById('view-kanban');
  const mobIcon  = document.getElementById('view-toggle-icon');
  const mobLabel = document.getElementById('view-toggle-label');
  if (mobIcon)  mobIcon.innerHTML  = v==='kanban'
    ? '<svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24"><path stroke-linecap="round" d="M4 6h16M4 12h16M4 18h16"/></svg>'
    : '<svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24"><rect x="3" y="3" width="4" height="18" rx="1"/><rect x="10" y="3" width="4" height="12" rx="1"/><rect x="17" y="3" width="4" height="15" rx="1"/></svg>';
  if (mobLabel) mobLabel.textContent = v==='kanban'?'List':'Board';

  if (v==='list') {
    listEl.classList.remove('hidden'); kanbanEl.classList.add('hidden'); sortBar?.classList.remove('hidden');
    vList?.classList.add('bg-surface-3','text-white'); vList?.classList.remove('text-gray-500');
    vKanban?.classList.remove('bg-surface-3','text-white'); vKanban?.classList.add('text-gray-500');
  } else {
    listEl.classList.add('hidden'); kanbanEl.classList.remove('hidden'); sortBar?.classList.add('hidden');
    vKanban?.classList.add('bg-surface-3','text-white'); vKanban?.classList.remove('text-gray-500');
    vList?.classList.remove('bg-surface-3','text-white'); vList?.classList.add('text-gray-500');
  }
  render();
}

// ── Modal ─────────────────────────────────────────────────────
function openModal(task=null) {
  editingId = task ? task.id : null;
  document.getElementById('modal-title').textContent   = task ? 'Edit Task' : 'New Task';
  document.getElementById('task-name').value           = task ? task.name : '';
  document.getElementById('task-desc').value           = task ? (task.desc||'') : '';
  document.getElementById('task-status').value         = task ? task.status : 'todo';
  document.getElementById('task-priority').value       = task ? task.priority : 'medium';
  document.getElementById('task-due').value            = task ? (task.due||'') : '';
  document.getElementById('task-category').value       = task ? (task.category||'') : '';
  const prog = task ? (task.progress ?? 0) : 0;
  document.getElementById('task-progress').value = prog;
  updateProgSlider(prog);
  document.getElementById('modal-overlay').classList.replace('hidden','flex');
  setTimeout(()=>document.getElementById('task-name').focus(),60);
}
function closeModal() {
  document.getElementById('modal-overlay').classList.replace('flex','hidden');
  editingId=null;
}
let _saving = false;
async function saveTask() {
  if (_saving) return;                          // prevent double-submit
  const name = document.getElementById('task-name').value.trim();
  if (!name) {
    const el = document.getElementById('task-name');
    el.classList.add('border-rose-500','ring-2','ring-rose-500/20'); el.focus();
    setTimeout(()=>el.classList.remove('border-rose-500','ring-2','ring-rose-500/20'),1500);
    toast('Task name is required','error'); return;
  }
  const data = {
    name,
    desc:     document.getElementById('task-desc').value.trim(),
    status:   document.getElementById('task-status').value,
    priority: document.getElementById('task-priority').value,
    due:      document.getElementById('task-due').value || null,
    category: document.getElementById('task-category').value.trim(),
    progress: parseInt(document.getElementById('task-progress').value, 10) || 0,
  };

  const btn = document.getElementById('modal-save');
  _saving = true;
  btn.disabled = true;
  btn.textContent = 'Saving…';

  try {
    if (editingId) {
      // ── Edit: wait for server then update ──
      const updated = await apiFetch(`${API}/${editingId}`, { method:'PUT', body:JSON.stringify(data) });
      tasks = tasks.map(t => t.id===editingId ? updated : t);
      closeModal();
      toast('Task updated','info');
      _lastStatsHash=''; render();

    } else {
      // ── Create: optimistic insert → close modal instantly → sync in background ──
      const tempId = uid();
      const ts = new Date().toISOString();
      const tempTask = { id:tempId, ...data, due: data.due||'', subtasks:[], createdAt:ts, updatedAt:ts };

      // Clear any active date filter so the new task is always visible
      if (currentDateFilter) {
        currentDateFilter = '';
        const pill = document.getElementById('date-filter-pill');
        if (pill) pill.classList.add('hidden');
      }

      tasks.unshift(tempTask);
      closeModal();                             // close immediately — feels instant

      // Reset any active filter so the new task is always visible
      if (currentFilter !== 'all') {
        currentFilter = 'all';
        setActiveNav('all');
        setActiveMobNav('all');
        document.getElementById('page-title').textContent = 'All Tasks';
      }
      _lastStatsHash=''; render();
      toast('Task added!','success');

      // Background sync with server
      apiFetch(API, { method:'POST', body:JSON.stringify({ ...data, id:tempId, createdAt:ts }) })
        .then(created => {
          const idx = tasks.findIndex(t=>t.id===tempId);
          if (idx !== -1) tasks[idx] = created;
          _lastStatsHash=''; render();
        })
        .catch(err => {
          // Rollback the optimistic insert
          tasks = tasks.filter(t=>t.id!==tempId);
          _lastStatsHash=''; render();
          toast('Failed to save: '+err.message,'error');
        });
    }
  } catch(err) {
    toast(err.message,'error');
  } finally {
    _saving = false;
    btn.disabled = false;
    btn.textContent = 'Save Task';
  }
}

// ── Detail modal progress sync (bar + big pct label + slider fill) ──
function setDetailProg(el, p, done) {
  const bg  = progBg(p, done);
  const col = progColor(p, done);
  const fill = el.querySelector('#detail-prog-slider-fill');
  const pct  = el.querySelector('#detail-prog-pct');
  const sldr = el.querySelector('#detail-prog-slider');
  if (fill) { fill.style.width = p+'%'; fill.style.background = p>0||done ? bg : 'transparent'; }
  if (pct)  { pct.textContent = p+'%'; pct.style.color = p>0||done ? col : '#9ca3af'; }
  if (sldr) {
    sldr.value = p;
    sldr.style.setProperty('--thumb-glow', p>0 ? col+'44' : 'rgba(124,111,255,0.25)');
  }
}

// ── Detail Modal ───────────────────────────────────────────────
function openDetailModal(id) {
  const task = tasks.find(t=>t.id===id);
  if (!task) return;
  const prog = task.progress ?? 0;
  const progColor = prog===100 ? 'text-green-400' : prog>=50 ? 'text-brand' : 'text-amber-400';
  const el = document.getElementById('detail-overlay');
  el.querySelector('#detail-name').textContent     = task.name;
  el.querySelector('#detail-desc').textContent     = task.desc || 'No description.';
  el.querySelector('#detail-status').className     = `text-[11px] font-medium px-2.5 py-1 rounded-full ${statusTagCls[task.status]}`;
  el.querySelector('#detail-status').textContent   = statusLbl[task.status];
  el.querySelector('#detail-priority').className   = `text-[11px] font-medium px-2.5 py-1 rounded-full ${prioTagCls[task.priority]}`;
  el.querySelector('#detail-priority').textContent = cap(task.priority);
  el.querySelector('#detail-due').textContent      = task.due ? fmtDate(task.due) : '—';
  el.querySelector('#detail-category').textContent = task.category || '—';
  el.querySelector('#detail-created').textContent  = new Date(task.createdAt).toLocaleString('en-US',{month:'short',day:'numeric',year:'numeric',hour:'2-digit',minute:'2-digit'});
  setDetailProg(el, prog, false);
  el.querySelector('#detail-edit-btn').onclick     = ()=>{ closeDetailModal(); openModal(tasks.find(t=>t.id===id)); };
  el.querySelector('#detail-delete-btn').onclick   = ()=>{ closeDetailModal(); openDeleteModal(id); };

  // Live progress slider
  // oninput  → instant visual feedback only (no API call while dragging)
  // onchange → fires once when user releases the thumb → saves to server
  let _lastSavedProg = null;

  el.querySelector('#detail-prog-slider').oninput = function() {
    const v = parseInt(this.value, 10);
    setDetailProg(el, v, false);
    // Optimistic: update card in list immediately
    const oidx = tasks.findIndex(t=>t.id===id);
    if (oidx !== -1) { tasks[oidx] = { ...tasks[oidx], progress: v }; _lastStatsHash=''; render(); }
  };

  el.querySelector('#detail-prog-slider').onchange = async function() {
    const v = parseInt(this.value, 10);
    if (v === _lastSavedProg) return;          // skip if nothing changed
    _lastSavedProg = v;
    try {
      const updated = await apiFetch(`${API}/${id}`, { method:'PATCH', body: JSON.stringify({ progress: v }) });
      const idx = tasks.findIndex(t=>t.id===id);
      if (idx !== -1) tasks[idx] = { ...updated, progress: updated.progress ?? v };
      _lastStatsHash=''; render();
    } catch(err) { toast('Progress save failed: '+err.message, 'error'); }
  };

  // Notify button — browser push notification (no email/account needed)
  el.querySelector('#detail-notify-btn').onclick = () => sendTaskNotification(id);

  // Set up ALL handlers FIRST — before any rendering that could throw
  const subList  = el.querySelector('#detail-sub-list');
  const addBtn   = el.querySelector('#detail-sub-add');
  const addInput = el.querySelector('#detail-sub-input');

  subList.onclick = async (e) => {
    const btn = e.target.closest('[data-sub-action]'); if(!btn) return;
    const task2 = tasks.find(t=>t.id===id); if(!task2) return;
    const idx2  = parseInt(btn.dataset.subIdx, 10);
    const subs  = [...(task2.subtasks||[])];
    if (btn.dataset.subAction==='toggle') subs[idx2] = {...subs[idx2], done:!subs[idx2].done};
    if (btn.dataset.subAction==='delete') subs.splice(idx2,1);
    await patchSubtasks(id, subs);
  };

  const doAdd = async () => {
    const text = addInput.value.trim(); if(!text) return;
    const task2 = tasks.find(t=>t.id===id); if(!task2) return;
    const subs = [...(task2.subtasks||[]), { id: Date.now().toString(36), text, done:false }];
    addInput.value = '';
    await patchSubtasks(id, subs);
  };
  addBtn.onclick = doAdd;
  addInput.onkeydown = e => { if(e.key==='Enter') doAdd(); };

  // Show modal then render subtasks
  el.classList.replace('hidden','flex');
  renderDetailSubtasks(id);
}
function closeDetailModal() {
  document.getElementById('detail-overlay').classList.replace('flex','hidden');
}

// ── Subtasks ─────────────────────────────────────────────────
const SUB_CIRC = 87.96; // 2π×r, r=14

function renderDetailSubtasks(taskId) {
  const task = tasks.find(t=>t.id===taskId); if(!task) return;
  const subs = task.subtasks || [];
  const total     = subs.length;
  const doneCount = subs.filter(s=>s.done).length;
  const pct = total ? Math.round(doneCount/total*100) : (task.progress||0);
  const el  = document.getElementById('detail-overlay');

  // Ring progress (null-safe)
  const ringColor = progColor(pct, pct===100);
  const ring    = el.querySelector('#detail-sub-ring');
  const ringPct = el.querySelector('#detail-sub-ring-pct');
  const subCount = el.querySelector('#detail-sub-count');
  if (ring) {
    ring.style.strokeDashoffset = (SUB_CIRC * (1 - pct/100)).toFixed(2);
    ring.style.stroke = total ? ringColor : '#252533';
  }
  if (ringPct) ringPct.textContent = total ? pct+'%' : '—';
  if (subCount) subCount.textContent = total ? `${doneCount} / ${total}` : '';

  // Sync main progress bar when driven by subtasks
  if (total) {
    setDetailProg(el, pct, pct===100);
  }

  if (!total) {
    el.querySelector('#detail-sub-list').innerHTML =
      `<div class="flex flex-col items-center gap-1.5 py-4 text-center">
        <span style="font-size:22px;opacity:.3">☐</span>
        <p class="text-xs text-gray-600">No subtasks yet — add one below</p>
      </div>`;
    return;
  }

  // Sort: pending first, done last
  const pending = subs.map((s,i)=>({...s,i})).filter(s=>!s.done);
  const done    = subs.map((s,i)=>({...s,i})).filter(s=>s.done);

  const item = s => `
    <div class="flex items-center gap-2.5 group py-1.5 px-2 rounded-lg transition-colors hover:bg-white/5">
      <button data-sub-idx="${s.i}" data-sub-action="toggle"
        class="w-5 h-5 rounded-full border-2 flex-shrink-0 flex items-center justify-center transition-all
          ${s.done ? 'border-green-500' : 'border-gray-600 hover:border-brand'}"
        style="${s.done ? 'background:#22c55e' : ''}">
        ${s.done ? '<span style="font-size:9px;color:#fff;font-weight:800;line-height:1">✓</span>' : ''}
      </button>
      <span class="text-[13px] flex-1 leading-snug ${s.done ? 'line-through text-gray-600' : 'text-gray-200'}">${esc(s.text)}</span>
      <button data-sub-idx="${s.i}" data-sub-action="delete"
        class="w-5 h-5 flex items-center justify-center rounded text-gray-700 hover:text-rose-400
          opacity-0 group-hover:opacity-100 transition-all flex-shrink-0"><svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" d="M6 18L18 6M6 6l12 12"/></svg></button>
    </div>`;

  let html = pending.map(item).join('');

  if (done.length) {
    html += `
    <div class="mt-2 pt-2" style="border-top:1px solid rgba(255,255,255,.06)">
      <p class="text-[10px] text-gray-600 uppercase tracking-wider mb-1 px-2 flex items-center gap-1.5">
        <span style="color:#4ade80;font-size:10px">✓</span> ${done.length} completed
      </p>
      ${done.map(item).join('')}
    </div>`;
  }

  el.querySelector('#detail-sub-list').innerHTML = html;
}

async function patchSubtasks(taskId, subtasks) {
  // Optimistic: update in-memory immediately, re-render just the detail + the one card
  const idx = tasks.findIndex(t=>t.id===taskId);
  if (idx !== -1) {
    const subDone = subtasks.filter(s=>s.done).length;
    const autoPct = subtasks.length ? Math.round(subDone/subtasks.length*100) : tasks[idx].progress ?? 0;
    tasks[idx] = { ...tasks[idx], subtasks, progress: autoPct };
  }
  renderDetailSubtasks(taskId);
  // Patch just the one list card (no full render)
  const card = document.querySelector(`.task-card[data-id="${taskId}"], .kanban-card[data-id="${taskId}"]`);
  if (card && idx !== -1) patchCard(card, tasks[idx], card.classList.contains('kanban-card'));

  try {
    // Calculate autoPct before the PATCH so we can preserve it from the server response
    const subsDone2 = subtasks.filter(s=>s.done).length;
    const autoPct2  = subtasks.length ? Math.round(subsDone2/subtasks.length*100) : (tasks[idx]?.progress ?? 0);
    const updated = await apiFetch(`${API}/${taskId}`, {
      method:'PATCH', body: JSON.stringify({ subtasks: JSON.stringify(subtasks) })
    });
    // Server returns the raw stored progress (not subtask-calculated). Keep autoPct2.
    if (idx !== -1) tasks[idx] = { ...updated, subtasks, progress: autoPct2 };
    _lastStatsHash=''; render(); // full sync after server confirms
  } catch(err) { toast(err.message,'error'); }
}

// ── Delete ─────────────────────────────────────────────────────
function openDeleteModal(id) {
  const task=tasks.find(t=>t.id===id); if(!task) return;
  deletingId=id;
  document.getElementById('delete-task-name').textContent=task.name;
  document.getElementById('delete-overlay').classList.replace('hidden','flex');
}
function closeDeleteModal() {
  document.getElementById('delete-overlay').classList.replace('flex','hidden');
  deletingId=null;
}
async function deleteTask() {
  const task=tasks.find(t=>t.id===deletingId);
  try {
    await apiFetch(`${API}/${deletingId}`, { method:'DELETE' });
    tasks=tasks.filter(t=>t.id!==deletingId);
    closeDeleteModal();
    _lastStatsHash='';
    render();
    if(task) toast(`"${task.name}" deleted`,'error',2500);
  } catch(err) {
    toast(err.message,'error');
  }
}

// ── Nav + Sort ─────────────────────────────────────────────────
const pageTitles={all:'All Tasks',todo:'To Do',inprogress:'In Progress',done:'Done',high:'High Priority',medium:'Medium Priority',low:'Low Priority'};

function setActiveNav(filter) {
  document.querySelectorAll('.nav-item').forEach(b=>{
    b.classList.remove('bg-brand/15','text-brand','font-semibold'); b.classList.add('text-gray-400');
    const badge=b.querySelector('.nav-badge'); if(badge) badge.classList.remove('bg-brand/20','text-brand');
  });
  const a=document.querySelector(`.nav-item[data-filter="${filter}"]`);
  if(a){ a.classList.add('bg-brand/15','text-brand','font-semibold'); a.classList.remove('text-gray-400');
    const badge=a.querySelector('.nav-badge'); if(badge) badge.classList.add('bg-brand/20','text-brand'); }
}
function setActiveMobNav(filter) {
  document.querySelectorAll('.mob-nav').forEach(b=>{ b.classList.remove('text-brand'); b.classList.add('text-gray-500'); });
  const a=document.querySelector(`.mob-nav[data-filter="${filter}"]`);
  if(a){ a.classList.add('text-brand'); a.classList.remove('text-gray-500'); }
}
function setActiveSort(sort) {
  document.querySelectorAll('.sort-btn').forEach(b=>{ b.classList.remove('bg-surface-2','border-gray-500','text-white'); b.classList.add('text-gray-400'); });
  const a=document.querySelector(`.sort-btn[data-sort="${sort}"]`);
  if(a){ a.classList.add('bg-surface-2','border-gray-500','text-white'); a.classList.remove('text-gray-400'); }
}

// ── Events ─────────────────────────────────────────────────────
function handleTaskAction(e) {
  const btn=e.target.closest('[data-action]'); if(!btn) return;
  const {action,id}=btn.dataset;
  if(action==='toggle')       toggleTask(id);
  else if(action==='cycle-status') cycleStatus(id);
  else if(action==='edit')    openModal(tasks.find(t=>t.id===id));
  else if(action==='delete')  openDeleteModal(id);
  else if(action==='detail')  openDetailModal(id);
}
document.getElementById('task-list').addEventListener('click',handleTaskAction);
document.getElementById('kanban-board').addEventListener('click',handleTaskAction);

document.getElementById('add-task-btn').addEventListener('click',e=>{addRipple(e);openModal();});
document.getElementById('mobile-fab')?.addEventListener('click',e=>{addRipple(e);openModal();});
document.getElementById('modal-save').addEventListener('click',saveTask);
document.getElementById('modal-close').addEventListener('click',closeModal);
document.getElementById('modal-cancel').addEventListener('click',closeModal);
document.getElementById('modal-overlay').addEventListener('click',e=>{if(e.target===document.getElementById('modal-overlay'))closeModal();});
document.getElementById('delete-confirm').addEventListener('click',deleteTask);
document.getElementById('delete-close').addEventListener('click',closeDeleteModal);
document.getElementById('delete-cancel').addEventListener('click',closeDeleteModal);
document.getElementById('delete-overlay').addEventListener('click',e=>{if(e.target===document.getElementById('delete-overlay'))closeDeleteModal();});
document.getElementById('shortcuts-close').addEventListener('click',()=>document.getElementById('shortcuts-overlay').classList.replace('flex','hidden'));
document.getElementById('detail-close').addEventListener('click', closeDetailModal);
document.getElementById('detail-overlay').addEventListener('click', e=>{ if(e.target===document.getElementById('detail-overlay')) closeDetailModal(); });

document.getElementById('view-list').addEventListener('click',()=>setView('list'));
document.getElementById('view-kanban').addEventListener('click',()=>setView('kanban'));
document.getElementById('view-toggle-mob')?.addEventListener('click',()=>setView(currentView==='list'?'kanban':'list'));

document.querySelectorAll('.nav-item').forEach(btn=>btn.addEventListener('click',()=>{
  currentFilter=btn.dataset.filter; currentDateFilter=''; document.getElementById('date-filter-pill')?.classList.add('hidden');
  setActiveNav(currentFilter);
  document.getElementById('page-title').textContent=pageTitles[currentFilter]||'All Tasks';
  if(window.innerWidth<1024) closeSidebar();
  render();
}));
document.querySelectorAll('.mob-nav').forEach(btn=>btn.addEventListener('click',()=>{
  currentFilter=btn.dataset.filter; currentDateFilter=''; document.getElementById('date-filter-pill')?.classList.add('hidden');
  setActiveNav(currentFilter); setActiveMobNav(currentFilter);
  document.getElementById('page-title').textContent=pageTitles[currentFilter]||'All Tasks';
  render();
}));
document.querySelectorAll('.sort-btn').forEach(btn=>btn.addEventListener('click',()=>{currentSort=btn.dataset.sort;setActiveSort(currentSort);render();}));

// ① Debounced search
document.getElementById('search-input').addEventListener('input', debounce(e=>{
  searchQuery=e.target.value;
  document.getElementById('search-clear').classList.toggle('hidden',!searchQuery);
  render();
}, 120));
document.getElementById('search-clear').addEventListener('click',()=>{
  searchQuery=''; document.getElementById('search-input').value='';
  document.getElementById('search-clear').classList.add('hidden'); render();
});

document.getElementById('task-name').addEventListener('keydown',e=>{if(e.key==='Enter')saveTask();});

document.addEventListener('keydown',e=>{
  const inInput=['INPUT','TEXTAREA','SELECT'].includes(document.activeElement.tagName);
  if(e.key==='Escape'){closeModal();closeDeleteModal();closeDetailModal();document.getElementById('shortcuts-overlay').classList.replace('flex','hidden');}
  if((e.metaKey||e.ctrlKey)&&e.key==='k'){e.preventDefault();openModal();}
  if((e.metaKey||e.ctrlKey)&&e.key==='/'){e.preventDefault();document.getElementById('search-input').focus();}
  if(!inInput&&e.key==='b') setView(currentView==='list'?'kanban':'list');
  if(!inInput&&e.key==='?'){const so=document.getElementById('shortcuts-overlay');so.classList.contains('hidden')?so.classList.replace('hidden','flex'):so.classList.replace('flex','hidden');}
});

// ── Sidebar ─────────────────────────────────────────────────
function openSidebar()  { document.getElementById('sidebar').classList.remove('-translate-x-full'); document.getElementById('sidebar-overlay').classList.remove('hidden'); document.body.style.overflow='hidden'; }
function closeSidebar() { document.getElementById('sidebar').classList.add('-translate-x-full'); document.getElementById('sidebar-overlay').classList.add('hidden'); document.body.style.overflow=''; }
document.getElementById('sidebar-toggle').addEventListener('click',openSidebar);
document.getElementById('sidebar-close').addEventListener('click',closeSidebar);
document.getElementById('sidebar-overlay').addEventListener('click',closeSidebar);
window.addEventListener('resize',()=>{ if(window.innerWidth>=1024) closeSidebar(); });

// ── In-App Notification Panel ────────────────────────────────
// Works without browser permission — renders a visible card in the page
function showInAppNotif(title, lines = [], color = '#7c6fff', duration = 6000) {
  let panel = document.getElementById('inapp-notif-panel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'inapp-notif-panel';
    panel.style.cssText = 'position:fixed;top:16px;right:16px;z-index:9998;display:flex;flex-direction:column;gap:8px;max-width:320px;width:calc(100vw - 32px)';
    document.body.appendChild(panel);
  }
  const card = document.createElement('div');
  card.style.cssText = `background:#1e1e2a;border:1px solid ${color}55;border-left:3px solid ${color};border-radius:12px;padding:12px 14px;box-shadow:0 8px 32px rgba(0,0,0,.6);animation:toastIn .25s ease;cursor:pointer`;
  card.innerHTML = `
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px">
      <div style="flex:1;min-width:0">
        <div style="font-size:13px;font-weight:700;color:#e8e8f0;margin-bottom:3px">${esc(title)}</div>
        ${lines.map(l=>`<div style="font-size:12px;color:#9ca3af;line-height:1.4">${esc(l)}</div>`).join('')}
      </div>
      <button style="color:#4b5563;background:none;border:none;cursor:pointer;flex-shrink:0;padding:2px;display:flex;align-items:center" onclick="this.closest('[id]').remove()"><svg style="width:14px;height:14px" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" d="M6 18L18 6M6 6l12 12"/></svg></button>
    </div>`;
  card.onclick = e => { if (e.target.tagName !== 'BUTTON') card.remove(); };
  panel.appendChild(card);
  if (duration > 0) setTimeout(() => { card.style.opacity='0'; card.style.transform='translateX(20px)'; card.style.transition='opacity .3s,transform .3s'; setTimeout(()=>card.remove(), 300); }, duration);
}

function sendTaskNotification(id) {
  const task = tasks.find(t => t.id === id);
  if (!task) return;
  const subs = task.subtasks || [];
  const subDone = subs.filter(s => s.done).length;
  const prog = subs.length ? Math.round(subDone/subs.length*100) : (task.progress ?? 0);
  const lines = [
    `Status: ${statusLbl[task.status]}  ·  ${cap(task.priority)} priority`,
    task.due ? `Due: ${fmtDate(task.due)}` : null,
    prog > 0 ? `Progress: ${prog}%` : null,
    task.category ? `Category: ${task.category}` : null,
  ].filter(Boolean);
  const col = task.priority==='high' ? '#f87171' : task.priority==='low' ? '#4ade80' : '#7c6fff';
  showInAppNotif(`⏰  ${task.name}`, lines, col, 8000);
  // Also attempt browser notification if allowed
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification(`⏰ ${task.name}`, { body: lines.join(' · '), tag: `task-${id}` });
  } else if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
  }
  // Send email if user has configured one
  const notifEmail = localStorage.getItem('taskpro_notify_email');
  if (notifEmail && serverAvailable) {
    apiFetch(`/api/notify/task/${id}`, { method:'POST', body: JSON.stringify({ to: notifEmail }) })
      .then(r => { if (r.sent) toast(`📧 Email sent to ${notifEmail}`, 'success'); })
      .catch(err => toast('Email failed: ' + err.message, 'error'));
  } else if (notifEmail && !serverAvailable) {
    toast('Email unavailable in offline mode', 'info');
  }
}

// ── Settings ─────────────────────────────────────────────────
function openSettings() {
  const modal = document.getElementById('settings-modal');
  if (!modal) return;
  document.getElementById('settings-email').value = localStorage.getItem('taskpro_notify_email') || '';
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeSettings() {
  const modal = document.getElementById('settings-modal');
  if (modal) { modal.classList.add('hidden'); modal.classList.remove('flex'); }
}

function saveSettings() {
  const email = document.getElementById('settings-email').value.trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    toast('Invalid email address', 'error'); return;
  }
  localStorage.setItem('taskpro_notify_email', email);
  toast(email ? `Notifications will be sent to ${email}` : 'Email cleared', 'success');
  closeSettings();
}

// Check overdue / due-today on load — show in-app summary
function checkDueNotifications() {
  const today = new Date().toISOString().slice(0, 10);
  const overdue  = tasks.filter(t => t.status !== 'done' && t.due && t.due < today);
  const dueToday = tasks.filter(t => t.status !== 'done' && t.due === today);
  if (overdue.length)  showInAppNotif(`⚠ ${overdue.length} overdue task${overdue.length>1?'s':''}`,  overdue.map(t=>t.name), '#f87171', 10000);
  if (dueToday.length) showInAppNotif(`📅 ${dueToday.length} due today`, dueToday.map(t=>t.name), '#fbbf24', 10000);
}

// ── Seed helper (called once if DB is empty) ─────────────────
async function seedIfEmpty() {
  const d = n => new Date(Date.now()+n*86400000).toISOString().slice(0,10);
  const seeds = [
    {name:'Design new landing page',   desc:'Redesign hero section with modern layout and updated brand colors.',status:'inprogress',priority:'high',  due:d(2), category:'Design'},
    {name:'Fix auth token expiry bug', desc:'Users get logged out unexpectedly after 30 minutes.',             status:'todo',      priority:'high',  due:d(1), category:'Dev'},
    {name:'Write Q2 blog post',        desc:'Cover product updates and engineering behind the new feature.',   status:'todo',      priority:'medium',due:d(7), category:'Content'},
    {name:'Set up CI/CD pipeline',     desc:'Configure GitHub Actions for automated testing and deployment.',  status:'done',      priority:'medium',due:'',   category:'Dev'},
    {name:'Redesign onboarding flow',  desc:'Improve the 3-step onboarding to reduce drop-off rate.',         status:'inprogress',priority:'high',  due:d(5), category:'Design'},
    {name:'Update npm dependencies',   desc:'',                                                               status:'done',      priority:'low',   due:'',   category:''},
    {name:'Write unit tests for auth', desc:'Cover edge cases for login, logout, and token refresh.',         status:'todo',      priority:'medium',due:d(10),category:'Dev'},
  ];
  for (let i = 0; i < seeds.length; i++) {
    seeds[i].createdAt = new Date(Date.now() - i*1000).toISOString();
    await apiFetch(API, { method:'POST', body: JSON.stringify(seeds[i]) });
  }
}

// ── Init ─────────────────────────────────────────────────────
async function init() {
  // Show loading state
  document.getElementById('task-count').textContent = 'Loading…';

  // ── Auth check ───────────────────────────────────────────
  // Verify stored token; populate user pill if valid
  const storedUser  = getStoredUser();
  const storedToken = getToken();
  if (storedToken) {
    try {
      const me = await fetch('/api/auth/me', {
        headers: { 'Authorization': `Bearer ${storedToken}` }
      });
      if (me.ok) {
        const user = await me.json();
        localStorage.setItem('taskpro_user', JSON.stringify(user));
        setUserPill(user);
      } else {
        // Invalid token — clear and show login
        localStorage.removeItem('taskpro_token');
        localStorage.removeItem('taskpro_user');
        window.showAuthOverlay?.();
        return;
      }
    } catch (_) {
      // Server unreachable — fall through to offline mode with stored user
      setUserPill(storedUser);
    }
  }
  // No token: apiFetch will get 401 → showAuthOverlay automatically

  try {
    tasks = await apiFetch(API);
  } catch (err) {
    if (err.isAuthError) return; // login screen is showing — do not proceed
    // Server not reachable — enable localStorage mode
    console.warn('API unreachable:', err.message);
    serverAvailable = false;
    tasks = JSON.parse(localStorage.getItem('taskpro_tasks') || '[]');
    const banner = document.createElement('div');
    banner.id = 'server-banner';
    banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;background:#1e3a2f;color:#6ee7b7;text-align:center;padding:10px 16px;font-size:13px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:12px;border-bottom:1px solid #065f46;';
    banner.innerHTML = `<span>📦 Offline mode — data saved in your browser</span><button onclick="this.parentElement.remove()" style="color:#6ee7b7;background:none;border:none;cursor:pointer;display:flex;align-items:center"><svg style="width:14px;height:14px" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" d="M6 18L18 6M6 6l12 12"/></svg></button>`;
    document.body.prepend(banner);
  }

  // Seed demo data if DB is empty
  if (tasks.length === 0) {
    try {
      await seedIfEmpty();
      tasks = await apiFetch(API);
    } catch (_) {}
  }

  initCharts();
  initDragDrop();
  setActiveNav('all');
  setActiveMobNav('all');
  setActiveSort('created');
  setView('list');
  render();
  // Auto-notify overdue / due-today after a short delay
  setTimeout(checkDueNotifications, 2000);
}

init();
