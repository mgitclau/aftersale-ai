'use strict';
/* 售後 AI 控制中心 — renderer. Layout, look and wording follow the product owner's Demo v5;
   simulation replaced by real behaviour through window.as (preload). No inline handlers:
   every clickable element carries data-act / data-arg and is handled by one delegated listener. */

const el = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const { normId, fmtId, fmtIdInput, isValidId, isValidPassword, MSG } = window.AsIds;
const clock = (t) => new Date(t || Date.now()).toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit' });
const pad = n => String(n).padStart(2, '0');
const ymd = t => { const d = new Date(t || Date.now()); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
function when(t) {
  if (!t) return '—';
  const d = new Date(t), now = new Date();
  if (ymd(d) === ymd(now)) return '今天 ' + clock(t);
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (ymd(d) === ymd(y)) return '昨天 ' + clock(t);
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${clock(t)}`;
}
function recDate(s) { // stored as YYYY-MM-DD → 今天 / 昨天 / MM/DD
  if (!s) return '';
  const today = ymd(); const y = new Date(); y.setDate(y.getDate() - 1);
  if (s === today) return '今天';
  if (s === ymd(y)) return '昨天';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? `${m[2]}/${m[3]}` : s;
}
const local = {
  get(k, d) { try { const v = localStorage.getItem('as.ctrl.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('as.ctrl.' + k, JSON.stringify(v)); } catch (e) {} }
};

/* ---------- state ---------- */
const S = {
  settings: null, targetVersion: null, manifest: null, version: '', devDirect: false, rustdeskOk: false,
  customers: new Map(), conns: new Map(), templates: [], usage: {}, cats: [], maxTpl: 20, danger: { entries: [], unknown: null },
  openTabs: local.get('openTabs', []), activeId: local.get('activeId', null), page: 'work',
  tplOpen: false, tplQuery: '', big: false, modal: null, connecting: null,
  clientQuery: '', tplFilter: '全部', riskQuery: '', riskCat: '全部', riskAll: false, riskOpen: new Set(), ops: null
};

function cust(rid) { return S.customers.get(rid) || { rid, name: '', device: '', tags: [], memo: '', records: [], remembered: false }; }
function conn(rid) { return S.conns.get(rid) || null; }
function isOn(rid) { const c = conn(rid); return !!(c && c.state === 'connected'); }
function nameOf(rid) { const c = cust(rid); const k = conn(rid); return c.name || (k && k.name) || fmtId(rid); }
function deviceOf(rid) { const c = cust(rid); const k = conn(rid); return c.device || (k && k.info && k.info.machineName) || '未命名電腦'; }
function staff() { return (S.settings && S.settings.staffName) || '客服'; }
function saveTabs() { local.set('openTabs', S.openTabs); local.set('activeId', S.activeId); }

function cmpVer(a, b) { const x = String(a || '0').split('.').map(Number), y = String(b || '0').split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; }

/* ---------- delegated events ---------- */
const ACT = {};
document.addEventListener('click', e => {
  const t = e.target.closest('[data-act]');
  if (t && !t.disabled) {
    if (t.dataset.stop) e.stopPropagation();
    const fn = ACT[t.dataset.act];
    if (fn) fn(t.dataset.arg, t, e);
    return;
  }
  // click outside the template popover closes it
  if (S.tplOpen && !e.target.closest('.tplpop') && !e.target.closest('.tpl-more')) { S.tplOpen = false; repaintTplBar(); }
});
document.addEventListener('dblclick', e => {
  const t = e.target.closest('[data-dbl]');
  if (t && ACT[t.dataset.dbl]) ACT[t.dataset.dbl](t.dataset.arg, t, e);
});
document.addEventListener('input', e => {
  const t = e.target.closest('[data-input]');
  if (t && ACT[t.dataset.input]) ACT[t.dataset.input](t.value, t, e);
});
document.addEventListener('change', e => {
  const t = e.target.closest('[data-change]');
  if (t && ACT[t.dataset.change]) ACT[t.dataset.change](t.type === 'checkbox' ? t.checked : t.value, t, e);
});
document.addEventListener('keydown', e => {
  const t = e.target.closest && e.target.closest('[data-enter]');
  if (t && e.key === 'Enter' && !e.isComposing && !e.shiftKey) { e.preventDefault(); const fn = ACT[t.dataset.enter]; if (fn) fn(t.value, t, e); return; }
  if (e.key === 'Escape') {
    if (S.modal && S.modal.closable !== false) closeModal();
    else if (S.tplOpen) { S.tplOpen = false; repaintTplBar(); }
  }
  const tab = e.target.closest && e.target.closest('.ctab');
  if (tab && e.key === 'Enter') switchTab(tab.dataset.arg);
});
el('collapseBtn').addEventListener('click', () => { el('app').classList.toggle('collapsed'); queueLayout(); });

/* ---------- native layout (agent view + RustDesk window) ---------- */
let layoutQueued = false;
function rectOf(node, inset) {
  if (!node) return null;
  const r = node.getBoundingClientRect();
  const i = inset || 0;
  if (r.width < 2 * i + 20 || r.height < 2 * i + 20) return null;
  return { x: Math.round(r.left + i), y: Math.round(r.top + i), width: Math.round(r.width - 2 * i), height: Math.round(r.height - 2 * i) };
}
function sendLayout() {
  layoutQueued = false;
  const frame = el('frame');
  const wrap = el('screenWrap');
  const bigWrap = el('bigWrap');
  window.as.layout({
    page: S.page, activeRid: S.activeId, big: S.big,
    overlay: !!S.modal, popover: S.tplOpen,
    agentRect: frame && frame.classList.contains('native') ? rectOf(frame, 1) : null,
    remoteRect: wrap && wrap.classList.contains('native') ? rectOf(wrap, 0) : null,
    bigRect: bigWrap ? rectOf(bigWrap, 0) : null
  });
}
function queueLayout() { if (!layoutQueued) { layoutQueued = true; requestAnimationFrame(sendLayout); } }
window.addEventListener('resize', queueLayout);
const ro = new ResizeObserver(queueLayout);
function observeNative() { ['frame', 'screenWrap', 'bigWrap'].forEach(id => { const n = el(id); if (n) ro.observe(n); }); queueLayout(); }

/* ---------- nav + tabs ---------- */
const NAV = [['work', 'AI 工作臺', '✦'], ['clients', '客戶與裝置', '▣'], ['templates', '提示詞模板', '▤'], ['ops', '運營管理', '▥'], ['settings', '系統設定', '⚙']];
function renderNav() {
  el('nav').innerHTML = NAV.map(([k, t, i]) => `<button class="${S.page === k ? 'active' : ''}" data-act="go" data-arg="${k}" title="${t}"><span class="ico">${i}</span><span class="txt">${t}</span>${k === 'templates' ? `<small>${S.templates.length}</small>` : ''}</button>`).join('');
  const live = Array.from(S.conns.values()).filter(c => c.state === 'connected').length;
  el('sideBottom').innerHTML = `<span class="dot ${live ? '' : 'off'}"></span> <span class="txt">${live ? `${live} 台電腦連線中` : '系統服務執行中'}<br>客服：${esc(staff())}<br><span style="color:#6f839b">RustDesk ${esc((S.manifest && S.manifest.rustdesk) || '')}${S.devDirect ? ' · 開發模式（無 RustDesk）' : ''}</span></span>`;
}
ACT.go = p => go(p);
function go(p) { S.page = p; S.tplOpen = false; if (p === 'ops') loadOps(); renderNav(); renderPage(); }

function tabState(rid) {
  const k = conn(rid);
  if (!k || k.state === 'closed' || k.state === 'failed') return 'off';
  if (k.state === 'connecting') return 'connecting';
  if (k.state === 'lost') return 'lost';
  if (k.oc && k.oc.pending > 0) return 'wait';
  if (k.oc && k.oc.running) return 'run';
  return 'on';
}
function tabSub(rid) {
  const c = cust(rid), k = conn(rid), st = tabState(rid);
  const issue = esc(c.issue || deviceOf(rid));
  if (st === 'connecting') return `<span class="runc">連線中…</span> · ID ${fmtId(rid)}`;
  if (st === 'off') return `ID ${fmtId(rid)} · 未連線`;
  if (st === 'lost') return `<span class="warn">● 未連線</span> · 連線中斷`;
  if (st === 'wait') return `<span class="warn">● 待你確認</span> · ${issue}`;
  if (st === 'run') return `<span class="runc">Agent 執行中</span> · ${issue}`;
  const mins = k && k.since ? Math.max(1, Math.round((Date.now() - k.since) / 60000)) : 1;
  return `ID ${fmtId(rid)} · 已連線 ${mins} 分`;
}
function renderTabs() {
  el('topbar').innerHTML = S.openTabs.map(rid => {
    const st = tabState(rid);
    const dot = { off: 'off', lost: 'off', connecting: 'wait', wait: 'wait', run: 'run', on: '' }[st];
    return `<div class="ctab ${rid === S.activeId && S.page === 'work' ? 'active' : ''}" role="button" tabindex="0" data-act="tab" data-arg="${esc(rid)}"><span class="dot ${dot}"></span> <b>${esc(nameOf(rid))}</b> <span class="dev">· ${esc(deviceOf(rid))}</span><small>${tabSub(rid)}</small><button class="x" title="關閉分頁" data-act="closeTab" data-arg="${esc(rid)}" data-stop="1">×</button></div>`;
  }).join('') + `<button class="addtab" data-act="openConnect">＋ 客戶</button>`;
}
ACT.tab = rid => switchTab(rid);
function switchTab(rid) { S.activeId = rid; S.tplOpen = false; saveTabs(); if (S.page !== 'work') { S.page = 'work'; renderNav(); } renderPage(); }
function openTab(rid) { if (!S.openTabs.includes(rid)) S.openTabs.push(rid); S.activeId = rid; S.page = 'work'; saveTabs(); renderNav(); renderPage(); }
ACT.closeTab = rid => {
  const doClose = async () => {
    closeModal();
    if (conn(rid) && ['connected', 'connecting', 'lost'].includes(conn(rid).state)) await window.as.invoke('conn:disconnect', rid);
    S.conns.delete(rid);
    S.openTabs = S.openTabs.filter(x => x !== rid);
    if (S.activeId === rid) S.activeId = S.openTabs[0] || null;
    saveTabs(); renderNav(); renderPage();
  };
  if (isOn(rid) || (conn(rid) && conn(rid).state === 'connecting')) {
    openModal('關閉分頁並斷開？', `<p style="margin:0">關閉 <b>${esc(nameOf(rid))}</b> 的分頁會斷開連線，客戶電腦上的 Agent 也會停止，模型 API 設定會被刪除。<br><span class="hint">對話記錄保留在客戶電腦上，下次連線還能看到；客戶資料和問題記錄保留在這裡。</span></p>`,
      `<button class="btn" data-act="closeModal">取消</button><button class="btn danger" data-act="modalOk">斷開並關閉</button>`, { ok: doClose });
  } else doClose();
};

/* ---------- pages ---------- */
function renderPage() {
  renderTabs();
  const host = el('page');
  if (S.page !== 'work' && S.big) setBig(false);
  if (S.page === 'work') host.innerHTML = workHTML();
  else if (S.page === 'clients') host.innerHTML = clientsHTML();
  else if (S.page === 'templates') host.innerHTML = templatesHTML();
  else if (S.page === 'ops') host.innerHTML = opsHTML();
  else { host.innerHTML = settingsHTML(); paintRisk(); }
  observeNative();
}

/* ---------- workbench ---------- */
function workHTML() {
  const rid = S.activeId;
  if (!rid || !S.openTabs.includes(rid)) return `<div class="empty"><div><b>還沒有開啟的客戶</b>輸入客戶畫面上的連線 ID 和密碼即可連線。<br><button class="btn primary" style="margin-top:14px" data-act="openConnect">＋ 連線到客戶</button></div></div>`;
  return `<div class="work">
  <section class="card agent-card">
   <div class="card-head"><strong>Agent 對話</strong><span class="via">${esc(nameOf(rid))}的電腦</span><div class="right" id="agentState">${agentStateHTML(rid)}</div></div>
   <div class="frame" id="frame">${frameHTML(rid)}</div>
   ${tplBarHTML()}
  </section>
  <div class="work-right">
   <section class="card remote-card" id="remoteCard">${remoteHTML(rid)}</section>
   <div class="info-row">
    <div class="card info" id="statusCard">${statusHTML(rid)}</div>
    <div class="card info" id="notesCard">${notesHTML(rid)}</div>
    <div class="card info" id="recCard">${recordsInner(rid)}</div>
   </div>
  </div>
 </div>`;
}

const AGENT_TXT = { waiting_config: '等待設定', downloading: '下載中', installing: '安裝中', starting: '啟動中', running: '就緒', stopping: '停止中', stopped: '已停止', error: '錯誤' };
function agentOf(rid) { const k = conn(rid); return (k && k.status && k.status.agent) || null; }
function agentStateHTML(rid) {
  const k = conn(rid);
  if (!k || k.state !== 'connected') return k && k.state === 'connecting' ? `<span class="pill wait">連線中…</span>` : `<span class="pill off">未連線</span>`;
  if (k.noApi) return `<span class="pill wait">未啟動 · 缺模型 API</span>`;
  const a = agentOf(rid);
  if (!a) return `<span class="pill off">讀取狀態…</span>`;
  if (a.state !== 'running') {
    const cls = a.state === 'error' ? 'err' : ['downloading', 'installing', 'starting', 'stopping'].includes(a.state) ? 'run' : 'wait';
    return `<span class="pill ${cls}">${esc(AGENT_TXT[a.state] || a.state)}</span>`;
  }
  const p = k.oc.pending > 0 ? '<span class="pill wait">● 待你確認</span>' : k.oc.running ? '<span class="pill run">● 執行中</span>' : '<span class="pill ok">● 就緒</span>';
  const ready = k.view && k.view.state === 'ready';
  return `${p}<button class="btn small ghost icon" title="重新載入 Agent 介面" data-act="viewReload" data-arg="${esc(rid)}">↻</button><button class="btn small ghost icon" title="在獨立視窗開啟" data-act="viewPopout" data-arg="${esc(rid)}" ${ready ? '' : 'disabled'}>⧉</button>`;
}
ACT.viewReload = async rid => { await window.as.invoke('conn:view', { rid, kind: 'reload' }); toast('已重新載入 Agent 介面'); };
ACT.viewPopout = rid => window.as.invoke('conn:view', { rid, kind: 'popout' });

function frameHTML(rid) {
  const k = conn(rid);
  const c = cust(rid);
  if (!k || !['connected', 'connecting'].includes(k.state)) {
    return `<div class="frame-msg"><div><b>${esc(nameOf(rid))} 目前未連線</b>Agent 跑在客戶電腦上，連線後才能看到它的介面和對話記錄。<br>最後連線：${esc(when(c.lastSeen))}${k && k.error ? `<br><span class="err">${esc(k.error)}</span>` : ''}<br><button class="btn primary" data-act="reconnect" data-arg="${esc(rid)}">重新連線</button></div></div>`;
  }
  if (k.state === 'connecting') return `<div class="frame-msg"><div><b>正在連線…</b>${esc((k.steps || [])[k.step] || '')}</div></div>`;
  const pre = agentOf(rid);
  const prefetch = pre && (pre.state === 'downloading' || pre.state === 'installing') ? `<br><span class="hint">客戶電腦正在準備 AI 組件：${esc(pre.detail || AGENT_TXT[pre.state])}</span>${pre.progress != null ? `<div class="bar prog"><i style="width:${Math.round(pre.progress * 100)}%"></i></div>` : ''}` : '';
  if (k.noApi) return `<div class="frame-msg"><div><b>請先到「系統設定」填寫模型 API</b>Agent 沒有啟動。儲存模型 API 後會自動送到這台電腦並啟動 Agent；遠端畫面和檔案傳輸照常可用。${prefetch}<br><button class="btn primary" data-act="go" data-arg="settings">前往設定</button></div></div>`;
  if (k.configError) return `<div class="frame-msg"><div><b>設定沒有送到客戶電腦</b><span class="err">${esc(k.configError)}</span><br><button class="btn primary" data-act="agentDo" data-arg="${esc(rid)}|config">重試</button></div></div>`;
  const a = agentOf(rid);
  if (!a) return `<div class="frame-msg"><div><b>正在讀取客戶電腦狀態…</b></div></div>`;
  if (a.state === 'running') {
    if (k.view && k.view.state === 'ready') return `<div class="frame-msg" style="opacity:.6"><div>Agent 介面${S.modal || S.tplOpen ? '暫時隱藏（對話框開啟中）' : ''}</div></div>`;
    if (k.view && k.view.state === 'failed') return `<div class="frame-msg"><div><b>Agent 介面載入失敗</b><span class="err">${esc(k.view.error || '')}</span><br><button class="btn primary" data-act="viewReload" data-arg="${esc(rid)}">重新載入</button></div></div>`;
    return `<div class="frame-msg"><div><b>正在開啟 Agent 介面…</b>經 RustDesk 隧道載入客戶電腦上的 OpenCode。</div></div>`;
  }
  const detail = a.detail || AGENT_TXT[a.state] || a.state;
  const prog = a.progress != null ? `<div class="bar prog"><i style="width:${Math.round(a.progress * 100)}%"></i></div>` : '';
  if (a.state === 'error') return `<div class="frame-msg"><div><b>Agent 無法啟動</b><span class="err">${esc(a.error || a.detail || '')}</span><br>遠端畫面和檔案傳輸照常可用。<br><button class="btn primary" data-act="agentDo" data-arg="${esc(rid)}|start">重試</button></div></div>`;
  if (a.state === 'stopped') return `<div class="frame-msg"><div><b>Agent 已停止</b>${esc(a.detail || '')}<br><button class="btn primary" data-act="agentDo" data-arg="${esc(rid)}|start">啟動 Agent</button></div></div>`;
  if (a.state === 'waiting_config') return `<div class="frame-msg"><div><b>等待設定</b>${k.configPushed ? '設定已送出，等待客戶電腦啟動 Agent…' : '正在把模型 API 與設定送到客戶電腦…'}</div></div>`;
  return `<div class="frame-msg"><div><b>${esc(AGENT_TXT[a.state] || '準備中')}…</b>${esc(detail)}${prog}</div></div>`;
}
ACT.agentDo = async arg => {
  const [rid, kind] = arg.split('|');
  const r = await window.as.invoke('conn:agent', { rid, kind });
  if (!r.ok && r.message) toast(r.message);
};

/* template bar */
function tplBarHTML() {
  const fav = S.templates.filter(t => t.star);
  return `<div class="tplbar" id="tplbar"><span class="tpl-label">提示詞模板</span>${fav.map(t => `<button class="chip" id="chip-${t.id}" title="${esc(t.text)}" data-act="copyTpl" data-arg="${t.id}">${esc(t.title)}</button>`).join('')}<button class="tpl-more" data-act="toggleTplPop" data-stop="1">全部 ${S.templates.length} ▾</button><span class="tpl-hint">點一下複製，到上方對話框貼上</span>${S.tplOpen ? tplPopHTML() : ''}</div>`;
}
function tplPopHTML() {
  const q = S.tplQuery.trim();
  const list = S.templates.filter(t => !q || t.title.includes(q) || t.text.includes(q));
  const groups = S.cats.map(cat => [cat, list.filter(t => t.cat === cat)]).filter(g => g[1].length);
  return `<div class="tplpop"><div class="pop-head"><input id="tplSearch" placeholder="搜尋模板…" value="${esc(S.tplQuery)}" data-input="tplSearch"><button class="btn small ghost" data-act="go" data-arg="templates">管理模板</button></div><div class="pop-list" id="popList">${groups.length ? groups.map(([cat, items]) => `<div class="pop-cat">${cat}</div>` + items.map(t => `<button class="pop-item" data-act="copyTplPop" data-arg="${t.id}"><b>${esc(t.title)}</b><span>${esc(t.text)}</span><em>複製</em></button>`).join('')).join('') : '<div class="hint" style="padding:12px">沒有符合的模板</div>'}</div></div>`;
}
function repaintTplBar() { const bar = el('tplbar'); if (bar) bar.outerHTML = tplBarHTML(); repaintFrame(); queueLayout(); }
ACT.toggleTplPop = () => { S.tplOpen = !S.tplOpen; repaintTplBar(); if (S.tplOpen) { const s = el('tplSearch'); if (s) s.focus(); } };
ACT.tplSearch = v => { S.tplQuery = v; const s = el('tplSearch'); const pos = s.selectionStart; repaintTplBar(); const n = el('tplSearch'); n.focus(); n.setSelectionRange(pos, pos); };
ACT.copyTpl = id => copyTpl(id, false);
ACT.copyTplPop = id => copyTpl(id, true);
async function copyTpl(id, fromPop) {
  const t = S.templates.find(x => x.id === id); if (!t) return;
  const r = await window.as.invoke('templates:use', id);
  if (r && r.usage) S.usage = r.usage;
  const used = el('used-' + id); // templates page: refresh the card's 已使用 N 次 at once (BUG-7)
  if (used) used.textContent = `已使用 ${S.usage[id] || 0} 次`;
  if (fromPop) { S.tplOpen = false; repaintTplBar(); }
  const chip = el('chip-' + id);
  if (chip) { chip.classList.add('copied'); chip.textContent = '✓ 已複製'; setTimeout(() => { const c2 = el('chip-' + id); if (c2) { c2.classList.remove('copied'); c2.textContent = t.title; } }, 1400); }
  toast(r && r.ok ? `已複製「${t.title}」，到上方對話框按 Ctrl+V 貼上` : '複製失敗');
}

/* remote screen */
function remoteHTML(rid) {
  const k = conn(rid);
  const on = !!(k && k.state === 'connected');
  const ft = S.settings && S.settings.rustdesk.fileTransfer !== false;
  const head = `<div class="card-head"><strong>遠端螢幕</strong><span class="sub">${esc(nameOf(rid))} · ${esc(deviceOf(rid))} · ID ${fmtId(rid)}</span><div class="right">${on
    ? `<span class="live"><i></i>即時</span><button class="btn small primary" data-act="enlarge">⤢ 放大畫面</button>${ft ? `<button class="btn small" data-act="openFiles" data-arg="${esc(rid)}">⇅ 檔案傳輸</button>` : ''}<button class="btn small danger" data-act="askDisconnect" data-arg="${esc(rid)}">斷開</button>`
    : k && k.state === 'connecting' ? `<button class="btn small" data-act="cancelConnect" data-arg="${esc(rid)}">取消連線</button>` : `<button class="btn small primary" data-act="reconnect" data-arg="${esc(rid)}">連線</button>`}</div></div>`;
  let body, foot;
  const c = cust(rid);
  if (!on) {
    body = `<div class="screen-wrap"><div class="screen-off"><b>${k && k.state === 'connecting' ? '正在連線…' : esc(nameOf(rid)) + ' 目前未連線'}</b><span>最後連線：${esc(when(c.lastSeen))}</span>${k && k.state === 'connecting' ? '' : `<button class="btn primary" data-act="reconnect" data-arg="${esc(rid)}">重新連線</button>`}</div></div>`;
    foot = `<span>—</span><span class="dock">RustDesk 視窗貼合在此</span>`;
  } else {
    const r = k.remote || {};
    if (r.state === 'embedded') {
      body = `<div class="screen-wrap native" id="screenWrap" title="雙擊放大畫面" data-dbl="enlarge"></div>`;
      foot = `<span>RustDesk ${esc(S.manifest.rustdesk || '')} · 等比縮放</span><span>預覽中，點「放大畫面」或雙擊畫面直接操作</span><span class="dock">RustDesk 視窗貼合在此</span>`;
    } else {
      let inner;
      if (r.state === 'opening') inner = `<b>正在開啟遠端畫面…</b><span>RustDesk 正在連線到客戶電腦</span>`;
      else if (r.state === 'separate') inner = `<b>遠端畫面在獨立視窗中</b><span>可在「系統設定」改為貼合在工作臺。</span><button class="btn primary" data-act="remoteShow" data-arg="${esc(rid)}">顯示遠端視窗</button>`;
      else if (r.state === 'dev') inner = `<b>開發模式</b><span>這台電腦沒有 RustDesk，只連到模擬的客戶程式。</span>`;
      else if (r.state === 'failed') inner = `<b>遠端畫面沒有開啟</b><span class="err">${esc(r.error || '')}</span><button class="btn primary" data-act="remoteReopen" data-arg="${esc(rid)}">重新開啟畫面</button>`;
      else inner = `<b>遠端畫面已關閉</b><button class="btn primary" data-act="remoteReopen" data-arg="${esc(rid)}">重新開啟畫面</button>`;
      body = `<div class="screen-wrap"><div class="screen-off">${inner}</div></div>`;
      foot = `<span>RustDesk ${esc(S.manifest.rustdesk || '')}</span><span class="dock">${r.state === 'separate' ? '獨立視窗模式' : 'RustDesk 視窗貼合在此'}</span>`;
    }
  }
  return `${head}${body}<div class="screen-foot">${foot}</div>`;
}
ACT.remoteShow = rid => window.as.invoke('conn:remote', { rid, kind: 'show' });
ACT.remoteReopen = rid => window.as.invoke('conn:remote', { rid, kind: 'reopen' });
ACT.openFiles = async rid => {
  const r = await window.as.invoke('conn:fileTransfer', rid);
  toast(r.ok ? '已開啟 RustDesk 檔案傳輸視窗' : (r.message || '無法開啟檔案傳輸'));
};

/* enlarge / shrink (PRD 3.4) */
ACT.enlarge = () => {
  const rid = S.activeId; const k = conn(rid);
  if (!k || k.state !== 'connected') return;
  if (k.remote.state === 'separate') { window.as.invoke('conn:remote', { rid, kind: 'show' }); return; }
  if (k.remote.state !== 'embedded' && k.remote.state !== 'dev') { toast('遠端畫面還沒開啟'); return; }
  if (k.oc && k.oc.running) {
    openModal('Agent 正在執行', `<p class="lead"><b>Agent 察覺不到你的操作，請先停止。</b></p><p class="hint" style="margin:0">你直接操作滑鼠鍵盤時，Agent 不知道畫面被改了，兩邊同時動容易出錯。停止後，之後要 AI 繼續，在對話區再下指令即可。</p>`,
      `<button class="btn" data-act="closeModal">取消</button><button class="btn" data-act="enlargeAnyway">仍要放大</button><button class="btn danger" data-act="stopAndEnlarge">停止 Agent 並放大</button>`);
    return;
  }
  setBig(true);
};
ACT.enlargeAnyway = () => { closeModal(); setBig(true); };
ACT.stopAndEnlarge = async () => { closeModal(); await stopAgent(S.activeId); setBig(true); };
ACT.shrink = () => setBig(false);
ACT.stopAgentBig = () => stopAgent(S.activeId);
async function stopAgent(rid) {
  const r = await window.as.invoke('conn:view', { rid, kind: 'interrupt' });
  toast(r && r.ok ? 'Agent 已停止，可以接手操作' : '停止失敗，請在 Agent 對話區按「停止」');
}
function setBig(on) {
  const rid = S.activeId;
  S.big = !!on;
  if (on) {
    el('bigHost').innerHTML = `<div class="big-bg"><div class="big-bar"><b>RustDesk — ${esc(nameOf(rid))} · ${fmtId(rid)}</b><span class="live"><i></i>直接操作中</span><div class="tools">${S.settings.rustdesk.fileTransfer !== false ? `<button class="btn small" data-act="openFiles" data-arg="${esc(rid)}">⇅ 檔案傳輸</button>` : ''}<button class="btn small primary" data-act="shrink">⤡ 縮小畫面</button></div></div><div id="bigWarnHost">${bigWarnHTML(rid)}</div><div class="big-wrap native" id="bigWrap">${conn(rid) && conn(rid).remote.state === 'dev' ? '<div class="screen-off"><b>開發模式</b><span>這裡會顯示放大的 RustDesk 遠端畫面</span></div>' : ''}</div><div class="big-foot">鍵盤滑鼠直接傳到客戶電腦。之後要 AI 繼續，點「縮小畫面」回到工作臺，在對話區再下指令。</div></div>`;
    window.as.invoke('win:big', true);
    setTimeout(() => window.as.invoke('conn:remote', { rid, kind: 'focus' }), 400);
  } else {
    el('bigHost').innerHTML = '';
    window.as.invoke('win:big', false);
  }
  observeNative();
}
function bigWarnHTML(rid) { const k = conn(rid); return k && k.oc && k.oc.running ? `<div class="take-warn big-warn" id="bigWarn">Agent 正在執行。你直接操作時它察覺不到，請先停止，避免兩邊同時動滑鼠。<button class="btn small danger" data-act="stopAgentBig">停止 Agent</button></div>` : ''; }
function syncBigWarn() { const h = el('bigWarnHost'); if (h) { const want = bigWarnHTML(S.activeId); if (h.innerHTML !== want) { h.innerHTML = want; queueLayout(); } } }

/* status card */
function statusHTML(rid) {
  const k = conn(rid);
  const on = !!(k && k.state === 'connected' && k.status);
  const c = cust(rid);
  const st = on ? k.status : null;
  const last = c.lastStatus || {};
  const sys = st ? (st.system || {}) : last;
  const cpu = sys.cpu || {};
  const gpu = (sys.gpus || [])[0] || {};
  const temp = v => v == null ? '<b class="na">—</b>' : `<b class="${v >= 80 ? 'hot' : ''}">${Math.round(v)}°</b>`;
  const load = v => v == null ? '' : `<span>${Math.round(v)}%</span>`;
  const stats = `<div class="stat-grid"><div class="stat"><small title="${esc(cpu.name || '')}">處理器 · ${esc(cpu.name || '—')}</small>${on ? temp(cpu.tempC) + load(cpu.loadPct) : '<b class="na">—</b>'}</div><div class="stat"><small title="${esc(gpu.name || '')}">顯示卡 · ${esc(gpu.name || '—')}</small>${on ? temp(gpu.tempC) + load(gpu.loadPct) : '<b class="na">—</b>'}</div></div>`;
  const disks = `<div class="disk">${(sys.disks || []).map(d => { const used = Math.max(0, (d.totalGB || 0) - (d.freeGB || 0)); const p = d.totalGB ? Math.round(used / d.totalGB * 100) : 0; return `<div class="disk-row"><span>${esc(String(d.mount || '').replace(/\\$/, ''))} 已用</span><span>${Math.round(used)} / ${Math.round(d.totalGB || 0)} GB</span></div><div class="bar"><i class="${p >= 85 ? 'hi' : ''}" style="width:${p}%"></i></div>`; }).join('')}</div>`;
  const mem = sys.memory ? (on ? `${(sys.memory.usedMB / 1024).toFixed(1)} / ${(sys.memory.totalMB / 1024).toFixed(1)} GB` : `${(sys.memory.totalMB / 1024).toFixed(0)} GB`) : '—';
  const os = sys.os ? `${sys.os.caption || ''} ${sys.os.build ? '(' + sys.os.build + ')' : ''}` : '—';
  const rp = (st ? st.restorePoint : last.restorePoint) || null;
  const rpTxt = !rp ? '—' : rp.state === 'created' ? `${when(rp.at)} 已建立` : rp.state === 'creating' || rp.state === 'pending' ? '建立中…' : rp.state === 'skipped' ? `沒有建立${rp.message ? '（' + rp.message + '）' : ''}` : `建立失敗${rp.message ? '（' + rp.message + '）' : ''}`;
  const a = st ? st.agent : null;
  const agentTxt = !on ? '未執行' : k.noApi ? '未啟動（缺模型 API）' : !a ? '—' : a.state === 'running' ? (k.oc.pending ? '待你確認' : k.oc.running ? '執行中' : '就緒') : (a.detail || AGENT_TXT[a.state] || a.state);
  const ocVer = st ? ((st.components && st.components.opencode) || (a && a.version)) : last.opencode;
  const mcpVer = st && st.components ? st.components.windowsMcp : null;
  const admin = st ? (st.admin ? '管理員' : '一般權限（無法建立還原點）') : null;
  return `<div class="card-head"><strong>電腦狀態</strong><span class="src">${on ? '被控端程式回報 · 每 5 秒' : c.lastSeen ? '最後一次回報 · ' + esc(when(c.lastSeen)) : '還沒有回報'}</span></div>${stats}${disks}
  <div class="kv"><div><span>記憶體</span>${mem}</div><div><span>系統</span><span class="wrap" style="color:#b9c8d9">${esc(os)}</span></div><div><span>系統還原點</span><span class="wrap" style="color:#b9c8d9">${esc(rpTxt)}</span></div>${admin ? `<div><span>權限</span>${esc(admin)}</div>` : ''}<div><span>Agent</span><span class="wrap" style="color:#b9c8d9">${esc(agentTxt)}</span></div><div><span>AI 組件</span><b class="vr">${ocVer ? 'OpenCode ' + esc(ocVer) : '未安裝'}${verAction(rid, ocVer)}</b></div>${mcpVer ? `<div><span>畫面操作組件</span>Windows-MCP ${esc(mcpVer)}</div>` : ''}</div>`;
}
function verAction(rid, ver) {
  const k = conn(rid);
  const target = S.targetVersion;
  if (k && k.updating) return `<span class="upd">更新中…</span>`;
  const a = agentOf(rid);
  if (a && (a.state === 'downloading' || a.state === 'installing')) return `<span class="upd">${esc(a.detail || '下載中')}</span>`;
  if (!ver) return '';
  const old = cmpVer(ver, target) < 0;
  if (!k || k.state !== 'connected') return old ? '<span class="upd old">舊版</span>' : '';
  return old ? `<button class="btn small primary" data-act="updateAgent" data-arg="${esc(rid)}">更新到 ${esc(target)}</button>` : '<span class="upd ok">最新</span>';
}
ACT.updateAgent = async rid => {
  const k = conn(rid);
  if (k && k.oc && k.oc.running) { toast('Agent 執行中，完成或停止後再更新'); return; }
  const r = await window.as.invoke('conn:agent', { rid, kind: 'update' });
  toast(r.ok ? `${nameOf(rid)} 的電腦正在背景下載 OpenCode ${S.targetVersion}，完成後 Agent 會重新啟動` : '更新失敗：' + (r.message || ''));
};

/* notes */
function notesHTML(rid) { const c = cust(rid); return `<div class="card-head"><strong>標籤與備忘</strong></div><div class="tags" id="tagBox">${tagsHTML(rid)}</div><div class="memo"><textarea id="memo" placeholder="記下這位客戶的注意事項…" data-input="memo">${esc(c.memo)}</textarea><small id="memoState">自動儲存${c.remembered ? '' : ' · 這台電腦沒有被記住，關閉分頁後不保留'}</small></div>`; }
function tagsHTML(rid) { const c = cust(rid); return (c.tags || []).map((t, i) => `<span class="tag">${esc(t)}<button title="移除" data-act="removeTag" data-arg="${i}">×</button></span>`).join('') + `<input class="tag-input" placeholder="＋ 標籤" maxlength="12" data-enter="addTag">`; }
async function updateCustomer(rid, patch, remember) {
  const c = await window.as.invoke('customer:update', { rid, patch, remember });
  if (c && c.rid) S.customers.set(c.rid, c);
  return c;
}
ACT.addTag = async v => {
  const rid = S.activeId; const c = cust(rid); v = String(v || '').trim(); if (!v) return;
  if ((c.tags || []).includes(v)) { toast('已經有這個標籤'); return; }
  await updateCustomer(rid, { tags: (c.tags || []).concat(v) });
  el('tagBox').innerHTML = tagsHTML(rid); el('tagBox').querySelector('.tag-input').focus();
};
ACT.removeTag = async i => {
  const rid = S.activeId; const c = cust(rid);
  const tags = (c.tags || []).slice(); tags.splice(Number(i), 1);
  await updateCustomer(rid, { tags });
  el('tagBox').innerHTML = tagsHTML(rid);
};
let memoTimer;
ACT.memo = v => {
  const rid = S.activeId;
  el('memoState').textContent = '儲存中…';
  clearTimeout(memoTimer);
  memoTimer = setTimeout(async () => { await updateCustomer(rid, { memo: v }); const s = el('memoState'); if (s) s.textContent = '已儲存 ' + clock(); }, 500);
};

/* records */
const RESULTS = ['處理中', '已解決', '待觀察', '轉人工'];
function recordsInner(rid) { const c = cust(rid); return `<div class="card-head"><strong>問題記錄</strong><span class="sub">${(c.records || []).length} 筆</span><div class="right"><button class="btn small" data-act="openRecord">＋ 記錄本次</button></div></div><div class="recs" id="recs">${recsHTML(rid)}</div>`; }
function recsHTML(rid) {
  const c = cust(rid);
  if (!(c.records || []).length) return '<div class="hint" style="padding:8px">還沒有記錄</div>';
  const cls = { '已解決': 'ok', '處理中': 'run', '待觀察': 'watch', '轉人工': 'man' };
  return c.records.map((r, i) => `<button class="rec" data-act="toggleRec"><div class="rt"><b>${esc(r.title)}</b><span class="rs ${cls[r.result] || 'run'}">${esc(r.result)}</span></div><small>${esc(recDate(r.date))} · ${esc(r.by)}</small><p ${i === 0 ? '' : 'hidden'}>${esc(r.detail || '（沒有說明）')}</p></button>`).join('');
}
ACT.toggleRec = (a, t) => { const p = t.querySelector('p'); if (p) p.hidden = !p.hidden; };
const sessionRecord = new Map(); // rid → record id written in this connection (edit instead of duplicate)
ACT.openRecord = () => {
  const rid = S.activeId; const c = cust(rid);
  const cur = (c.records || []).find(r => r.id === sessionRecord.get(rid));
  openModal('記錄本次處理', `<div class="row2"><div class="field"><label>日期</label><input id="rDate" type="date" value="${esc(cur ? cur.date : ymd())}"></div><div class="field"><label>客服</label><input id="rBy" value="${esc(cur ? cur.by : staff())}"></div></div>
 <div class="field"><label>問題</label><input id="rTitle" value="${esc(cur ? cur.title : (c.issue || ''))}" placeholder="例如 遊戲間歇性卡頓"></div>
 <div class="field"><label>結果</label><select id="rResult">${RESULTS.map(x => `<option ${cur && cur.result === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
 <div class="field"><label>說明</label><textarea id="rDetail" placeholder="可以貼上 Agent 產生的「內部紀錄」">${esc(cur ? cur.detail : '')}</textarea></div>
 ${c.remembered ? '<p class="hint" style="margin:0">記錄存在控制端這邊，客戶不在線也看得到。</p>' : '<label class="check"><input type="checkbox" id="rRemember" checked> 記住這台電腦（不記住的話，關閉分頁後記錄不會保留）</label>'}`,
  `<button class="btn" data-act="closeModal">取消</button><button class="btn primary" data-act="saveRecord">儲存</button>`);
  setTimeout(() => { const f = el('rTitle'); if (f) f.focus(); }, 30);
};
ACT.saveRecord = async () => {
  const rid = S.activeId;
  const title = el('rTitle').value.trim(); if (!title) { el('rTitle').focus(); return; }
  const id = sessionRecord.get(rid) || ('r' + Date.now().toString(36));
  const rec = { id, date: el('rDate').value || ymd(), at: Date.now(), title, result: el('rResult').value, by: el('rBy').value.trim() || staff(), detail: el('rDetail').value.trim() };
  const rem = el('rRemember');
  await updateCustomer(rid, { record: rec }, rem ? rem.checked : undefined);
  sessionRecord.set(rid, id);
  closeModal();
  const rc = el('recCard'); if (rc) rc.innerHTML = recordsInner(rid);
  const nc = el('notesCard'); if (nc) nc.innerHTML = notesHTML(rid);
  renderTabs(); toast('已儲存問題記錄');
};

/* ---------- connect / disconnect ---------- */
function recentList() {
  return Array.from(S.customers.values()).filter(c => c.remembered && !isOn(c.rid)).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)).slice(0, 6);
}
ACT.openConnect = rid => openConnect(rid);
function openConnect(prefRid) {
  const pre = prefRid ? cust(prefRid) : null;
  const recent = recentList();
  openModal('連線到客戶', `<div class="field"><label>連線 ID</label><input id="cId" class="mono big" autocomplete="off" spellcheck="false" placeholder="例如 857 392 614" maxlength="22" value="${pre ? fmtId(pre.rid) : ''}" data-input="cIdInput"></div>
 <div class="field"><label>密碼</label><input id="cPw" class="mono" type="password" inputmode="numeric" autocomplete="off" maxlength="12" placeholder="${prefRid && conn(prefRid) && conn(prefRid).hasPassword ? '留空＝沿用上次的密碼（客戶按過斷開的話已更換）' : '客戶畫面上的 8 位數字密碼'}" data-enter="doConnect"></div>
 <div class="field"><label>客戶稱呼（選填，已記住的電腦會自動帶出）</label><input id="cName" placeholder="例如 黃小姐" value="${pre ? esc(pre.name) : ''}" data-enter="doConnect"></div>
 <label class="check"><input type="checkbox" id="cRemember" ${!pre || pre.remembered ? 'checked' : ''}> 記住這台電腦（下次直接從列表選；不會記住密碼）</label>
 ${recent.length ? `<div class="recent"><small>最近連線過</small><div class="recent-list">${recent.map(c => `<button data-act="fillConnect" data-arg="${esc(c.rid)}">${esc(c.name || c.device || '未命名')} · ${fmtId(c.rid)}</button>`).join('')}</div></div>` : ''}
 <div class="steps" id="cSteps" hidden></div><p class="err" id="cErr"></p>`,
  `<button class="btn" data-act="cancelConnectDialog">取消</button><button class="btn primary" id="cGo" data-act="doConnect">連線</button>`, { closable: true });
  setTimeout(() => { const f = el(pre ? 'cPw' : 'cId'); if (f) f.focus(); }, 30);
}
ACT.cIdInput = (v, t) => { const p = t.selectionStart; const before = t.value.length; t.value = fmtIdInput(v).slice(0, 22); const d = t.value.length - before; try { t.setSelectionRange(p + d, p + d); } catch (e) {} el('cErr').textContent = ''; const c = S.customers.get(normId(t.value)); if (c && c.name && !el('cName').value) el('cName').value = c.name; };
ACT.fillConnect = rid => { const c = cust(rid); el('cId').value = fmtId(rid); el('cName').value = c.name || ''; el('cPw').focus(); };
ACT.doConnect = async () => {
  if (S.connecting) return;
  const rid = normId(el('cId').value), pw = el('cPw').value.replace(/\s+/g, ''), name = el('cName').value.trim(), remember = el('cRemember').checked;
  if (!isValidId(rid)) { el('cErr').textContent = MSG.badId; el('cId').focus(); return; }
  const reuse = !pw && conn(rid) && conn(rid).hasPassword && ['lost', 'closed', 'failed'].includes(conn(rid).state);
  if (!reuse && !isValidPassword(pw)) { el('cErr').textContent = MSG.badPassword; el('cPw').focus(); return; }
  if (isOn(rid)) { closeModal(); openTab(rid); return; }
  el('cErr').textContent = ''; el('cGo').disabled = true;
  S.connecting = rid;
  el('cSteps').hidden = false; paintSteps();
  const added = !S.openTabs.includes(rid); // this attempt opened the tab (it did not exist before)
  if (added) S.openTabs.push(rid);
  saveTabs(); renderTabs();
  const r = reuse ? await window.as.invoke('conn:reconnect', rid) : await window.as.invoke('conn:connect', { rid, password: pw, name, remember });
  if (reuse && r.needPassword) { S.connecting = null; el('cErr').textContent = MSG.badPassword; el('cGo').disabled = false; el('cSteps').hidden = true; return; }
  S.connecting = null;
  if (r.ok) {
    closeModal();
    S.activeId = rid; S.page = 'work'; saveTabs(); renderNav(); renderPage();
    const k = conn(rid);
    toast(k && k.noApi ? `已連上 ${nameOf(rid)}，但尚未設定模型 API，Agent 沒有啟動` : `已連上 ${nameOf(rid)}`);
    return;
  }
  // N-3: failed or cancelled — a tab that only existed for this attempt goes away again. The reason stays in the
  // dialog (fix the ID / password and press 連線 again). Tabs that were open before (e.g. 未連線 after a lost
  // connection) stay, with 重新連線.
  if (added && !isOn(rid)) dropTab(rid);
  // Cancelled from anywhere (the dialog's 取消 / × / Esc, or the tab's 取消連線): same as the dialog's 取消 — the
  // dialog closes, no error (3.2.3).
  if (r.cancelled) { if (S.modal && el('cErr')) closeModal(); return; }
  if (S.modal && el('cErr')) { el('cErr').textContent = r.message || '連線失敗'; el('cGo').disabled = false; paintSteps(true); }
};
function dropTab(rid) {
  S.openTabs = S.openTabs.filter(x => x !== rid);
  const wasActive = S.activeId === rid;
  if (wasActive) S.activeId = S.openTabs[0] || null;
  saveTabs(); renderNav();
  if (wasActive && S.page === 'work') renderPage(); else renderTabs();
}
function paintSteps(failed) {
  const box = el('cSteps'); if (!box) return;
  const k = S.connecting ? conn(S.connecting) : null;
  const steps = (k && k.steps) || ['建立 Agent 通道（RustDesk 隧道）', '開始遠端協助', '開啟遠端畫面', '送出模型 API 與設定'];
  const cur = k ? k.step : 0;
  box.innerHTML = steps.map((s, i) => `<div class="${i < cur ? 'done' : i === cur ? (failed ? 'fail' : 'now') : ''}"><i>${i < cur ? '✓' : i === cur ? (failed ? '✕' : '<span class="spin"></span>') : '·'}</i>${esc(s)}</div>`).join('');
}
ACT.cancelConnectDialog = async () => {
  const rid = S.connecting;
  closeModal();
  if (rid) { await window.as.invoke('conn:cancel', rid); S.connecting = null; }
};
ACT.cancelConnect = rid => window.as.invoke('conn:cancel', rid);
// 重新連線 always shows the dialog: after the customer pressed 斷開 the password has changed.
ACT.reconnect = rid => openConnect(rid);
ACT.askDisconnect = rid => {
  openModal('斷開連線？', `<p style="margin:0">斷開後，客戶電腦上的 Agent 會停止，模型 API 設定會從客戶電腦刪除，RustDesk 遠端畫面也會關閉。<br><span class="hint">對話記錄保留在客戶電腦上；這裡的客戶資料、標籤、備忘和問題記錄都會保留。</span></p>`,
    `<button class="btn" data-act="closeModal">取消</button><button class="btn danger" data-act="modalOk">斷開</button>`,
    { ok: async () => { closeModal(); if (S.big) setBig(false); await window.as.invoke('conn:disconnect', rid); toast(`已斷開 ${nameOf(rid)}`); renderPage(); } });
};

/* ---------- clients page ---------- */
function clientsHTML() {
  const q = S.clientQuery.trim().replace(/\s/g, '').toLowerCase();
  const list = Array.from(S.customers.values()).filter(c => c.remembered).filter(c => !q || (c.name + c.device + c.rid + (c.tags || []).join('') + (c.issue || '')).toLowerCase().includes(q))
    .sort((a, b) => (isOn(b.rid) - isOn(a.rid)) || (b.lastSeen || 0) - (a.lastSeen || 0));
  return `<div class="section-intro"><h2>客戶與裝置</h2><p>記住的客戶電腦。點「開啟」在工作臺打開分頁；離線的客戶也能看資料和問題記錄。</p></div>
 <div class="toolbar"><input class="search" id="clientSearch" placeholder="搜尋客戶、裝置、ID、標籤…" value="${esc(S.clientQuery)}" data-input="clientSearch"><button class="btn primary" data-act="openConnect">＋ 連線到客戶</button></div>
 <div class="card"><table><thead><tr><th>客戶</th><th>裝置</th><th>連線 ID</th><th>標籤</th><th>最近問題</th><th>記錄</th><th>狀態</th><th></th></tr></thead><tbody>
 ${list.length ? list.map(c => `<tr><td><b>${esc(c.name || '（未命名）')}</b></td><td>${esc(c.device || '—')}</td><td class="mono">${fmtId(c.rid)}</td><td>${(c.tags || []).map(t => `<span class="tag" style="padding-right:10px;margin-right:4px">${esc(t)}</span>`).join('')}</td><td>${esc(c.issue || '—')}</td><td>${(c.records || []).length}</td><td>${isOn(c.rid) ? '<span class="pill ok">已連線</span>' : '<span class="pill off">離線 · ' + esc(when(c.lastSeen)) + '</span>'}</td><td style="white-space:nowrap"><button class="btn small" data-act="openClient" data-arg="${esc(c.rid)}">開啟</button> ${isOn(c.rid) ? '' : `<button class="btn small primary" data-act="openConnect" data-arg="${esc(c.rid)}">連線</button> <button class="btn small ghost" title="不再記住這台電腦" data-act="forgetClient" data-arg="${esc(c.rid)}">忘記</button>`}</td></tr>`).join('') : `<tr><td colspan="8" class="empty-cell">${q ? '沒有符合的客戶' : '還沒有記住的電腦。連線時勾選「記住這台電腦」就會出現在這裡。'}</td></tr>`}
 </tbody></table></div>`;
}
ACT.clientSearch = (v, t) => { S.clientQuery = v; const p = t.selectionStart; el('page').innerHTML = clientsHTML(); const s = el('clientSearch'); s.focus(); s.setSelectionRange(p, p); };
ACT.openClient = rid => openTab(rid);
ACT.forgetClient = rid => {
  openModal('忘記這台電腦？', `<p style="margin:0"><b>${esc(nameOf(rid))}</b>（${fmtId(rid)}）的標籤、備忘和問題記錄都會從這台控制端刪除。</p>`,
    `<button class="btn" data-act="closeModal">取消</button><button class="btn danger" data-act="modalOk">刪除</button>`,
    { ok: async () => { await window.as.invoke('customer:delete', rid); S.customers.delete(rid); S.openTabs = S.openTabs.filter(x => x !== rid || isOn(x)); if (!S.openTabs.includes(S.activeId)) S.activeId = S.openTabs[0] || null; saveTabs(); closeModal(); renderPage(); toast('已刪除'); } });
};

/* ---------- templates page ---------- */
function templatesHTML() {
  const list = S.templates.filter(t => S.tplFilter === '全部' || (S.tplFilter === '常用' ? t.star : t.cat === S.tplFilter));
  return `<div class="section-intro"><h2>提示詞模板 <span class="hint" style="font-size:14px">${S.templates.length} / ${S.maxTpl}</span></h2><p>AI 怎麼做事主要靠提示詞控制，不改 Agent 本身。打星號的模板會出現在工作臺對話區下方，點一下就複製。<br>固定規則（例如「先用命令、再用畫面」）寫在系統設定的「Agent 規則」裡，每次自動帶上，不用放進模板。</p></div>
 <div class="toolbar"><div class="filters">${['全部', '常用', ...S.cats].map(f => `<button class="${S.tplFilter === f ? 'on' : ''}" data-act="tplFilter" data-arg="${f}">${f}</button>`).join('')}</div><button class="btn primary" style="margin-left:auto" ${S.templates.length >= S.maxTpl ? 'disabled title="最多 ' + S.maxTpl + ' 個模板"' : ''} data-act="editTpl">＋ 新增模板</button></div>
 <div class="tgrid">${list.map(t => `<div class="card tcard"><div class="tt"><b>${esc(t.title)}</b><span class="cat">${esc(t.cat)}</span><button class="star ${t.star ? 'on' : ''}" title="${t.star ? '從常用移除' : '設為常用'}" data-act="toggleStar" data-arg="${t.id}">★</button></div><p>${esc(t.text)}</p><div class="ta"><button class="btn small primary" data-act="copyTpl" data-arg="${t.id}">複製</button><button class="btn small" data-act="editTpl" data-arg="${t.id}">編輯</button><span class="used" id="used-${t.id}">已使用 ${S.usage[t.id] || 0} 次</span></div></div>`).join('')}</div>`;
}
ACT.tplFilter = f => { S.tplFilter = f; el('page').innerHTML = templatesHTML(); };
async function saveTemplates(list, msg) {
  const r = await window.as.invoke('templates:save', list);
  if (!r.ok) { toast('儲存失敗：' + (r.message || '')); return false; }
  S.templates = r.templates; S.usage = r.usage;
  renderNav(); if (S.page === 'templates') el('page').innerHTML = templatesHTML();
  if (msg) toast(msg);
  return true;
}
ACT.toggleStar = id => saveTemplates(S.templates.map(t => t.id === id ? { ...t, star: !t.star } : t));
ACT.editTpl = id => {
  const t = id ? S.templates.find(x => x.id === id) : { title: '', cat: S.cats[0], text: '', star: false };
  openModal(id ? '編輯模板' : '新增模板', `<div class="row2"><div class="field"><label>名稱</label><input id="tTitle" maxlength="12" value="${esc(t.title)}"></div><div class="field"><label>分類</label><select id="tCat">${S.cats.map(c => `<option ${t.cat === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div></div>
 <div class="field"><label>內容（用【】標出需要客服補充的地方）</label><textarea id="tText" style="min-height:190px">${esc(t.text)}</textarea></div><label class="check"><input type="checkbox" id="tStar" ${t.star ? 'checked' : ''}> 設為常用（顯示在對話區下方）</label>`,
  `${id ? `<button class="btn danger" style="margin-right:auto" data-act="delTpl" data-arg="${id}">刪除</button>` : ''}<button class="btn" data-act="closeModal">取消</button><button class="btn primary" data-act="saveTpl" data-arg="${id || ''}">儲存</button>`);
};
ACT.saveTpl = async id => {
  const title = el('tTitle').value.trim(), text = el('tText').value.trim();
  if (!title || !text) { toast('名稱和內容都要填'); return; }
  const data = { title, cat: el('tCat').value, text, star: el('tStar').checked };
  let list;
  if (id) list = S.templates.map(t => t.id === id ? { ...t, ...data } : t);
  else { if (S.templates.length >= S.maxTpl) { toast(`最多 ${S.maxTpl} 個模板`); return; } list = S.templates.concat({ id: 'u' + Date.now().toString(36), ...data }); }
  if (await saveTemplates(list, '模板已儲存')) closeModal();
};
ACT.delTpl = async id => { if (await saveTemplates(S.templates.filter(x => x.id !== id), '模板已刪除')) closeModal(); };

/* ---------- ops page ---------- */
async function loadOps() { S.ops = await window.as.invoke('ops'); if (S.page === 'ops') el('page').innerHTML = opsHTML(); }
function opsHTML() {
  const o = S.ops;
  if (!o) return `<div class="section-intro"><h2>運營管理</h2><p>讀取中…</p></div>`;
  const max = Math.max(1, ...o.rank.map(r => r.count));
  return `<div class="section-intro"><h2>運營管理</h2><p>依這台控制端的本機資料計算：連線記錄與問題記錄。</p></div>
 <div class="kpis"><div class="card kpi"><small>目前連線</small><b>${o.connected}</b></div><div class="card kpi"><small>今日連線</small><b>${o.today}</b></div><div class="card kpi"><small>本週已解決</small><b>${o.solvedWeek}</b></div><div class="card kpi"><small>平均處理時長</small><b>${o.avgMin == null ? '—' : o.avgMin + ' 分'}</b><span class="hint">${o.avgSamples ? `近 7 天 ${o.avgSamples} 次連線` : '近 7 天還沒有完成的連線'}</span></div></div>
 <div class="card"><div class="card-head"><strong>提示詞模板使用排行</strong><span class="sub">看哪些模板最常用，決定要不要調整或新增</span></div><div class="rank">${o.rank.map(r => `<div class="rank-row"><b>${esc(r.title)}</b><div class="bar"><i style="width:${Math.round(r.count / max * 100)}%"></i></div><span>${r.count}</span></div>`).join('')}</div></div>`;
}

/* ---------- settings page ---------- */
const FORMAT_LABEL = { openai: 'OpenAI 相容', anthropic: 'Anthropic' };
function settingsHTML() {
  const s = S.settings, m = s.model, rd = s.rustdesk;
  const srv = rd.mode === 'custom' ? rd.custom : S.manifest.server;
  const live = Array.from(S.conns.values()).filter(c => c.state === 'connected').length;
  return `<div class="section-intro"><h2>系統設定</h2><p>模型 API、Agent 規則、危險命令清單會在連線時寫進客戶電腦，斷開時刪除。</p></div>
 <div class="set-grid">
  <div class="card"><div class="card-head"><strong>Agent 與模型</strong><span class="sub">只改設定，不改 Agent 原始碼</span></div><div class="set-body">
   <div class="row2"><div class="field"><label>API 格式</label><select id="mFormat">${['openai', 'anthropic'].map(x => `<option value="${x}" ${m.format === x ? 'selected' : ''}>${FORMAT_LABEL[x]}</option>`).join('')}</select></div><div class="field"><label>模型名稱</label><input id="mModel" class="mono" value="${esc(m.model)}" placeholder="例如 deepseek-v4-pro"></div></div>
   <div class="field"><label>API 地址</label><input id="mBase" class="mono" value="${esc(m.baseUrl)}" placeholder="https://…/v1"></div>
   <div class="field"><label>API 金鑰</label><div style="display:flex;gap:8px"><input id="mKey" class="mono" type="password" autocomplete="off" value="" placeholder="${m.hasKey ? '已設定（' + esc(m.keyHint) + '）· 留空表示不變' : '貼上金鑰'}"><button class="btn small" data-act="toggleKey">顯示</button></div></div>
   <label class="check"><input type="checkbox" id="mVision" ${m.vision ? 'checked' : ''}> 模型能看圖（能看圖時 Agent 才會用截圖分析畫面）</label>
   <p class="hint" style="margin:-4px 0 12px">連線時經 RustDesk 隧道交給客戶電腦上的 Agent，斷開時被控端程式會刪除。金鑰在連線期間存在客戶電腦上，建議用專用金鑰並在供應商設定消費上限。${m.hasKey && !m.keyEncrypted ? '<br><span style="color:var(--amber)">這台電腦無法加密儲存金鑰。</span>' : ''}</p>
   <div style="display:flex;gap:8px;margin-bottom:16px;align-items:center;flex-wrap:wrap"><button class="btn primary" data-act="saveModel">儲存模型 API</button><button class="btn" data-act="testModel">測試連線</button><span class="hint" id="mState"></span></div>
   <div class="ver"><div><small>Agent 目標版本</small><select data-change="setTargetVer">${S.manifest.versions.map(v => `<option value="${v}" ${v === S.targetVersion ? 'selected' : ''}>OpenCode ${v}</option>`).join('')}</select><br><span class="hint">只列公司測試過的</span></div><div><small>畫面操作組件</small><b>Windows-MCP ${esc(S.manifest.windowsMcp || '')}</b><br><span class="hint">只開放畫面工具</span></div><div><small>組件來源</small><b>官方發佈檔</b><br><span class="hint">缺少時自動下載，核對 SHA256</span></div></div>
   <div class="field"><label>Agent 規則（每次自動帶上，不用放進模板）</label><textarea id="rules" class="mono" style="min-height:150px">${esc(s.rules)}</textarea></div>
   <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button class="btn primary" data-act="saveRules">儲存規則</button>${live ? `<button class="btn" data-act="applyAll">套用到已連線的 ${live} 台</button>` : ''}<span class="hint" id="rulesState"></span></div></div></div>
  <div class="card"><div class="card-head"><strong>遠端連線（RustDesk）</strong><span class="sub">公司自建伺服器</span></div><div class="set-body">
   <div class="radio-row"><label><input type="radio" name="srvMode" value="builtin" ${rd.mode !== 'custom' ? 'checked' : ''} data-change="srvMode"> 內建伺服器</label><label><input type="radio" name="srvMode" value="custom" ${rd.mode === 'custom' ? 'checked' : ''} data-change="srvMode"> 自訂伺服器</label></div>
   <div class="row2"><div class="field"><label>ID 伺服器</label><input id="srvHost" class="mono" value="${esc(srv.host || '')}" ${rd.mode === 'custom' ? '' : 'readonly'}></div><div class="field"><label>中繼伺服器</label><input id="srvRelay" class="mono" value="${esc(srv.relay || '')}" ${rd.mode === 'custom' ? '' : 'readonly'}></div></div>
   <div class="field"><label>伺服器公鑰</label><input id="srvKey" class="mono" value="${esc(srv.key || '')}" ${rd.mode === 'custom' ? '' : 'readonly'}></div>
   ${rd.mode === 'custom' ? '<p class="hint" style="margin:-4px 0 10px">客戶的被控端程式也要用同一台伺服器才連得上。</p><div style="margin-bottom:10px"><button class="btn small primary" data-act="saveServer">儲存伺服器</button></div>' : ''}
   <div class="toggle-row"><div>檔案傳輸<small>客服可以和客戶電腦互傳檔案</small></div><label class="sw"><input type="checkbox" ${rd.fileTransfer !== false ? 'checked' : ''} data-change="fileTransfer"><i></i></label></div>
   <div class="toggle-row"><div>剪貼簿同步<small>關閉，避免讀到客戶的私人內容（客戶端程式強制）</small></div><label class="sw dis"><input type="checkbox" disabled><i></i></label></div>
   <div class="toggle-row"><div>錄影<small>關閉（客戶端程式強制）</small></div><label class="sw dis"><input type="checkbox" disabled><i></i></label></div>
   <div class="toggle-row"><div>遠端畫面<small>貼合在工作臺右側；有問題時可改成獨立視窗</small></div><select data-change="embedMode" style="border:1px solid #33465f;background:#0f1724;border-radius:7px;padding:4px 8px"><option value="owned" ${s.embedMode !== 'separate' ? 'selected' : ''}>貼合在工作臺</option><option value="separate" ${s.embedMode === 'separate' ? 'selected' : ''}>獨立視窗</option></select></div>
   <div class="toggle-row"><div>客服顯示名稱<small>連線時顯示在客戶畫面上</small></div><input id="staffName" value="${esc(s.staffName)}" placeholder="例如 技術支援 01" maxlength="24" data-change="staffName" style="border:1px solid #33465f;background:#0f1724;border-radius:7px;padding:5px 8px;width:170px"></div>
   <div class="toggle-row"><div>介面語言</div><select style="border:1px solid #33465f;background:#0f1724;border-radius:7px;padding:4px 8px"><option>繁體中文（預設）</option><option disabled>English（即將推出）</option></select></div>
   <p class="hint" style="margin:10px 0 0">控制端 ${esc(S.version)} · RustDesk ${esc(S.manifest.rustdesk || '')}${S.rustdeskOk ? '' : '（開發模式：沒有 RustDesk）'}</p></div></div>
  <div class="card full"><div class="card-head"><strong>危險命令清單</strong><span class="sub">寫進 Agent 的權限設定。需要確認時，按鈕會出現在 Agent 對話區；其餘命令直接執行。</span></div><div class="set-body">
   <div class="risk-sum" id="riskSum"></div>
   <div class="toggle-row"><div>看不懂的命令一律詢問<small>例如編碼過的、動態拼出來的、執行指令碼檔案的命令</small></div><label class="sw"><input type="checkbox" ${s.danger.unknownAsk !== false ? 'checked' : ''} data-change="unknownAsk"><i></i></label></div>
   <div class="toggle-row" style="margin-bottom:10px"><div>其餘命令<small>清單以外的命令</small></div><select data-change="defaultAction" style="border:1px solid #33465f;background:#0f1724;border-radius:7px;padding:4px 8px"><option value="allow" ${s.defaultAction !== 'ask' ? 'selected' : ''}>放行（預設）</option><option value="ask" ${s.defaultAction === 'ask' ? 'selected' : ''}>詢問客服</option></select></div>
   <div class="toolbar" style="margin-bottom:10px"><input class="search" id="riskSearch" placeholder="搜尋命令或說明…" value="${esc(S.riskQuery)}" data-input="riskSearch"><select id="riskCat" class="search" style="min-width:180px" data-change="riskCat"><option>全部</option>${[...new Set(S.danger.entries.map(r => r.category).concat((s.danger.custom || []).length ? ['自訂'] : []))].map(c => `<option ${S.riskCat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
   <div class="risk-wrap" id="riskTable"></div>
   <div class="custom-row"><input id="cuPattern" class="mono" placeholder="自訂比對規則，例如 Stop-Computer *（* 代表任意字元）"><select id="cuAction"><option value="ask">詢問客服</option><option value="deny">直接拒絕</option><option value="allow">放行</option></select><input id="cuNote" placeholder="說明（選填）"><button class="btn small" data-act="addCustom">＋ 新增</button></div>
   <div class="risk-try"><input id="tryCmd" class="search mono" placeholder="試試看：輸入一條命令，看會怎麼處理" data-enter="tryCmd"><button class="btn small" data-act="tryCmd">檢查</button><span class="res" id="tryRes"></span></div>
   <div class="apply-bar"><span class="hint" id="riskState">變更會立即儲存，下次連線時寫入客戶電腦。</span>${live ? `<button class="btn small" data-act="applyAll">套用到已連線的 ${live} 台</button>` : ''}</div></div></div>
 </div>`;
}
ACT.toggleKey = (a, t) => { const k = el('mKey'); k.type = k.type === 'password' ? 'text' : 'password'; t.textContent = k.type === 'password' ? '顯示' : '隱藏'; };
function modelForm() {
  const key = el('mKey').value.trim();
  return { format: el('mFormat').value, baseUrl: el('mBase').value.trim(), model: el('mModel').value.trim(), vision: el('mVision').checked, apiKey: key || null };
}
ACT.saveModel = async () => {
  const f = modelForm();
  if (!f.baseUrl || !f.model || (!f.apiKey && !S.settings.model.hasKey)) { el('mState').textContent = '請填 API 地址、金鑰和模型名稱'; return; }
  const busy = Array.from(S.conns.values()).filter(c => c.state === 'connected' && c.oc && c.oc.running).length;
  const go = async () => {
    el('mState').textContent = '儲存中…';
    const r = await window.as.invoke('model:save', f);
    S.settings = r.settings;
    const n = el('mState'); if (n) n.textContent = r.pushed ? `已儲存，並送到 ${r.pushed} 台已連線的電腦` : '已儲存';
    el('mKey').value = ''; el('mKey').placeholder = '已設定（' + (S.settings.model.keyHint || '') + '）· 留空表示不變';
    toast(r.pushed ? `已儲存，並送到 ${r.pushed} 台已連線的電腦、啟動 Agent` : '模型 API 已儲存');
    renderTabs();
  };
  if (busy) {
    openModal('套用新的模型 API？', `<p style="margin:0">有 ${busy} 台電腦的 Agent 正在執行。新的模型 API 會送到所有已連線的電腦，Agent 會重新啟動，進行中的工作會中斷。</p>`,
      `<button class="btn" data-act="closeModal">取消</button><button class="btn primary" data-act="modalOk">儲存並套用</button>`, { ok: async () => { closeModal(); await go(); } });
  } else await go();
};
ACT.testModel = async () => {
  const f = modelForm();
  if (!f.baseUrl || (!f.apiKey && !S.settings.model.hasKey)) { el('mState').textContent = '請先填 API 地址和金鑰'; return; }
  el('mState').textContent = '測試中…';
  const r = await window.as.invoke('model:test', f);
  const n = el('mState'); if (n) { n.textContent = (r.ok ? '✓ ' : '✕ ') + r.message; n.style.color = r.ok ? 'var(--green)' : 'var(--red)'; }
};
ACT.setTargetVer = async v => {
  const r = await window.as.invoke('settings:save', { targetVersion: v });
  S.settings = r.settings; S.targetVersion = r.targetVersion;
  toast('目標版本改為 OpenCode ' + v + '；版本較舊的客戶電腦，會在「電腦狀態」出現「更新」按鈕');
};
ACT.saveRules = async () => {
  const r = await window.as.invoke('settings:save', { rules: el('rules').value });
  S.settings = r.settings;
  el('rulesState').textContent = '已儲存，下次連線時寫入客戶電腦';
  toast('已儲存，下次連線時寫入客戶電腦');
};
ACT.applyAll = async () => {
  const busy = Array.from(S.conns.values()).filter(c => c.state === 'connected' && c.oc && c.oc.running).length;
  const go = async () => { const r = await window.as.invoke('conn:applyConfig'); toast(`已套用到 ${r.pushed} 台電腦，Agent 重新啟動`); };
  if (busy) openModal('立即套用？', `<p style="margin:0">有 ${busy} 台電腦的 Agent 正在執行。套用會重新啟動 Agent，進行中的工作會中斷。</p>`, `<button class="btn" data-act="closeModal">取消</button><button class="btn primary" data-act="modalOk">套用</button>`, { ok: async () => { closeModal(); await go(); } });
  else await go();
};
ACT.srvMode = async v => { const r = await window.as.invoke('settings:save', { rustdesk: { mode: v } }); S.settings = r.settings; renderPage(); };
ACT.saveServer = async () => {
  const host = el('srvHost').value.trim(), relay = el('srvRelay').value.trim(), key = el('srvKey').value.trim();
  if (!host || !key) { toast('ID 伺服器和公鑰都要填'); return; }
  const r = await window.as.invoke('settings:save', { rustdesk: { custom: { host, relay, key } } });
  S.settings = r.settings; toast('伺服器設定已儲存，下次連線時生效');
};
ACT.fileTransfer = async v => { const r = await window.as.invoke('settings:save', { rustdesk: { fileTransfer: !!v } }); S.settings = r.settings; toast(v ? '已開啟檔案傳輸' : '已關閉檔案傳輸'); };
ACT.embedMode = async v => { const r = await window.as.invoke('settings:save', { embedMode: v }); S.settings = r.settings; toast('下次開啟遠端畫面時生效'); };
ACT.staffName = async v => { const r = await window.as.invoke('settings:save', { staffName: v }); S.settings = r.settings; renderNav(); toast('客服顯示名稱已儲存'); };
ACT.unknownAsk = async v => { await saveDanger({ unknownAsk: !!v }); };
ACT.defaultAction = async v => { const r = await window.as.invoke('settings:save', { defaultAction: v }); S.settings = r.settings; paintRisk(); };
ACT.riskSearch = v => { S.riskQuery = v; paintRisk(); };
ACT.riskCat = v => { S.riskCat = v; S.riskAll = false; paintRisk(); };
ACT.riskAll = () => { S.riskAll = true; paintRisk(); };
ACT.riskPat = id => { if (S.riskOpen.has(id)) S.riskOpen.delete(id); else S.riskOpen.add(id); paintRisk(); };
async function saveDanger(patch) {
  const d = S.settings.danger;
  const r = await window.as.invoke('settings:save', { danger: { overrides: d.overrides, custom: d.custom, unknownAsk: d.unknownAsk, ...patch } });
  S.settings = r.settings; paintRisk();
  const st = el('riskState'); if (st) st.textContent = '已儲存 ' + clock() + '，下次連線時寫入客戶電腦。';
}
function riskEntries() {
  const custom = (S.settings.danger.custom || []).map(c => ({ id: c.id, command: c.pattern, shell: '自訂', category: '自訂', risk: '自訂', effect: c.note || '', patterns: [c.pattern], custom: true, action: c.action }));
  return custom.concat(S.danger.entries); // staff's own rows first
}
function riskOf(e) {
  if (e.custom) return e.action;
  const o = S.settings.danger.overrides[e.id];
  return o || (e.defaultAction === 'deny' ? 'deny' : 'ask');
}
function paintRisk() {
  const host = el('riskTable'); if (!host) return;
  const q = S.riskQuery.trim().toLowerCase();
  const all = riskEntries();
  const list = all.filter(r => (S.riskCat === '全部' || r.category === S.riskCat) && (!q || (r.command + r.effect + r.category + r.patterns.join(' ')).toLowerCase().includes(q)));
  const shown = S.riskAll ? list : list.slice(0, 40);
  const lab = { deny: '直接拒絕', ask: '詢問客服', allow: '放行' };
  host.innerHTML = `<table><thead><tr><th>命令</th><th>環境</th><th>類別</th><th>處理方式</th></tr></thead><tbody>${shown.map(r => { const a = riskOf(r); const open = S.riskOpen.has(r.id); return `<tr><td><code class="mono" style="font-size:12px;color:#dfe8f3">${esc(r.command)}</code>${r.effect ? `<small title="${esc(r.effect)}">${esc(r.effect)}</small>` : ''}<span class="pat"><button class="linkbtn" data-act="riskPat" data-arg="${esc(r.id)}">${open ? '收起' : '比對規則'} ${r.patterns.length} 條</button>${open ? '<br>' + r.patterns.map(p => `<code>${esc(p)}</code>`).join('') : ''}</span></td><td class="hint" style="white-space:nowrap">${esc(r.shell)}</td><td style="white-space:nowrap">${esc(r.category)}</td><td style="white-space:nowrap"><select class="${a}" data-change="setRisk" data-arg="${esc(r.id)}">${Object.keys(lab).map(k => `<option value="${k}" ${a === k ? 'selected' : ''}>${lab[k]}</option>`).join('')}</select>${r.custom ? ` <button class="btn small ghost" title="刪除" data-act="delCustom" data-arg="${esc(r.id)}">×</button>` : ''}</td></tr>`; }).join('')}</tbody></table>${list.length > shown.length ? `<div style="padding:10px;text-align:center"><button class="btn small" data-act="riskAll">顯示全部 ${list.length} 條</button></div>` : ''}`;
  const acts = all.map(riskOf);
  el('riskSum').innerHTML = `<span class="pill" style="color:#ffb0b7;border-color:#7a3a44">直接拒絕 ${acts.filter(a => a === 'deny').length}</span><span class="pill wait">詢問客服 ${acts.filter(a => a === 'ask').length}</span><span class="pill ok">放行 ${acts.filter(a => a === 'allow').length}</span><span class="hint" style="align-self:center">共 ${all.length} 條 · 預設：PRD「不做的事」（格式化與分割磁碟、重設系統、破壞開機設定、關閉防毒與安全機制）直接拒絕，其餘詢問客服。按命令文字比對（含別名、cmd /c 等寫法），攔不住所有寫法。</span>`;
}
document.addEventListener('change', e => {
  const t = e.target.closest('[data-change="setRisk"]'); if (!t) return;
  const id = t.dataset.arg, v = t.value;
  const d = S.settings.danger;
  if (id.startsWith('c')) saveDanger({ custom: d.custom.map(c => c.id === id ? { ...c, action: v } : c) });
  else { const o = { ...d.overrides }; const e2 = S.danger.entries.find(x => x.id === id); if (e2 && v === (e2.defaultAction === 'deny' ? 'deny' : 'ask')) delete o[id]; else o[id] = v; saveDanger({ overrides: o }); }
});
ACT.setRisk = () => {};
ACT.addCustom = () => {
  const p = el('cuPattern').value.trim(); if (!p) { el('cuPattern').focus(); return; }
  const d = S.settings.danger;
  saveDanger({ custom: (d.custom || []).concat({ id: 'c' + Date.now().toString(36), pattern: p, action: el('cuAction').value, note: el('cuNote').value.trim() }) });
  el('cuPattern').value = ''; el('cuNote').value = '';
};
ACT.delCustom = id => { const d = S.settings.danger; saveDanger({ custom: d.custom.filter(c => c.id !== id) }); };
ACT.tryCmd = async () => {
  const cmd = el('tryCmd').value.trim(); if (!cmd) return;
  const r = await window.as.invoke('danger:test', cmd);
  const lab = { deny: '直接拒絕', ask: '詢問客服', allow: '放行' };
  const n = el('tryRes'); n.className = 'res ' + r.action;
  n.textContent = `${lab[r.action]}${r.pattern ? '（符合 ' + r.pattern + '）' : '（不在清單內）'}`;
};

/* ---------- modal + toast ---------- */
function openModal(title, body, foot, opts) {
  S.modal = { closable: true, ...(opts || {}) };
  el('modalHost').innerHTML = `<div class="modal-bg" data-act="modalBg"><div class="modal ${S.modal.wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="modal-head"><b>${esc(title)}</b><button data-act="closeModal" aria-label="關閉">×</button></div><div class="modal-body">${body}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ''}</div></div>`;
  repaintFrame(); queueLayout();
}
function closeModal() {
  if (S.connecting) { window.as.invoke('conn:cancel', S.connecting); S.connecting = null; }
  S.modal = null; el('modalHost').innerHTML = ''; repaintFrame(); queueLayout();
}
ACT.closeModal = () => closeModal();
ACT.modalBg = (a, t, e) => { if (e.target === t && S.modal && S.modal.closable !== false && !S.connecting) closeModal(); };
ACT.modalOk = () => { if (S.modal && S.modal.ok) S.modal.ok(); };
let toastTimer;
function toast(t, warn) { el('toastHost').innerHTML = `<div class="toast ${warn ? 'warn' : ''}" role="status">${esc(t)}</div>`; clearTimeout(toastTimer); toastTimer = setTimeout(() => { el('toastHost').innerHTML = ''; }, 3200); }

/* ---------- live updates from main ---------- */
function repaintFrame() { const f = el('frame'); if (!f || !S.activeId) return; f.innerHTML = frameHTML(S.activeId); setNativeClasses(); }
function setNativeClasses() {
  const f = el('frame'); if (!f) return;
  const k = conn(S.activeId);
  f.classList.toggle('native', !!(k && k.state === 'connected' && k.view && k.view.state === 'ready' && k.status && k.status.agent && k.status.agent.state === 'running'));
}
function paintWork(rid) {
  if (S.page !== 'work' || rid !== S.activeId) return;
  const k = conn(rid);
  const st = el('agentState'); if (st) st.innerHTML = agentStateHTML(rid);
  const f = el('frame'); if (f) { const h = frameHTML(rid); if (f.innerHTML !== h) f.innerHTML = h; }
  setNativeClasses();
  const rc = el('remoteCard');
  if (rc) {
    const want = (k && k.state === 'connected' ? (k.remote && k.remote.state) : 'off') + '|' + (k && k.state);
    if (rc.dataset.key !== want) { rc.innerHTML = remoteHTML(rid); rc.dataset.key = want; observeNative(); }
  }
  const sc = el('statusCard'); if (sc) sc.innerHTML = statusHTML(rid);
  if (S.big) { if (!k || k.state !== 'connected') setBig(false); else syncBigWarn(); }
  queueLayout();
}
window.as.on('conn', snap => {
  const prev = S.conns.get(snap.rid);
  if (snap.removed) { S.conns.set(snap.rid, { ...snap, state: 'closed' }); }
  else {
    if (snap.state === 'connected' && (!prev || prev.state !== 'connected')) snap.since = Date.now();
    else if (prev && prev.since && snap.state === 'connected') snap.since = prev.since;
    S.conns.set(snap.rid, snap);
  }
  if (S.connecting === snap.rid) paintSteps(snap.state === 'failed');
  if (prev && prev.state === 'connected' && snap.state === 'lost') toast(`${nameOf(snap.rid)} 的連線中斷`, true);
  renderTabs(); renderNav();
  paintWork(snap.rid);
});
window.as.on('customer', c => { S.customers.set(c.rid, c); renderTabs(); });
window.as.on('toast', t => toast(t.text, true));
window.as.on('settings', s => { S.settings = s.settings; S.targetVersion = s.targetVersion; });
setInterval(() => { renderTabs(); }, 30000);

/* ---------- boot ---------- */
(async function boot() {
  const st = await window.as.invoke('init');
  S.settings = st.settings; S.targetVersion = st.targetVersion; S.manifest = st.manifest; S.version = st.version;
  S.devDirect = st.devDirect; S.rustdeskOk = st.rustdeskOk;
  st.customers.forEach(c => S.customers.set(c.rid, c));
  st.conns.forEach(c => S.conns.set(c.rid, c));
  S.templates = st.templates; S.usage = st.usage; S.cats = st.cats; S.maxTpl = st.maxTemplates; S.danger = st.danger;
  // Tabs of forgotten/unknown customers are dropped.
  S.openTabs = S.openTabs.filter(rid => S.customers.has(rid) || S.conns.has(rid));
  if (!S.openTabs.includes(S.activeId)) S.activeId = S.openTabs[0] || null;
  el('brandSub').textContent = '控制端 · v' + st.version + (st.devDirect ? ' · 開發' : '');
  renderNav(); renderPage();
  if (!S.settings.staffName) toast('請到「系統設定」填寫客服顯示名稱，連線時會顯示在客戶畫面上');
})();
