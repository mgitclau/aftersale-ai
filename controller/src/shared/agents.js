'use strict';
// Agent software (spec 3.5.0): the controlled end runs one of two fixed pairs, never mixed —
//   dsh      = DeepSeek Harness + its own Computer Use (default),
//   opencode = OpenCode + Windows-MCP (as 3.4.0).
// Shared by the main process, the renderer (loaded as a plain script) and the tests. Pure functions only.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AsAgents = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const KINDS = ['dsh', 'opencode'];
  const DEFAULT_KIND = 'dsh';
  // Facts shown in 系統設定 (Demo v8 agentBoxHTML) and the connect steps (spec §5.2).
  const AGENTS = {
    dsh: { name: 'DSH', fullName: 'DSH（DeepSeek Harness）', download: '約 180 MB', screen: 'DSH 內建 Computer Use' },
    opencode: { name: 'OpenCode', fullName: 'OpenCode', download: '約 130 MB', screen: 'Windows-MCP' }
  };

  function isKind(k) { return KINDS.includes(k); }
  function nameOf(k) { return (AGENTS[k] || AGENTS.opencode).name; }

  // Versions like "2.4.3" and "0.3.0-rc.2": numeric core first, a pre-release sorts before its release,
  // pre-release parts compare numerically when both are numbers (rc.2 < rc.10).
  function cmpVer(a, b) {
    const split = v => { const s = String(v == null ? '' : v).trim().replace(/^v/i, ''); const i = s.indexOf('-'); return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)]; };
    const [ca, pa] = split(a), [cb, pb] = split(b);
    const x = ca.split('.').map(n => parseInt(n, 10) || 0), y = cb.split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(3, x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
    if (pa === pb) return 0;
    if (!pa) return 1;
    if (!pb) return -1;
    const ra = pa.split('.'), rb = pb.split('.');
    for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
      if (ra[i] === undefined) return -1;
      if (rb[i] === undefined) return 1;
      const na = /^\d+$/.test(ra[i]), nb = /^\d+$/.test(rb[i]);
      if (na && nb) { const d = Number(ra[i]) - Number(rb[i]); if (d) return d; } else if (na !== nb) return na ? -1 : 1;
      else if (ra[i] !== rb[i]) return ra[i] < rb[i] ? -1 : 1;
    }
    return 0;
  }

  // Spec §5.2: kind = the staff's default if the controlled end lists it in Info.agents, else OpenCode
  // (Info.agents absent = a controlled program older than 3.5.0 = OpenCode only).
  function pickKind(wanted, agents) {
    const w = isKind(wanted) ? wanted : DEFAULT_KIND;
    const list = Array.isArray(agents) ? agents : ['opencode'];
    return list.includes(w) ? w : 'opencode';
  }

  // Why a tab runs OpenCode although the default is DSH: null | 'old' (no Info.agents) | 'unsupported'.
  function fallbackReason(wanted, agents) {
    if (wanted !== 'dsh') return null;
    if (!Array.isArray(agents)) return 'old';
    return agents.includes('dsh') ? null : 'unsupported';
  }
  const FALLBACK_TEXT = {
    old: '客戶程式是舊版，不支援 DSH，這台使用 OpenCode',
    unsupported: '客戶程式不支援 DSH，這台使用 OpenCode'
  };

  // Installed version of the tab's own agent: Status.components.<kind>, else Status.agent.version when that is the
  // same kind (3.4.0 controlled programs report no agent.kind = OpenCode).
  function installedVersion(status, kind) {
    const st = status || {};
    const c = st.components || {};
    if (typeof c[kind] === 'string' && c[kind]) return c[kind];
    const a = st.agent || {};
    const ak = a.kind || 'opencode';
    return ak === kind && typeof a.version === 'string' && a.version ? a.version : null;
  }

  // Last connect step (spec §5.2). installed: version string | null | undefined. The connect dialog shows it before
  // the first Status arrives (VM 3.5.0 O-1), so "not known to be installed" gets one wording that is true either way;
  // unpacking DSH took 50–86 s in the VM.
  function agentStep(kind, installed) {
    if (installed) return '啟動 Agent';
    return kind === 'dsh' ? '客戶電腦啟動 Agent（第一次要先下載 DSH 約 180 MB、解壓約 1 分鐘）' : '客戶電腦啟動 Agent（第一次要先下載 OpenCode 約 130 MB）';
  }

  // Computer Use warnings from real data (spec §5.3, Demo v8 cuProblem) — DSH tabs only.
  function osBuild(status) {
    const os = status && status.system && status.system.os;
    const m = /^(\d+)/.exec(String((os && os.build) || ''));
    return m ? Number(m[1]) : null;
  }
  function machineArch(status, info) {
    const os = status && status.system && status.system.os;
    const a = String((os && os.arch) || (info && info.arch) || '').toLowerCase();
    return /arm/.test(a) ? 'arm64' : a ? 'x64' : null;
  }
  function cuProblems(status, info) {
    const out = [];
    const b = osBuild(status);
    if (b != null && b > 0 && b < 22000) out.push('Computer Use 官方只支援 Windows 11，這台可能無法操作畫面');
    if (status && status.system && status.system.captureService === 'disabled') out.push('Computer Use 無法使用：這台電腦的「畫面擷取服務」（CaptureService）被停用，請客戶或公司 IT 開啟');
    if (machineArch(status, info) === 'arm64') out.push('Computer Use 官方只支援 x64，ARM 電腦用模擬執行（未實測）');
    return out;
  }

  return { KINDS, DEFAULT_KIND, AGENTS, FALLBACK_TEXT, isKind, nameOf, cmpVer, pickKind, fallbackReason, installedVersion, agentStep, osBuild, machineArch, cuProblems };
});
