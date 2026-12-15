'use strict';
// One customer tab = one Connection (contract §4). Owns: the tunnel port, the /__as/v1 session,
// 5 s status polling, the embedded RustDesk remote window and the agent's WebContentsView (OpenCode or, 3.5.0, DSH).
// The agent kind is chosen once per connect (spec 3.5.0 §5.2) and stays until the next connect.

const { EventEmitter } = require('events');
const netSock = require('net');
const { WebContentsView, BrowserWindow, session: electronSession, shell } = require('electron');
const { call, findFreePort } = require('./net');
const rdConfig = require('./rustdesk/config');
const { apiError, hwinfoError } = require('./errors');
const { uploadHwinfo } = require('./hwinfo');
const A = require('../shared/agents');
const DSH = require('./dsh');

const STEPS = ['建立 Agent 通道（RustDesk 隧道）', '開始遠端協助', '開啟遠端畫面', '送出模型 API 與設定'];
// 3.5.0: a fifth step names what the customer PC does next (download / unpack / start the agent, spec §5.2).
function stepsFor(kind, installed) { return STEPS.concat(A.agentStep(kind, installed)); }
const PORT_BASE = 47400;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Promise.race with a timer that is cleared once p settles (a 30 s timer must not outlive the answer).
function within(p, ms, onTimeout) {
  let t;
  return Promise.race([p, new Promise(r => { t = setTimeout(() => r(onTimeout), ms); })]).finally(() => clearTimeout(t));
}
// Log / UI text never carries DSH's startup token (fallback pair path "/?token=…": a failed load names its URL).
const noToken = s => String(s == null ? '' : s).replace(/token=[^&\s'"]*/gi, 'token=…');
let partitionSeq = 0;

// ---------- tunnel error classes (BUG-1 / BUG-3) ----------
// refused = nobody listens on the tunnel port (RustDesk closed the forward); reset = the forwarded connection was
// closed under us (tunnel/peer gone, login failed); timeout = nothing came back (login pending, slow network).
function errKind(e) {
  const code = e && e.code;
  if (code === 'ECONNREFUSED') return 'refused';
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || /socket hang up|other side closed|aborted/i.test((e && e.message) || '')) return 'reset';
  if (code === 'ETIMEDOUT' || /timeout|timed out/i.test((e && e.message) || '')) return 'timeout';
  return 'other';
}
const MSG = {
  // RustDesk answers a wrong password by asking for a new one in its (hidden) window and keeping the local TCP connection
  // open without a byte (client.rs handle_login_error → "re-input-password"); other login failures close the connection.
  wrongPassword: '密碼錯誤，或客戶的程式已更換密碼（客戶按過「斷開」會產生新密碼）',
  timeout: '連線逾時：請確認 ID、密碼，以及客戶的程式是否開著',
  silent: '連線中斷：客戶的電腦連續沒有回應',
  gone: '連線中斷：客戶按了「斷開」，或客戶的程式已關閉',
  ended: '這次協助已結束（客戶按了「斷開」，或連線逾時）',
  noWindow: '連線中斷：遠端畫面已關閉（客戶按了「斷開」，或客戶的程式已關閉）'
};
const CONNECT_TIMEOUT_MS = 20000; // BUG-3: a working tunnel answers /info within ~2-3 s
const PROBE_TIMEOUT_MS = 6000;
// DSH resume (spec 3.5.0 §5.2): bound per session-list attempt, 2 attempts. VM 3.5.0 B-1: the list stalled 5–13 s
// while DSH's page loaded and the old 9 s bound dropped the resume silently.
const DSH_RESUME_MS = 30000;
const DSH_RESUME_TRIES = 2;
const HEAL_AFTER_MS = 5000; // N-1: a port-forward window exists but our port is still closed after 5 s → stale tab

// OpenCode switches to its phone layout below 768 CSS px. The agent column is narrower than that, so the OpenCode view gets
// its own zoom: logical width stays ~780 px while the column is wide enough, otherwise it follows the page zoom (BUG-8).
const OC_MIN_CSS = 780;
const OC_MIN_ZOOM = 0.55;
function ocZoom(widthDip, pageZoom) {
  const w = Number(widthDip) || 0;
  if (w >= OC_MIN_CSS) return 1;
  const f = w / OC_MIN_CSS;
  if (f >= OC_MIN_ZOOM) return Math.round(f * 100) / 100;
  return Math.max(0.5, Math.min(1, Number(pageZoom) || 1));
}
// DSH is responsive down to 390 px (research dsh.md Q11): only the app's own page zoom, no phone-layout workaround.
function viewZoom(kind, widthDip, pageZoom) {
  return kind === 'dsh' ? Math.max(0.5, Math.min(1, Number(pageZoom) || 1)) : ocZoom(widthDip, pageZoom);
}
// OpenCode web route of a session: /server/<base64url(server key)>/session/<id>; the server key of a same-origin
// web build is location.origin (+ base path) — packages/app/src/shell/routes/session.ts, runtime/platform/web.ts @ v2.4.3.
function sessionRoute(origin, id) {
  return `/server/${Buffer.from(origin, 'utf8').toString('base64url')}/session/${encodeURIComponent(id)}`;
}

class Connection extends EventEmitter {
  // ctx: { app, store, rustdesk (RustDeskManager|null), direct (dev: port number|null), win (BrowserWindow),
  //        log(fn), agentConfig() → AgentConfig|null, serverConfig() → {host,relay,key}, usedPorts() → number[],
  //        otherTunnels() → [{id,password}], controllerVersion }
  constructor(ctx, { rid, password, name }) {
    super();
    this.ctx = ctx;
    this.rid = rid;
    this.password = password; // memory only (contract §4)
    this.name = name || '';
    this.kind = null; // 'dsh' | 'opencode' — fixed at connect from settings + Info.agents (spec 3.5.0 §5.2)
    this.state = 'connecting'; // connecting | connected | lost | closed | failed
    this.step = 0;
    this.error = null;
    this.port = null;
    this.token = null;
    this.heartbeatMs = 5000;
    this.info = null;
    this.status = null;
    this.statusAt = null;
    this.fails = 0;
    this.noApi = false;
    this.configPushed = false;
    this.configError = null;
    this.remote = { hwnd: 0, state: 'none', error: null }; // none | opening | embedded | separate | failed | dev
    this.view = null;
    this.viewState = 'none'; // none | pairing | loading | ready | failed
    this.viewError = null;
    this.partition = null;
    this.oc = { active: [], pending: 0, probedAt: 0 };
    this.logId = null;
    this.cancelled = false;
    this.updating = null;
    this.layout = null;
    this.popouts = new Set();
    this.hw = null; // our own HWiNFO upload: { st: sending | verifying | done | error, sent, total, error, at, … }
    this.hwUpload = null;
  }

  log(m) { this.ctx.log(`[${this.rid}] ${m}`); }
  // What the connect dialog gets back (3.2.3): a cancelled attempt (dialog 取消 / × / Esc, the tab's 取消連線) is not
  // an error — the dialog just closes.
  result(ok) { return { ok: !!ok, message: ok ? null : this.error, cancelled: !ok && this.cancelled }; }
  changed() { this.emit('changed', this.snapshot()); }

  snapshot() {
    const st = this.status;
    return {
      rid: this.rid, name: this.name, state: this.state, step: this.step, steps: this.steps(), error: this.error, hasPassword: !!this.password,
      kind: this.kind || this.wantedKind(), wanted: this.wantedKind(),
      port: this.port, info: this.info, status: st, statusAt: this.statusAt,
      noApi: this.noApi, configPushed: this.configPushed, configError: this.configError,
      remote: { state: this.remote.state, error: this.remote.error },
      view: { state: this.viewState, error: this.viewError },
      oc: { running: this.oc.active.length > 0, pending: this.oc.pending },
      updating: this.updating,
      hw: this.hwSnapshot()
    };
  }

  wantedKind() { const k = this.ctx.agentKind ? this.ctx.agentKind() : A.DEFAULT_KIND; return A.isKind(k) ? k : A.DEFAULT_KIND; }
  agentName() { return A.nameOf(this.kind || this.wantedKind()); }
  steps() {
    const kind = this.kind || this.wantedKind();
    return stepsFor(kind, this.status ? A.installedVersion(this.status, kind) : undefined);
  }

  async api(method, p, body, timeout) {
    return call(this.port, method, p, { token: this.token, body, timeout });
  }

  // ---------- connect (contract §4) ----------
  async connect() {
    const rd = this.ctx.rustdesk;
    try {
      // 1–4: tunnel
      this.step = 0; this.changed();
      if (this.ctx.direct) {
        this.port = this.ctx.direct(this.rid);
      } else {
        // N-1: windows a crashed controller left behind (start-up cleanup first, then this customer's own leftovers).
        if (this.ctx.leftovers) await this.ctx.leftovers();
        try { await rd.closeLeftovers({ id: this.rid, inUse: h => this.ctx.hwndInUse(h, this) }); } catch (e) { this.log('leftovers: ' + e.message); }
        if (this.cancelled) throw new Error('已取消');
        rdConfig.ensureServer(this.ctx.serverConfig());
        rdConfig.ensureLocalOptions();
        let prefer = null;
        try { prefer = rdConfig.readPeerPort(this.rid); } catch (_) {}
        if (prefer && (prefer < PORT_BASE || prefer > PORT_BASE + 600)) prefer = null;
        this.port = await findFreePort(PORT_BASE, this.ctx.usedPorts(), prefer);
        rdConfig.writePeer(this.rid, this.port, {});
        rd.startJanitor();
        rd.portForward(this.rid, this.password);
      }
      this.log('tunnel port ' + this.port);
      const started = Date.now();
      const deadline = started + (this.ctx.connectTimeoutMs || CONNECT_TIMEOUT_MS);
      const probeMs = this.ctx.probeTimeoutMs || PROBE_TIMEOUT_MS;
      let listener = !!this.ctx.direct; // did RustDesk open the local port at all?
      let hangs = 0, resets = 0;
      let healed = false, waitFrom = started, deadline2 = deadline;
      const healMs = this.ctx.healMs || HEAL_AFTER_MS;
      for (;;) {
        if (this.cancelled) throw new Error('已取消');
        try {
          const r = await call(this.port, 'GET', '/info', { timeout: Math.max(1000, Math.min(probeMs, deadline2 - Date.now())) });
          listener = true;
          if (r.status === 200 && r.json && r.json.product === 'aftersale-controlled') { this.info = r.json; break; }
          resets++; // something answered, but not our program
        } catch (e) {
          const k = errKind(e);
          if (k !== 'refused') listener = true;
          if (k === 'timeout') hangs++; else if (k !== 'refused') resets++;
        }
        // N-1: the port never opened. RustDesk keeps one port-forward window with a tab per customer; a stale tab for
        // this ID (left by a crashed controller, or the mapping of an earlier port) swallows `--port-forward` and the new
        // port is never opened. Close the shared window once and re-open every tunnel, ours included.
        // Only when that window exists: no window at all = RustDesk is still starting, or ignored us (UIPI, below).
        if (!listener && !healed && rd && Date.now() - started > healMs && rd.windows('forward', null).length > 0) {
          healed = true;
          this.log('tunnel port not open after ' + healMs + ' ms: re-opening the port-forward window');
          if (this.ctx.holdOthers) this.ctx.holdOthers(this, 15000);
          await rd.closeTunnels([...this.ctx.otherTunnels(this), { id: this.rid, password: this.password }]);
          waitFrom = Date.now();
          deadline2 = Math.max(deadline, waitFrom + 12000);
          continue;
        }
        // RustDesk still did not open the port: typically an elevated RustDesk ignoring our non-elevated command line (UIPI).
        if (!listener && Date.now() - waitFrom > 12000) throw new Error('本機的 RustDesk 沒有建立隧道。如果 RustDesk 以系統管理員身分執行，請以相同權限開啟控制中心，或結束 RustDesk 後再試。');
        if (Date.now() >= deadline2) throw new Error(hangs > 0 && resets === 0 ? MSG.wrongPassword : MSG.timeout);
        await sleep(1000);
      }
      if (this.info.machineName && !this.name) this.name = this.info.machineName;
      // 3.5.0: the staff's default agent if this controlled program offers it, else OpenCode (older programs).
      this.kind = A.pickKind(this.wantedKind(), this.info.agents);
      this.log(`agent ${this.kind}${Array.isArray(this.info.agents) ? '' : ' (controlled program without Info.agents)'}`);

      // 5: session
      this.step = 1; this.changed();
      // controllerId (3.2.2): the controlled side lets the same controller replace its own live session at once
      // (reconnect after a crash or a lost tunnel, PRD 2.3) instead of answering 409 busy for up to 20 s.
      // agent + agentVersion (3.5.0, §1.2): the prefetch downloads only that agent's components.
      const r = await call(this.port, 'POST', '/session/open', { body: { staffName: this.ctx.staffName(), controllerVersion: this.ctx.controllerVersion, controllerId: this.ctx.controllerId ? this.ctx.controllerId() : undefined, agent: this.kind, agentVersion: this.ctx.targetVersion ? this.ctx.targetVersion(this.kind) : undefined }, timeout: 10000 });
      if (r.json && r.json.resumed) this.log('session: replaced our own previous session');
      if (r.status !== 200 || !r.json || !r.json.token) throw new Error(apiError(r, '開始遠端協助', this.agentName()));
      this.token = r.json.token;
      this.heartbeatMs = Math.min(Math.max(Number(r.json.heartbeatMs) || 5000, 2000), 10000);
      this.state = 'connected';
      this.logId = this.ctx.store.logConnectionStart(this.rid);
      this.startPolling();
      this.startWatch();

      // 6: remote screen (do not fail the whole connection when only the window is missing)
      this.step = 2; this.changed();
      this.openRemote();

      // 7: model API + settings
      this.step = 3; this.changed();
      await this.pushConfig();
      this.step = 4; this.changed();
      return true;
    } catch (e) {
      this.log('connect failed: ' + e.message);
      if (this.cancelled) return false; // disconnect() already cleaned up
      this.error = e.message;
      const wasConnected = this.state === 'connected';
      await this.teardown({ closeSession: wasConnected });
      this.state = 'failed';
      this.changed();
      return false;
    }
  }

  async openRemote() {
    const rd = this.ctx.rustdesk;
    if (this.ctx.direct || !rd) { this.remote = { hwnd: 0, state: 'dev', error: null }; this.changed(); return; }
    this.remote = { hwnd: 0, state: 'opening', error: null }; this.changed();
    try {
      rd.connect(this.rid, this.password);
      const w = await rd.waitWindow('remote', this.rid, 45000, () => this.state !== 'connected');
      if (this.state !== 'connected') { if (w) rd.closeRemote(w.hwnd); return; }
      if (!w) throw new Error('遠端畫面視窗沒有出現');
      if (this.ctx.hwndInUse(w.hwnd, this)) throw new Error('RustDesk 把這台電腦的畫面開在另一個分頁的視窗裡。請關閉所有分頁、結束 RustDesk 後再連線。');
      this.remote.hwnd = w.hwnd;
      const mode = this.ctx.embedMode();
      if (mode === 'separate') {
        this.remote.state = 'separate';
      } else {
        rd.attach(w.hwnd, this.ctx.parentHwnd(), mode);
        this.remote.state = 'embedded';
      }
      this.log('remote window ' + w.hwnd + ' ' + this.remote.state);
      this.changed();
      this.ctx.relayout();
    } catch (e) {
      this.remote = { hwnd: 0, state: 'failed', error: e.message };
      this.changed();
    }
  }

  async reopenRemote() {
    if (this.state !== 'connected') return;
    const rd = this.ctx.rustdesk;
    this.reopening = true; // the window watcher must not read our own close as a lost connection
    try {
      if (rd && this.remote.hwnd) await rd.closeRemote(this.remote.hwnd);
      this.remote = { hwnd: 0, state: 'opening', error: null };
      await this.openRemote();
    } finally { this.reopening = false; }
  }

  // ---------- agent config (PRD 2.3) ----------
  async pushConfig() {
    if (this.state !== 'connected') return;
    const cfg = this.ctx.agentConfig(this.kind);
    if (!cfg) { this.noApi = true; this.changed(); return; }
    this.noApi = false;
    try {
      const r = await this.api('PUT', '/agent/config', cfg, 15000);
      if (r.status !== 200) throw new Error(apiError(r, '送出設定', this.agentName()));
      this.configPushed = true; this.configError = null;
      this.destroyView(); // the agent restarts with the new config
    } catch (e) {
      this.configError = e.message;
    }
    this.changed();
  }

  async agentAction(kind) {
    if (this.state !== 'connected') return { ok: false, message: '未連線' };
    try {
      let r;
      if (kind === 'update') {
        // the target version of this tab's own agent (spec 3.5.0 §1.6 / §5.2)
        const version = this.ctx.targetVersion(this.kind);
        r = await this.api('POST', '/agent/update', { version, agent: this.kind }, 15000);
        if (r.status === 200) { this.updating = version; this.destroyView(); }
      } else if (kind === 'start') {
        r = await this.api('POST', '/agent/start', {}, 15000);
      } else if (kind === 'stop') {
        r = await this.api('POST', '/agent/stop', {}, 15000);
        if (r.status === 200) this.destroyView();
      } else if (kind === 'config') {
        await this.pushConfig();
        return { ok: !this.configError, message: this.configError };
      }
      this.changed();
      if (r && r.status === 200) return { ok: true };
      return { ok: false, message: apiError(r, null, this.agentName()) };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  }

  // Progress for the strip while sending (contract §3, Status.tools.hwinfo): the controlled side's received / total
  // (bytes really written on the customer PC) wins over our own count, which only measures what went into the local
  // RustDesk port and can reach 100 % long before the data arrived. 核對 SHA256… once received == total.
  //
  // No mixing of the two sources within one upload (VM 3.4.0 B-2: 35 % local → 26 % when the first received / total
  // arrived): a controlled program that reports received / total (the keys exist in its Status, null when idle — known
  // before the upload starts) is the only source, starting at 0 %; an older one leaves our own count. As a safety net
  // a value below the one already shown keeps the shown one (also 核對 SHA256… never falls back to 傳送中).
  hwProgress() {
    const up = this.hw;
    if (!up || (up.st !== 'sending' && up.st !== 'verifying')) return null;
    const h = this.status && this.status.tools && this.status.tools.hwinfo;
    let g;
    if (h && h.state === 'receiving' && Number.isFinite(h.received) && Number.isFinite(h.total) && h.total > 0) {
      const sent = Math.max(0, Math.min(h.received, h.total));
      g = { sent, total: h.total, phase: sent >= h.total ? 'verifying' : 'sending', source: 'controlled' };
    } else if (this.hwRemoteCapable) {
      g = this.hwShown || { sent: 0, total: up.zipSize || up.total || 0, phase: 'sending', source: 'controlled' };
    } else {
      g = { sent: up.sent || 0, total: up.total || 0, phase: up.st, source: 'local' };
    }
    const pct = x => (x.phase === 'verifying' ? 100 : x.total ? Math.floor(x.sent / x.total * 100) : 0);
    if (this.hwShown && pct(g) < pct(this.hwShown)) g = this.hwShown;
    this.hwShown = g;
    return g;
  }

  hwSnapshot() {
    if (!this.hw) return null;
    const progress = this.hwProgress();
    return progress ? { ...this.hw, progress } : { ...this.hw };
  }

  // Status every second while uploading (the 5 s heartbeat is too slow for a progress bar).
  startHwPoll() {
    this.stopHwPoll();
    let busy = false;
    const tick = async () => {
      if (busy || !this.hwUpload || this.state !== 'connected') return;
      busy = true;
      try { await this.refreshStatus(); } finally { busy = false; }
    };
    this.hwPollTimer = setInterval(tick, this.ctx.hwPollMs || 1000);
    setTimeout(tick, 300); // the first received / total as early as possible
  }

  stopHwPoll() {
    if (this.hwPollTimer) clearInterval(this.hwPollTimer);
    this.hwPollTimer = null;
  }

  // ---------- 傳送 HWiNFO (spec 3.4.0 §3.1/§3.2) ----------
  // Streams the zip through the tunnel; the key travels base64-encoded in a header. The truth afterwards is
  // Status.tools.hwinfo; while sending, the strip shows our own byte progress.
  async sendHwinfo() {
    if (this.state !== 'connected' || !this.token) return { ok: false, message: '未連線' };
    if (this.hwUpload) return { ok: false, message: '正在傳送中' };
    if (this.status && !this.status.tools) return { ok: false, message: '客戶的被控端程式版本太舊，不支援傳送 HWiNFO' };
    const f = this.ctx.hwinfoFiles();
    if (!f.ok) return f;
    this.hw = { st: 'sending', sent: f.key.size, total: f.zip.size + f.key.size, zipSize: f.zip.size, started: Date.now() };
    const h0 = this.status && this.status.tools && this.status.tools.hwinfo;
    this.hwRemoteCapable = !!(h0 && 'received' in h0 && 'total' in h0);
    this.hwShown = null;
    this.changed();
    let last = 0;
    let up = null;
    up = uploadHwinfo({
      port: this.port, token: this.token, zipFile: f.zip.file, zipSize: f.zip.size, zipSha256: f.zip.sha256,
      keyFile: f.key.file, keySha256: f.key.sha256, dest: f.dest, cleanup: f.cleanup,
      stallMs: this.ctx.hwStallMs, responseMs: this.ctx.hwResponseMs
    }, p => {
      if (!up || !this.hw || this.hwUpload !== up) return;
      if (p.sent !== this.hw.sent) this.hwMovedAt = Date.now();
      this.hw.sent = p.sent; this.hw.total = p.total;
      const phase = p.phase === 'verifying' ? 'verifying' : 'sending';
      const now = Date.now();
      if (phase !== this.hw.st || now - last > 250) { this.hw.st = phase; last = now; this.changed(); }
    });
    this.hwUpload = up;
    this.hwMovedAt = Date.now();
    this.hwRemoteSeen = null;
    this.startHwPoll();
    this.log(`hwinfo: sending ${f.zip.size} bytes to ${f.dest} (cleanup ${f.cleanup ? 'on' : 'off'})`);
    const r = await up.done;
    this.stopHwPoll();
    if (this.hwUpload !== up) return { ok: false, cancelled: true };
    this.hwUpload = null;
    if (r.aborted) {
      this.log('hwinfo: cancelled');
      this.hw = { st: 'cancelled' }; this.changed();
      return { ok: false, cancelled: true };
    }
    if (r.status === 200 && r.json && r.json.ok !== false) {
      this.log(`hwinfo: ready ${r.json.version || ''} in ${Math.round((Date.now() - this.hw.started) / 1000)} s`);
      this.hw = { st: 'done', at: new Date().toISOString(), version: r.json.version || null, exe: r.json.exe || null, dir: r.json.dir || null };
      this.changed();
      this.refreshStatus();
      return { ok: true, version: r.json.version || null };
    }
    const message = hwinfoError(r);
    this.log('hwinfo: failed ' + (r.status || '') + ' ' + ((r.json && r.json.error) || r.error || ''));
    if (r.status === 401) { this.lost(MSG.ended); return { ok: false, message }; }
    this.hw = { st: 'error', error: message, at: new Date().toISOString() };
    this.changed();
    return { ok: false, message };
  }

  // The controlled side then reports state "error" (傳送中斷) — the strip shows 未傳送 again for our own cancel.
  cancelHwinfo() {
    const up = this.hwUpload;
    if (!up) return { ok: false };
    this.hwUpload = null;
    this.stopHwPoll();
    up.abort();
    this.hw = { st: 'cancelled' };
    this.changed();
    return { ok: true };
  }

  // One extra /status right away (after an upload) instead of waiting for the next heartbeat.
  async refreshStatus() {
    if (this.state !== 'connected') return;
    try {
      const r = await this.api('GET', '/status', undefined, 6000);
      if (this.state === 'connected' && r.status === 200 && r.json) this.onStatus(r.json);
    } catch (_) {}
  }

  // ---------- status polling (heartbeat) ----------
  startPolling() {
    this.stopPolling();
    const tick = async () => {
      if (this.state !== 'connected') return;
      try {
        const r = await this.api('GET', '/status', undefined, 6000);
        if (r.status === 401) {
          // The customer pressed 斷開 (then the password rotates) or our session timed out.
          // Never re-open silently: the customer must see a new request.
          this.lost(MSG.ended);
          return;
        } else if (r.status === 200 && r.json) {
          this.fails = 0;
          this.onStatus(r.json);
        } else {
          throw new Error('status ' + r.status);
        }
      } catch (e) {
        if (this.state !== 'connected') return;
        const k = errKind(e);
        // 3.4.0: a HWiNFO upload can fill a slow relay so that /status times out; bytes still moving prove the
        // tunnel is alive, so such timeouts do not count towards the 3 strikes.
        const busy = k === 'timeout' && this.hwUpload && Date.now() - (this.hwMovedAt || 0) < 15000;
        if (!busy) this.fails++;
        this.log('status failed (' + this.fails + ', ' + k + (busy ? ', upload running' : '') + '): ' + e.message);
        // Refused / reset = the tunnel port or the forwarded connection was closed: the customer pressed 斷開 or closed
        // the program. Only plain timeouts keep the 3-strikes rule (BUG-1).
        if ((k === 'refused' || k === 'reset') && !this.held()) { this.lost(MSG.gone); return; }
        if (this.fails >= 3) { this.lost(MSG.silent); return; }
        this.changed();
      }
      if (this.state === 'connected') this.pollTimer = setTimeout(tick, this.heartbeatMs);
    };
    this.pollTimer = setTimeout(tick, 200);
  }

  stopPolling() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  // ---------- fast loss detection (BUG-1; PRD 1.3: 斷開 visible within ~1 s) ----------
  // The 5 s /status heartbeat is too slow. Three event-driven signals mark the tab lost at once:
  //  1. the RustDesk remote-desktop window we embedded disappears (RustDesk restarted / closed it);
  //  2. an idle keep-alive connection through the tunnel ("canary") that was answered once gets closed — the tunnel died;
  //     then one /info check (refused / reset / no answer / sessionActive=false) decides whether it was only an idle close;
  //  3. a 1.5 s /info check: refused/reset or sessionActive=false (our session ended on the customer side).
  // Another tab's 斷開 closes RustDesk's shared port-forward window and re-opens our tunnel a second later:
  // refused / reset during that gap is not a lost connection.
  holdLoss(ms) { this.holdUntil = Date.now() + ms; }
  held() { return Date.now() < (this.holdUntil || 0); }

  startWatch() {
    this.stopWatch();
    this.goneCount = 0;
    this.watchTimer = setInterval(() => this.watchTick(), this.ctx.watchMs || 400);
    this.infoAt = Date.now();
    this.openCanary();
  }

  stopWatch() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    this.closeCanary();
    if (this.canaryRetry) clearTimeout(this.canaryRetry);
    this.canaryRetry = null;
  }

  watchTick() {
    if (this.state !== 'connected') return;
    const rd = this.ctx.rustdesk;
    if (rd && this.remote.hwnd && this.remote.state === 'embedded' && !this.reopening && typeof rd.windowAlive === 'function') {
      if (rd.windowAlive(this.remote.hwnd)) this.goneCount = 0;
      else if (++this.goneCount >= 2) { this.log('remote window disappeared'); this.lost(MSG.noWindow); return; }
    }
    if (!this.infoBusy && Date.now() - this.infoAt >= (this.ctx.infoMs || 1500)) this.infoCheck();
  }

  async infoCheck() {
    this.infoBusy = true;
    try {
      const r = await call(this.port, 'GET', '/info', { timeout: 2500 });
      if (this.state !== 'connected') return;
      if (r.status === 200 && r.json && r.json.sessionActive === false) { this.log('/info: session no longer active'); this.lost(MSG.ended); return; }
    } catch (e) {
      if (this.state !== 'connected') return;
      const k = errKind(e);
      if ((k === 'refused' || k === 'reset') && !this.held()) { this.log('/info ' + k); this.lost(MSG.gone); return; }
    } finally {
      this.infoBusy = false;
      this.infoAt = Date.now();
    }
  }

  openCanary() {
    if (this.canary || this.state !== 'connected' || !this.port) return;
    const c = { alive: false, s: netSock.connect({ host: '127.0.0.1', port: this.port }) };
    this.canary = c;
    c.s.on('connect', () => c.s.write(`GET /__as/v1/info HTTP/1.1\r\nHost: 127.0.0.1:${this.port}\r\nAccept: application/json\r\nConnection: keep-alive\r\n\r\n`));
    c.s.on('data', () => { c.alive = true; });
    c.s.on('error', () => {});
    c.s.on('close', () => {
      if (this.canary !== c) return;
      this.canary = null;
      this.onCanaryClosed(c.alive);
    });
  }

  closeCanary() {
    const c = this.canary;
    this.canary = null;
    if (c) { try { c.s.destroy(); } catch (_) {} }
  }

  async onCanaryClosed(wasAlive) {
    if (this.state !== 'connected') return;
    if (!wasAlive || this.held()) { // never answered (login pending, or refused): try again later; /status and /info judge the connection
      this.canaryRetry = setTimeout(() => this.openCanary(), 3000);
      return;
    }
    // The tunnel carried an answer and has now closed: either the tunnel died or the server closed an idle keep-alive.
    for (let i = 0; i < 2; i++) {
      try {
        const r = await call(this.port, 'GET', '/info', { timeout: this.ctx.verifyMs || 2500 });
        if (this.state !== 'connected') return;
        if (r.status === 200 && r.json && r.json.sessionActive === false) { this.lost(MSG.ended); return; }
        if (r.status === 200) { this.openCanary(); return; } // only an idle close
      } catch (e) {
        if (this.state !== 'connected') return;
        const k = errKind(e);
        if (k === 'refused' || k === 'reset') break;
      }
    }
    this.log('tunnel closed and /info does not answer');
    this.lost(MSG.gone);
  }

  onStatus(st) {
    const prev = this.status;
    this.status = st;
    this.statusAt = Date.now();
    // Our 'done' / 'error' marker gives way to the controlled side's own report once it has one.
    const h = st && st.tools && st.tools.hwinfo;
    if (this.hwUpload && h && h.state === 'receiving' && Number.isFinite(h.received) && h.received !== this.hwRemoteSeen) { this.hwRemoteSeen = h.received; this.hwMovedAt = Date.now(); }
    // A failed re-send keeps 'error' (shown on the strip under 已就緒) until the next successful send or the session
    // ends (VM 3.4.0 O-3); a cancel marker gives way to a ready install.
    if (this.hw && !this.hwUpload && h && ((this.hw.st === 'done' && h.state !== 'receiving' && h.state !== 'none') || (this.hw.st === 'cancelled' && h.state === 'ready'))) this.hw = null;
    const a = st.agent || {};
    if (this.updating && a.version === this.updating && a.state === 'running') this.updating = null;
    if (this.updating && a.state === 'error') this.updating = null;
    if (a.state === 'running') {
      if (this.viewState === 'none' || this.viewState === 'failed') this.openView();
    } else if (prev && prev.agent && prev.agent.state === 'running' && this.view) {
      this.destroyView();
    }
    this.ctx.onStatus(this);
    this.changed();
  }

  // ---------- agent web UI (OpenCode: research/opencode.md "在 Electron 裡嵌入"; DSH: research/dsh.md Q1, Q11) ----------
  async openView() {
    if (this.viewState === 'pairing' || this.viewState === 'loading') return;
    this.viewState = 'pairing'; this.viewError = null; this.changed();
    let view = null;
    try {
      const r = await this.api('POST', '/agent/pair', {}, 15000);
      if (r.status !== 200 || !r.json || !r.json.path) throw new Error(apiError(r, 'Agent 介面配對'));
      if (this.state !== 'connected') return;
      if (this.kind === 'dsh') {
        // §1.5: {path:"/", cookie} — the controlled side exchanged DSH's startup token itself (the token never leaves
        // the customer PC) — or the fallback {path:"/?token=…"} (DSH answers 303 + Set-Cookie for this port).
        const plan = DSH.pairPlan(r.json);
        view = this.createView();
        if (plan.cookie) await electronSession.fromPartition(this.partition).cookies.set(DSH.cookieDetails(this.origin(), plan.cookie));
        this.viewState = 'loading'; this.changed();
        // PRD 2.3: continue in the last conversation after a reconnect
        if (plan.cookie) {
          const id = await this.pickDshSession(view, plan.resumeSince); // on our light stub page: DSH loads once
          if (this.view !== view) return;
          await this.loadDsh(view, plan.path);
          if (id) this.log('dsh resume: reopened ' + id);
        } else {
          await this.loadDsh(view, plan.path); // the cookie only exists after this load (DSH's 303)
          await this.resumeDsh(view, plan.resumeSince);
        }
        // the stub page / the first DSH load must not be reachable with Back (or DSH's own history.back())
        if (this.view === view) { try { view.webContents.navigationHistory.clear(); } catch (_) {} }
      } else {
        view = this.createView();
        try { await electronSession.fromPartition(this.partition).cookies.set({ url: this.origin(), name: 'oc_locale', value: 'zht', expirationDate: Math.floor(Date.now() / 1000) + 86400 }); } catch (_) {}
        this.viewState = 'loading'; this.changed();
        await this.view.webContents.loadURL(`http://127.0.0.1:${this.port}${r.json.path}`);
        await this.openSession(); // BUG-9: land in a session with the input box, not on OpenCode's home page
      }
      if (!this.view || this.view !== view) return; // destroyed meanwhile (config pushed again, lost, 斷開)
      this.viewState = 'ready'; this.changed();
      this.ctx.relayout();
      this.startProbe();
    } catch (e) {
      this.log('view: ' + noToken(e.message));
      if (view && this.view !== view) return; // destroyed / replaced meanwhile: leave the current view alone
      this.destroyView();
      this.viewState = 'failed'; this.viewError = noToken(e.message);
      this.changed();
    }
  }

  // OpenCode's home page has no input box (staff would have to click ＋ → 新增工作階段). Through the page's own cookie:
  // reuse the newest root session (a reload keeps the conversation) or create one (`POST /api/session`, defaults to the
  // server's working directory), then load its route. Any failure leaves the home page as it was.
  async openSession() {
    const wc = this.view && this.view.webContents;
    if (!wc) return false;
    const js = `(async () => {
      const j = async (u, o) => { try { const r = await fetch(u, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, o || {})); return r.ok ? await r.json() : null; } catch (e) { return null; } };
      const l = await j('/api/session?limit=1&order=desc&parentID=null&archived=false');
      let id = l && Array.isArray(l.data) && l.data[0] && l.data[0].id;
      if (!id) { const c = await j('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); id = c && c.data && c.data.id; }
      return typeof id === 'string' ? id : null;
    })()`;
    try {
      const id = await Promise.race([wc.executeJavaScript(js, true), sleep(8000).then(() => null)]);
      if (!id || !this.view || this.view.webContents !== wc) { this.log('no session to open: ' + id); return false; }
      await wc.loadURL(this.origin() + sessionRoute(this.origin(), id));
      this.log('opened session ' + id);
      return true;
    } catch (e) {
      this.log('open session: ' + e.message);
      return false;
    }
  }

  // DSH keeps no URL route; the session it opens is localStorage['dsh.sessions.current'] (research dsh.md Q1), empty in
  // a fresh partition — DSH would open a new blank session. Its page is heavy (VM 3.5.0 O-2: 15–20 s per load), so the
  // session is chosen before DSH's front end ever runs: load our own light page of the same origin (DSH.STUB_PATH —
  // same localStorage; a same-origin fetch carries DSH's cookie set just before), list there, write the key; the
  // caller then loads DSH's page once. Hidden behind the loading overlay (viewState 'loading': no probe / cancel).
  // → session id written to localStorage | null (nothing to reopen, or it failed: DSH opens its own new session).
  async pickDshSession(view, since) {
    try {
      await view.webContents.loadURL(this.origin() + DSH.STUB_PATH);
    } catch (e) {
      if (this.view === view) this.log('dsh resume: failed (stub page: ' + noToken(e.message).slice(0, 160) + ')');
      return null;
    }
    return this.chooseDshSession(view, since, 0);
  }

  // Fallback pair shape {path:"/?token=…"}: the cookie only exists once DSH's page has loaded, so the old order stays —
  // wait (≤ dshSettleMs) for DSH's front end to settle on its own session, list, write the key and reload once.
  async resumeDsh(view, since) {
    const id = await this.chooseDshSession(view, since, this.ctx.dshSettleMs != null ? this.ctx.dshSettleMs : 3000);
    if (!id || this.view !== view) return false;
    try {
      await view.webContents.loadURL(this.origin() + '/');
      this.log('dsh resume: reopened ' + id);
      return true;
    } catch (e) {
      this.log('dsh resume: failed (reload: ' + noToken(e.message).slice(0, 160) + ')');
      return false;
    }
  }

  // session/list in the page (≤ DSH_RESUME_MS per attempt, one retry), pick (pickResume + resumeSince), write the key.
  // Logs "dsh resume: none" / "dsh resume: failed (<reason>)"; the caller logs "reopened" once DSH shows it.
  async chooseDshSession(view, since, settleMs) {
    const wc = view.webContents;
    const ms = this.ctx.dshResumeMs || DSH_RESUME_MS;
    let res = null, why = null;
    for (let i = 0; i < DSH_RESUME_TRIES; i++) {
      if (i) {
        this.log(`dsh resume: try ${i} failed (${why}), retrying`);
        await sleep(this.ctx.dshRetryMs != null ? this.ctx.dshRetryMs : 1000);
      }
      if (this.view !== view) return null;
      try { res = await within(wc.executeJavaScript(DSH.resumeScript(settleMs), true), ms, null); } catch (e) { res = { ok: false, error: e.message }; }
      if (res && res.ok) break;
      why = res ? noToken(res.error || 'no session list').slice(0, 160) : `no answer in ${ms % 1000 ? ms + ' ms' : ms / 1000 + ' s'}`;
      res = null;
      if (/^HTTP 40[13]$/.test(why)) break; // DSH refuses the cookie: a retry cannot help (the page load says so)
    }
    if (this.view !== view) return null;
    if (!res) { this.log(`dsh resume: failed (${why})`); return null; }
    const id = DSH.pickResume(res, since);
    if (!id) { this.log('dsh resume: none' + (since ? ' (resumeSince ' + since + ')' : '')); return null; }
    let set = false;
    try { set = await within(wc.executeJavaScript(DSH.setCurrentScript(id), true), 5000, false); } catch (_) {}
    if (this.view !== view) return null;
    if (!set) { this.log('dsh resume: failed (localStorage)'); return null; }
    return id;
  }

  // DSH answers a missing / wrong cookie with 401 (403: Host/Origin fence) — a page that can never work.
  async loadDsh(view, path) {
    this.navCode = null;
    await view.webContents.loadURL(this.origin() + path);
    if (this.view === view && (this.navCode === 401 || this.navCode === 403)) throw new Error(`Agent 介面配對失敗：客戶電腦上的 DSH 不接受這次登入（${this.navCode}），請按 ↻ 重試`);
  }

  origin() { return `http://127.0.0.1:${this.port}`; }

  createView() {
    this.destroyView();
    this.partition = `oc-${this.rid}-${++partitionSeq}`; // no "persist:" → in-memory only
    const ses = electronSession.fromPartition(this.partition);
    ses.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'clipboard-sanitized-write'));
    ses.setPermissionCheckHandler((wc, perm) => perm === 'clipboard-sanitized-write');
    // OpenCode's workbox service worker breaks later top-level navigations in the same partition
    // (pop-out window, reload → net::ERR_FAILED). It only adds offline caching, so never let it register.
    // DSH has no service worker (research dsh.md Q1).
    if (this.kind !== 'dsh') {
      ses.webRequest.onBeforeRequest((details, cb) => {
        let block = false;
        try { block = new URL(details.url).pathname === '/sw.js'; } catch (_) {}
        cb(block ? { cancel: true } : {});
      });
    }
    const view = new WebContentsView({
      webPreferences: { partition: this.partition, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false }
    });
    view.setBackgroundColor('#0d1219');
    const wc = view.webContents;
    const origin = this.origin();
    wc.setWindowOpenHandler(({ url }) => {
      if (url.startsWith(origin + '/')) this.popout(url);
      else if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => {
      if (!url.startsWith(origin + '/') && url !== origin) { e.preventDefault(); if (/^https?:\/\//i.test(url)) shell.openExternal(url); }
    });
    wc.on('render-process-gone', () => { this.viewState = 'failed'; this.viewError = 'Agent 介面意外關閉'; this.changed(); });
    wc.on('did-navigate', (e, url, code) => { if (this.view && this.view.webContents === wc) this.navCode = code; });
    wc.on('context-menu', (e, params) => this.ctx.contextMenu(wc, params));
    view.setVisible(false);
    this.ctx.win.contentView.addChildView(view);
    this.view = view;
    return view;
  }

  destroyView() {
    this.stopProbe();
    if (this.view) {
      try { this.ctx.win.contentView.removeChildView(this.view); } catch (_) {}
      try { this.view.webContents.close(); } catch (_) {}
      this.view = null;
    }
    for (const w of this.popouts) { try { w.close(); } catch (_) {} }
    this.popouts.clear();
    if (this.partition) {
      const p = this.partition;
      electronSession.fromPartition(p).clearStorageData().catch(() => {});
      this.partition = null;
    }
    if (this.viewState !== 'none') { this.viewState = 'none'; this.oc = { active: [], pending: 0, probedAt: 0 }; }
  }

  reloadView() {
    this.destroyView();
    this.changed();
    if (this.status && this.status.agent && this.status.agent.state === 'running') this.openView();
  }

  popout(url) {
    if (!this.partition) return;
    const w = new BrowserWindow({
      width: 1100, height: 800, title: `Agent — ${this.name || this.rid}`, backgroundColor: '#0d1219', autoHideMenuBar: true,
      webPreferences: { partition: this.partition, contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    const origin = this.origin();
    w.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:\/\//i.test(u) && !u.startsWith(origin)) shell.openExternal(u); return { action: 'deny' }; });
    w.webContents.on('will-navigate', (e, u) => { if (!u.startsWith(origin)) { e.preventDefault(); if (/^https?:\/\//i.test(u)) shell.openExternal(u); } });
    w.on('closed', () => this.popouts.delete(w));
    this.popouts.add(w);
    w.loadURL(url || origin + '/');
  }

  // Agent 執行中 / 待你確認: asked from inside the agent page (same origin, its own cookie). DSH: session/list →
  // running sessions, session/state → pendingInput approval | question (spec 3.5.0 §5.2); same this.oc shape.
  startProbe() {
    this.stopProbe();
    const run = async () => {
      if (!this.view || this.viewState !== 'ready') return;
      if (this.kind === 'dsh') return this.probeResult(await this.inPage(DSH.PROBE, 5000).then(DSH.parseProbe, () => null));
      const js = `(async () => {
        const j = async u => { try { const r = await fetch(u, { credentials: 'same-origin', cache: 'no-store' }); return r.ok ? await r.json() : null; } catch (e) { return null; } };
        const a = await j('/api/session/active');
        const ids = a && a.data && typeof a.data === 'object' ? Object.keys(a.data) : [];
        let pending = 0;
        for (const id of ids) {
          const p = await j('/api/session/' + encodeURIComponent(id) + '/permission');
          if (p && Array.isArray(p.data)) pending += p.data.length;
          const f = await j('/api/session/' + encodeURIComponent(id) + '/form');
          if (f && Array.isArray(f.data)) pending += f.data.length;
        }
        return { ok: !!a, ids, pending };
      })()`;
      try {
        const res = await Promise.race([this.view.webContents.executeJavaScript(js, true), sleep(5000).then(() => null)]);
        this.probeResult(res && res.ok ? { active: res.ids, pending: res.pending } : null);
      } catch (_) {}
    };
    this.probeTimer = setInterval(run, this.ctx.probeMs || 2500);
    run();
  }

  probeResult(p) {
    if (!p || !this.view) return;
    const before = JSON.stringify([this.oc.active, this.oc.pending]);
    this.oc = { active: p.active, pending: p.pending, probedAt: Date.now() };
    if (before !== JSON.stringify([this.oc.active, this.oc.pending])) {
      this.changed();
      if (p.pending > 0) this.ctx.onPending(this);
    }
  }

  // Runs a script in the agent page; resolves null on timeout — and never on our stub page (DSH resume, §5.2).
  inPage(js, ms) {
    const wc = this.view && this.view.webContents;
    if (!wc) return Promise.resolve(null);
    let stub = false;
    try { stub = new URL(wc.getURL()).pathname.startsWith('/__as/'); } catch (_) {}
    if (stub) return Promise.resolve(null);
    return Promise.race([wc.executeJavaScript(js, true), sleep(ms).then(() => null)]);
  }

  stopProbe() {
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = null;
  }

  async interruptAgent() {
    if (!this.view || this.viewState !== 'ready') return { ok: false };
    if (this.kind === 'dsh') {
      try {
        const n = await this.inPage(DSH.CANCEL, 6000); // session/cancel for every running session
        const ok = typeof n === 'number' && n >= 0;
        if (ok) { this.oc.active = []; this.oc.pending = 0; }
        this.changed();
        return { ok, count: ok ? n : -1 };
      } catch (e) { return { ok: false, message: e.message }; }
    }
    const js = `(async () => {
      const r = await fetch('/api/session/active', { credentials: 'same-origin' }); const a = r.ok ? await r.json() : null;
      const ids = a && a.data ? Object.keys(a.data) : [];
      for (const id of ids) { try { await fetch('/api/session/' + encodeURIComponent(id) + '/interrupt', { method: 'POST', credentials: 'same-origin' }); } catch (e) {} }
      return ids.length;
    })()`;
    try {
      const n = await Promise.race([this.view.webContents.executeJavaScript(js, true), sleep(6000).then(() => -1)]);
      this.oc.active = [];
      this.changed();
      return { ok: n >= 0, count: n };
    } catch (e) { return { ok: false, message: e.message }; }
  }

  // ---------- native placement ----------
  applyLayout(l) {
    this.layout = l;
    const active = l && l.page === 'work' && l.activeRid === this.rid && !l.overlay;
    // Agent view
    if (this.view) {
      const r = active && !l.popover && !l.big && l.agentRect && this.viewState === 'ready' ? l.agentRect : null;
      if (r) {
        this.view.setBounds(r); this.view.setVisible(true);
        this.zoomView(viewZoom(this.kind, r.width, l.zoom));
      } else this.view.setVisible(false);
    }
    // RustDesk window
    const rd = this.ctx.rustdesk;
    if (rd && this.remote.hwnd && this.remote.state === 'embedded') {
      const css = active ? (l.big ? l.bigRect : l.remoteRect) : null;
      if (css) rd.place(this.remote.hwnd, this.ctx.toPhysical(css), { interactive: !!l.big });
      else rd.hideEmbedded(this.remote.hwnd);
    }
  }

  zoomView(f) {
    const wc = this.view && this.view.webContents;
    if (!wc || typeof wc.setZoomFactor !== 'function') return;
    try { if (Math.abs((wc.getZoomFactor ? wc.getZoomFactor() : 1) - f) > 0.005) wc.setZoomFactor(f); } catch (_) {}
  }

  focusRemote() {
    const rd = this.ctx.rustdesk;
    if (rd && this.remote.hwnd) rd.focus(this.remote.hwnd);
  }

  fileTransfer() {
    if (this.state !== 'connected') return { ok: false, message: '未連線' };
    if (this.ctx.direct || !this.ctx.rustdesk) return { ok: false, message: '開發模式沒有 RustDesk' };
    this.ctx.rustdesk.fileTransfer(this.rid, this.password);
    return { ok: true };
  }

  // ---------- disconnect / lost ----------
  async teardown({ closeSession }) {
    this.stopHwPoll();
    if (this.hwUpload) { const up = this.hwUpload; this.hwUpload = null; up.abort(); }
    this.hw = null;
    this.stopPolling();
    this.stopWatch();
    this.destroyView();
    if (closeSession && this.token) {
      try { await this.api('POST', '/session/close', {}, 2500); } catch (_) {}
    }
    this.token = null;
    const rd = this.ctx.rustdesk;
    if (rd && !this.ctx.direct) {
      if (this.remote.hwnd) await rd.closeRemote(this.remote.hwnd);
      try { await rd.closeFileTransfer(this.rid); } catch (_) {}
      if (this.ctx.holdOthers) this.ctx.holdOthers(this, 15000);
      await rd.closeTunnels(this.ctx.otherTunnels(this));
    }
    this.remote = { hwnd: 0, state: 'none', error: null };
    if (this.logId) { this.ctx.store.logConnectionEnd(this.logId); this.logId = null; }
    this.ctx.relayout();
  }

  async lost(reason) {
    if (this.state !== 'connected') return;
    this.state = 'lost';
    this.error = reason || '連線中斷';
    this.changed();
    await this.teardown({ closeSession: false });
    this.changed();
  }

  async disconnect() {
    this.cancelled = true;
    const was = this.state;
    this.state = 'closed';
    this.changed();
    await this.teardown({ closeSession: was === 'connected' });
    this.changed();
  }
}

module.exports = { Connection, STEPS, stepsFor, errKind, MSG, ocZoom, viewZoom, sessionRoute };
