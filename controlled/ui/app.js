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
    $('nextRefresh').textContent = st.expiresAt ? '下次更新：' + new Date(st.expiresAt).toLocaleString('zh-TW', { hour12: false }) : '';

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
    if (page === 'settings' && !$('serverList').classList.contains('hidden')) renderServers();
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
    if (p === 'settings') { showForm(false); renderServers(); }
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
    $('serverList').classList.toggle('hidden', show);
    $('formView').classList.toggle('hidden', !show);
    $('addServer').classList.toggle('hidden', show);
    $('backServers').classList.toggle('hidden', !show);
    $('pageTitle').textContent = show ? '新增伺服器' : '連線設定';
    $('settingsHint').textContent = show ? '填寫伺服器地址與公鑰，原有內建配置會保留。' : '預設使用內建伺服器，也可以新增自己的伺服器。';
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
