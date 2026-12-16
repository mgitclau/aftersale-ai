'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const DAY = 86400000;
  const T = window.__TAURI__;
  const invoke = (cmd, args) => T.core.invoke(cmd, args);
  let st = null;
  let showPw = true;
  let page = 'home';
  let lastNotice = null;
  let toastTimer = null;
  let lastPassword = null;
  let pwCooldown = false;
  let restarting = false;

  function toast(text) {
    $('toast').textContent = text;
    $('toast').classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.add('hidden'), 3200);
  }

  async function copyText(text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast('已複製');
    } catch (e) {
      const f = document.createElement('textarea');
      f.value = text;
      f.style.position = 'fixed';
      f.style.left = '-9999px';
      document.body.append(f);
      f.select();
      const ok = document.execCommand('copy');
      f.remove();
      toast(ok ? '已複製' : '複製失敗，請手動抄寫');
    }
  }

  const pad = (n) => String(n).padStart(2, '0');

  function render() {
    if (!st) return;
    // "Connected" = RustDesk really has somebody connected, with or without an API session (BUG-2).
    const active = st.remoteActive;
    const usable = st.credentialsUsable;
    // header status
    let txt = '已就緒', color = 'var(--green)';
    // N-1 (3.2.2): RustDesk still connected but no API session (controller gone) is not "已連線 / 協助中".
    if (active && st.sessionActive) { txt = '已連線'; }
    else if (active) { txt = '遠端連線中'; color = 'var(--amber)'; }
    else if (st.httpError || st.phase === 'error') { txt = '需要處理'; color = 'var(--red)'; }
    else if (st.phase === 'starting') { txt = '準備中'; color = 'var(--amber)'; }
    else if (st.phase === 'offline') { txt = '連線伺服器中'; color = 'var(--amber)'; }
    $('headerStatusText').textContent = txt;
    $('headerStatus').style.color = color;

    // alert
    const alertMsg = st.httpError || ((st.phase === 'error' || st.phase === 'offline') ? st.message : null);
    $('alert').classList.toggle('hidden', !alertMsg);
    $('alert').classList.toggle('info', !st.httpError && st.phase === 'offline');
    $('alertText').textContent = st.httpError
      ? st.httpError + '\n請先關閉佔用這個埠的程式，再按「重試」。客服現在連不上，所以先不顯示 ID 和密碼。'
      : (alertMsg || '');
    $('retryBtn').classList.toggle('hidden', !(st.phase === 'error' || st.httpError));

    // one-time notices that stay until dismissed (none at the moment: since 3.2.4 we never touch the customer's own RustDesk)
    const notes = st.stickyNotices || [];
    $('notices').classList.toggle('hidden', notes.length === 0);
    $('noticesText').textContent = notes.join('\n');

    // ID / password are useless while the staff could not connect with them (port busy, RustDesk failed)
    $('credsBlock').classList.toggle('hidden', !usable);

    // credentials
    $('rdId').textContent = st.idDisplay || '--- --- ---';
    $('password').textContent = showPw ? (st.passwordDisplay || '---- ----') : '•••• ••••';
    $('eye').textContent = showPw ? '隱藏' : '顯示';
    const now = Date.now();
    const left = Math.max(0, st.expiresAt - now);
    if (st.rotatePending) {
      $('countdown').textContent = active ? '連線結束後更新' : '正在更新…';
    } else {
      const s = Math.ceil(left / 1000);
      $('countdown').textContent = pad(Math.floor(s / 3600)) + ':' + pad(Math.floor(s % 3600 / 60)) + ':' + pad(s % 60) + ' 後更新';
    }
    $('progress').style.width = Math.min(100, left / DAY * 100) + '%';
    // 立即更新 (3.3.1): off while somebody is connected — a new password drops the staff at once.
    const busy = !!(active || st.sessionActive);
    $('pwRefresh').disabled = busy || pwCooldown || st.phase === 'starting';
    $('pwRefresh').title = busy ? '連線中不能更新密碼' : '馬上換一組新密碼，舊密碼立刻失效';
    $('nextRefresh').classList.toggle('why', busy);
    $('nextRefresh').textContent = busy
      ? '連線中不能手動更新；按「斷開連線」時會自動換新密碼。'
      : (st.expiresAt ? '下次更新：' + new Date(st.expiresAt).toLocaleString('zh-TW', { hour12: false }) : '');
    if (lastPassword !== null && st.password && st.password !== lastPassword) {
      const pwEl = $('password');
      pwEl.classList.remove('flash');
      void pwEl.offsetWidth;
      pwEl.classList.add('flash');
    }
    if (st.password) lastPassword = st.password;

    // waiting vs connected
    $('waitingPanel').classList.toggle('hidden', active || !usable);
    $('sessionPanel').classList.toggle('hidden', !active);
    if (active) {
      const name = (st.staffName || '').trim();
      const api = st.sessionActive;
      $('avatar').textContent = name.charAt(0) || '客';
      // No API session (controller crashed / lost): the staff name is unknown, keep the line neutral.
      $('staffName').textContent = api && name ? '售後工程師 · ' + name : '遠端連線中';
      $('staffSub').textContent = api ? '遠端協助' : '等待客服重新連上';
      // One story per state: with an API session the staff (and AI) are helping; without one only the RustDesk
      // screen connection is left and the AI has stopped — say exactly that, nothing about 協助中.
      $('requestStatus').textContent = api ? '遠端協助中' : 'AI 已停止';
      $('requestStatus').classList.toggle('idle', !api);
      $('requestTitle').textContent = api ? '客服正在遠端協助你' : '客服的遠端畫面仍連著這台電腦';
      $('requestDescription').textContent = api
        ? '客服和 AI 正在查看並操作這台電腦，你可以隨時斷開連線。'
        : '客服端已經沒有回應，AI 助手已停止。如果不需要繼續協助，請按「斷開連線」。';
      const secs = st.sinceMs ? Math.max(0, Math.floor((now - st.sinceMs) / 1000)) : 0;
      $('sessionTime').textContent = (api ? '已連線 · ' : '遠端畫面連線 · ') + Math.floor(secs / 60) + ' 分 ' + (secs % 60) + ' 秒';
      $('agentLine').classList.toggle('hidden', !st.agentLine);
      $('agentLine').textContent = st.agentLine || '';
    }
    $('serverName').textContent = st.activeName || '內建售後伺服器';
    $('version').textContent = 'v' + st.version;

    if (st.notice && st.notice !== lastNotice) toast(st.notice);
    lastNotice = st.notice;
    if (page === 'settings' && $('formView').classList.contains('hidden')) { renderServers(); renderChecks(); }
    $('restarting').classList.toggle('hidden', !restarting);
    // (3.5.1) a DSH unpack / download finished while a result is shown: check again
    const prep = st.dshPrep ? st.dshPrep.state : 'idle';
    if (lastPrep === 'running' && prep !== 'running' && check) {
      if (checking) recheckAfter = true; else runCheck();
    }
    lastPrep = prep;
  }

  async function refresh() {
    try {
      st = await invoke('ui_state');
      render();
    } catch (e) {
      console.error(e);
    }
  }

  function navigate(p) {
    page = p;
    $('home').classList.toggle('hidden', p !== 'home');
    $('settings').classList.toggle('hidden', p !== 'settings');
    $('homeNav').classList.toggle('hidden', p === 'home');
    $('settingsNav').classList.toggle('hidden', p === 'settings');
    if (p === 'settings') { showForm(false); renderServers(); renderChecks(); }
  }

  // ------------------------------------------------ 設定 → 權限檢查 (3.3.1), since 3.5.1 就緒檢查
  const CHECK_ITEMS = [['admin', '管理員權限'], ['firewall', 'Windows 防火牆'], ['restore', '系統還原'], ['server', '伺服器連線'],
    ['dsh', 'DSH'], ['dshperm', 'DSH 權限']];
  const ICON = {
    ok: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    warn: '<svg viewBox="0 0 24 24"><path d="M12 6v8"/><path d="M12 18.5v.01"/></svg>',
    bad: '<svg viewBox="0 0 24 24"><path d="m7 7 10 10M17 7 7 17"/></svg>',
    na: '<svg viewBox="0 0 24 24"><path d="M7 12h10"/></svg>',
    idle: '<svg viewBox="0 0 24 24"><path d="M7 12h10"/></svg>',
    busy: ''
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let check = null;      // last result {items, checkedAt}
  let checking = false;
  let shown = 0;         // results revealed so far (one by one)
  let elevating = false;
  let checksKey = '';
  let lastPrep = 'idle';  // (3.5.1) st.dshPrep.state at the previous refresh
  let recheckAfter = false;  // a DSH preparation ended during a check: check again after it
  let capturing = false;

  function renderChecks() {
    if (!st) return;
    const busy = !!(st.remoteActive || st.sessionActive);
    const prep = st.dshPrep && st.dshPrep.state === 'running' ? st.dshPrep : null;
    const key = JSON.stringify([check, checking, shown, busy, elevating, restarting, prep, capturing]);
    if (key === checksKey) return;
    checksKey = key;
    const host = $('checks');
    host.replaceChildren();
    CHECK_ITEMS.forEach(([k, name], i) => {
      const found = check && check.items.find((x) => x.key === k);
      let r = checking && (!found || i >= shown) ? { level: 'busy', state: '檢查中…', desc: '' }
        : found || { level: 'idle', state: '未檢查', desc: '' };
      // (3.5.1) DSH being unpacked / downloaded right now: live progress instead of the last result
      if (k === 'dsh' && prep && !(checking && i >= shown)) {
        r = { level: 'busy', state: '準備中', desc: (prep.detail || '準備 DSH') + '，完成後這裡會自動更新。' };
      }
      const row = document.createElement('div');
      row.className = 'chk ' + r.level;
      const ic = document.createElement('span');
      ic.className = 'chk-ic';
      ic.innerHTML = ICON[r.level] || '';
      const body = document.createElement('div');
      body.className = 'chk-body';
      const top = document.createElement('div');
      top.className = 'chk-top';
      const b = document.createElement('b');
      b.textContent = r.name || name;
      const state = document.createElement('span');
      state.className = 'chk-state';
      state.textContent = r.state;
      top.append(b, state);
      body.append(top);
      if (r.desc) {
        const p = document.createElement('p');
        p.textContent = r.desc;
        body.append(p);
      }
      const act = checkAction(r, busy);
      if (act) body.append(act);
      row.append(ic, body);
      host.append(row);
    });
    const done = check && !checking;
    $('permSummary').classList.toggle('hidden', !done);
    if (done) {
      const probs = check.items.filter((x) => x.level === 'bad' || x.level === 'warn');
      const bad = probs.some((x) => x.level === 'bad');
      $('permSummary').className = 'perm-summary ' + (probs.length === 0 ? 'ok' : bad ? 'bad' : 'warn');
      $('permSummaryText').textContent = probs.length === 0 ? '全部正常，客服可以順利遠端協助。' : '有 ' + probs.length + ' 項需要處理，請看下方說明。';
      $('permTime').textContent = '上次檢查 ' + new Date(check.checkedAt).toLocaleTimeString('zh-TW', { hour12: false });
    }
    $('checkBtn').textContent = checking ? '檢查中…' : check ? '重新檢查' : '開始檢查';
    $('checkBtn').disabled = checking || elevating || restarting;
  }

  function checkAction(r, busy) {
    if (!r.action && !r.note) return null;
    const box = document.createElement('div');
    box.className = 'chk-act';
    const note = (text, why) => {
      const n = document.createElement('small');
      n.textContent = text;
      if (why) n.className = 'why';
      box.append(n);
    };
    if (r.action === 'elevate') {
      const btn = document.createElement('button');
      btn.className = 'btn small primary';
      btn.textContent = elevating ? '等待系統詢問…' : '以管理員身分重新啟動';
      btn.disabled = busy || elevating || restarting;
      btn.onclick = elevate;
      box.append(btn);
      if (busy) note('連線中不能重新啟動，請先斷開連線。', true);
      else if (r.note) note(r.note);
      return box;
    }
    if (r.action === 'unpack' || r.action === 'download') {
      const running = !!(st.dshPrep && st.dshPrep.state === 'running');
      const btn = document.createElement('button');
      btn.className = 'btn small primary';
      btn.textContent = r.action === 'unpack' ? '重新解壓' : '重新下載';
      btn.disabled = busy || running || checking;
      btn.onclick = async () => {
        try {
          await invoke('prepare_dsh');
          lastPrep = 'running';  // re-check when it ends, even if it ends before the next refresh
          toast(r.action === 'unpack' ? '正在重新解壓 DSH…' : '正在重新下載 DSH…');
          await refresh();
        } catch (e) { toast(String(e)); }
      };
      box.append(btn);
      if (busy) note('連線中不能重新準備，請先斷開連線。', true);
      else if (r.note) note(r.note);
      return box;
    }
    if (r.action === 'capture') {
      const btn = document.createElement('button');
      btn.className = 'btn small primary';
      btn.textContent = capturing ? '開啟中…' : '開啟畫面擷取服務';
      btn.disabled = capturing || checking;
      btn.onclick = async () => {
        if (capturing) return;
        capturing = true;
        renderChecks();
        try {
          const res = await invoke('enable_capture_service');
          toast(res === 'ok' ? '已開啟畫面擷取服務' : '已開啟，登出再登入 Windows 後生效');
        } catch (e) { toast(String(e)); }
        finally {
          capturing = false;
          runCheck();
        }
      };
      box.append(btn);
      if (r.note) note(r.note);
      return box;
    }
    if (r.action === 'sysprot') {
      const btn = document.createElement('button');
      btn.className = 'btn small';
      btn.textContent = '開啟「系統保護」設定';
      btn.onclick = async () => {
        try {
          await invoke('open_system_protection');
          toast('已打開 Windows「系統保護」視窗，設定好後請再檢查一次');
        } catch (e) { toast(String(e)); }
      };
      box.append(btn);
    } else if (r.action === 'retry') {
      const btn = document.createElement('button');
      btn.className = 'btn small';
      btn.textContent = '重試';
      btn.disabled = checking || retrying;
      btn.textContent = retrying ? '重新連線中…' : '重試';
      btn.onclick = retryServer;
      box.append(btn);
    }
    if (r.note) note(r.note);
    return box;
  }

  async function runCheck() {
    if (checking) return;
    checking = true;
    shown = 0;
    check = null;
    renderChecks();
    try {
      const res = await invoke('check_permissions');
      check = res;
      for (let i = 1; i <= res.items.length; i++) {
        shown = i;
        renderChecks();
        await sleep(140);
      }
    } catch (e) {
      toast(String(e));
    } finally {
      checking = false;
      renderChecks();
      if (recheckAfter) { recheckAfter = false; runCheck(); }
    }
  }

  async function elevate() {
    if (elevating) return;
    elevating = true;
    renderChecks();
    try {
      const r = await invoke('elevate_restart');
      if (r === 'restarting') {
        restarting = true;   // this window closes; the elevated copy opens its own
        render();
        return;
      }
      if (r === 'declined') toast('你按了「否」，仍以一般權限執行');
    } catch (e) {
      toast(String(e));
    } finally {
      elevating = false;
      renderChecks();
    }
  }

  let retrying = false;
  async function retryServer() {
    if (retrying) return;
    retrying = true;
    checksKey = '';
    renderChecks();
    try {
      await invoke('retry_rustdesk');
      toast('正在重新連線伺服器…');
      await sleep(1500);
      for (let t = 0; t < 35 && st && st.phase === 'starting'; t++) await sleep(1000);
    } finally {
      retrying = false;
    }
    runCheck();
  }

  let serversKey = '';
  function renderServers() {
    if (!st) return;
    const key = JSON.stringify([st.servers, st.active, st.sessionActive]);
    if (key === serversKey) return;
    serversKey = key;
    const host = $('servers');
    host.replaceChildren();
    for (const s of st.servers) {
      const selected = st.active === s.id;
      const card = document.createElement('div');
      card.className = 'server' + (selected ? ' selected' : '');
      const top = document.createElement('div');
      top.className = 'server-top';
      const name = document.createElement('b');
      name.textContent = s.name;
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = s.builtin ? '內建' : '自訂';
      top.append(name, badge);
      const addr = document.createElement('p');
      addr.textContent = s.host;
      const k = document.createElement('code');
      k.textContent = '公鑰：' + s.key.slice(0, 15) + '…';
      const actions = document.createElement('div');
      actions.className = 'server-actions';
      const use = document.createElement('button');
      use.className = 'btn small' + (selected ? ' primary' : ' ghost');
      use.textContent = selected ? '✓ 當前使用' : '使用此配置';
      use.disabled = selected;
      use.onclick = async () => {
        try {
          await invoke('use_server', { id: s.id });
          toast('已切換伺服器，正在重新連線…');
          await refresh();
        } catch (e) { toast(String(e)); }
      };
      actions.append(use);
      if (!s.builtin) {
        const del = document.createElement('button');
        del.className = 'btn small ghost';
        del.textContent = '刪除';
        del.onclick = async () => {
          try {
            await invoke('remove_server', { id: s.id });
            toast('已刪除配置');
            await refresh();
          } catch (e) { toast(String(e)); }
        };
        actions.append(del);
      }
      card.append(top, addr, k, actions);
      host.append(card);
    }
  }

  function showForm(show) {
    $('settingsMain').classList.toggle('hidden', show);
    $('formView').classList.toggle('hidden', !show);
    $('formError').textContent = '';
    if (show) $('name').focus();
    serversKey = '';
  }

  $('serverForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('name').value.trim(), host = $('ip').value.trim(), key = $('key').value.trim();
    if (!name || !host || !key) { $('formError').textContent = '請填寫名稱、有效的伺服器 IP / 域名及公鑰。'; return; }
    if (!/^[A-Za-z0-9+/]{43}=$/.test(key)) { $('formError').textContent = '請輸入有效的 32 位元組 Base64 公鑰（44 位，以 = 結尾）。'; return; }
    try {
      await invoke('add_server', { name, host, key });
      $('serverForm').reset();
      showForm(false);
      toast('已新增配置，內建配置已保留');
      await refresh();
      renderServers();
    } catch (err) {
      $('formError').textContent = String(err);
    }
  });

  $('settingsNav').onclick = () => navigate('settings');
  $('homeNav').onclick = () => navigate('home');
  $('addServer').onclick = () => showForm(true);
  $('backServers').onclick = () => showForm(false);
  $('cancelForm').onclick = () => showForm(false);
  $('eye').onclick = () => { showPw = !showPw; render(); };
  $('copyId').onclick = () => st && st.id && copyText(st.id);
  $('copyPw').onclick = () => st && copyText(st.password);
  $('copyAll').onclick = () => st && st.id && copyText('遠端連線 ID：' + st.id + '\n連線密碼：' + st.password);
  $('checkBtn').onclick = () => runCheck();
  $('pwRefresh').onclick = async () => {
    pwCooldown = true;
    render();
    try {
      await invoke('refresh_password');
      toast('密碼已更新，舊密碼已失效');
    } catch (e) {
      toast(String(e));
    } finally {
      setTimeout(() => { pwCooldown = false; render(); }, 1500);
      await refresh();
    }
  };
  $('retryBtn').onclick = async () => { await invoke('retry_rustdesk'); toast('正在重試…'); await refresh(); };
  $('noticesOk').onclick = async () => { await invoke('dismiss_notices'); await refresh(); };
  $('disconnectBtn').onclick = async () => {
    $('disconnectBtn').disabled = true;
    try {
      await invoke('disconnect');
      toast('遠端連線已斷開，密碼已更新');
    } finally {
      setTimeout(() => { $('disconnectBtn').disabled = false; }, 1500);
      await refresh();
    }
  };
  $('modalCancel').onclick = () => $('modal').classList.add('hidden');
  $('modalOk').onclick = () => invoke('exit_app');
  document.addEventListener('contextmenu', (e) => { if (e.target.tagName !== 'INPUT') e.preventDefault(); });

  if (T.event && T.event.listen) {
    T.event.listen('confirm-close', () => $('modal').classList.remove('hidden'));
  }
  refresh();
  setInterval(refresh, 1000);
})();
