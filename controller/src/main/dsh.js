'use strict';
// DSH web UI inside the agent column (spec 3.5.0 §5.2; research dsh.md Q1 "傳輸協議" / "在 Electron 裡嵌入", Q8, Q11).
// The in-page scripts run in the DSH page itself (executeJavaScript): same-origin fetch carries DSH's own HttpOnly
// cookie and a matching Origin, which is what DSH's Host/Origin fence wants. Unary RPC = POST /api/<ns>/<method> with
// {"type":"client-request","rpcId","method","payload":{"args":{<param name>: …}}} → {"type":"server-response",
// "result":{"ok":true,"value":…}}. Verified against DSH 0.3.0-rc.2 on macOS (session/list → {items:[{sessionId,
// updatedAt, running, blank, …}]} newest first; session/state → {cursor, active, running, queue, pendingInput:
// [] | ["approval"] | ["question"] | ["other"]}; session/cancel → {accepted:true}).

const CURRENT_KEY = 'dsh.sessions.current'; // localStorage: {"sessionId":"…"} = the session the UI opens
const COOKIE_MAX_AGE = 2592000; // DSH's own Max-Age (30 days)

// rpc(method, args) → value | null (any failure; rpcErr = why: "HTTP 401", "RPC <code>", "fetch failed");
// list() → summary items | null.
const RPC = `let rpcErr = null;
  const rpc = async (method, args) => {
    try {
      const r = await fetch('/api/' + method, { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'as-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), method, payload: { args } }) });
      if (!r.ok) { rpcErr = 'HTTP ' + r.status; return null; }
      const j = await r.json();
      if (j && j.result && j.result.ok) return j.result.value;
      rpcErr = 'RPC ' + String((j && j.result && j.result.error && j.result.error.code) || 'error').slice(0, 60);
      return null;
    } catch (e) { rpcErr = 'fetch failed'; return null; }
  };
  const list = async () => {
    const v = await rpc('session/list', { _request: {} });
    if (!v || !Array.isArray(v.items)) return null;
    return v.items.filter(s => s && typeof s.sessionId === 'string').map(s => ({ sessionId: s.sessionId, updatedAt: Number(s.updatedAt) || 0, running: s.running === true, blank: s.blank === true }));
  };`;

// Same-origin page of our own API (contract §3: unauthenticated, cheap JSON, never proxied to DSH, never 401/403/503)
// on which the session to reopen is chosen before DSH's heavy front end loads (spec 3.5.0 §5.2 resume). Its origin
// is DSH's origin, so it shares localStorage, and a same-origin fetch from it carries DSH's cookie and Origin.
const STUB_PATH = '/__as/v1/info';

// Report the sessions → { ok, items, current, error }. waitMs = 0 on the stub page (no DSH front end there). After a
// load of DSH's page (fallback pair path): first wait (≤ waitMs) until DSH's front end has settled on its own session
// (on an empty localStorage it runs workspace/initializeDefault + session/create and stores the new id).
function resumeScript(waitMs) {
  return `(async () => {
  ${RPC}
  const cur = () => { try { const v = JSON.parse(localStorage.getItem(${JSON.stringify(CURRENT_KEY)}) || 'null'); return v && typeof v.sessionId === 'string' ? v.sessionId : null; } catch (e) { return null; } };
  const end = Date.now() + ${Math.max(0, Number(waitMs) || 0)};
  while (!cur() && Date.now() < end) await new Promise(r => setTimeout(r, 150));
  const items = await list();
  return { ok: !!items, items: items || [], current: cur(), error: items ? null : rpcErr || 'no session list' };
})()`;
}

function setCurrentScript(sessionId) {
  return `(() => { try { localStorage.setItem(${JSON.stringify(CURRENT_KEY)}, ${JSON.stringify(JSON.stringify({ sessionId }))}); return true; } catch (e) { return false; } })()`;
}

// Agent 執行中 / 待你確認, every 2.5 s. session/list returns every session with its projections (~1.4 KB each) and
// DSH_HOME keeps the history between connections, so the full list is asked at most every LIST_EVERY_MS; in between
// only session/state of the sessions last seen running plus the one the UI shows (localStorage) — through the tunnel
// that is a few hundred bytes. State lives on the page (globalThis.__asProbe); a failed state call forces a list.
const LIST_EVERY_MS = 15000;
const PROBE = `(async () => {
  ${RPC}
  const g = globalThis.__asProbe || (globalThis.__asProbe = { at: 0, ids: [] });
  const pending = {};
  if (!g.at || Date.now() - g.at >= ${LIST_EVERY_MS}) {
    const items = await list();
    if (!items) { g.at = 0; return { ok: false }; }
    g.at = Date.now();
    for (const s of items) if (s.running) { const st = await rpc('session/state', { request: { sessionId: s.sessionId } }); pending[s.sessionId] = st && Array.isArray(st.pendingInput) ? st.pendingInput : []; }
    g.ids = items.filter(s => s.running).map(s => s.sessionId);
    return { ok: true, items, pending };
  }
  let cur = null;
  try { const v = JSON.parse(localStorage.getItem(${JSON.stringify(CURRENT_KEY)}) || 'null'); cur = v && typeof v.sessionId === 'string' ? v.sessionId : null; } catch (e) {}
  const ids = Array.from(new Set(g.ids.concat(cur ? [cur] : [])));
  const items = [];
  for (const id of ids) {
    const st = await rpc('session/state', { request: { sessionId: id } });
    if (!st) { g.at = 0; continue; }
    items.push({ sessionId: id, running: st.running === true });
    pending[id] = Array.isArray(st.pendingInput) ? st.pendingInput : [];
  }
  if (ids.length && !items.length) return { ok: false };
  g.ids = items.filter(s => s.running).map(s => s.sessionId);
  return { ok: true, items, pending };
})()`;

// 停止 Agent: session/cancel for every running session → number cancelled, -1 when the list failed.
const CANCEL = `(async () => {
  ${RPC}
  const items = await list();
  if (!items) return -1;
  let n = 0;
  for (const s of items) if (s.running && await rpc('session/cancel', { request: { sessionId: s.sessionId } })) n++;
  return n;
})()`;

// Newest session with content (blank: false) by updatedAt — the one to reopen after a reconnect (PRD 2.3).
// since (pair answer resumeSince, ms epoch; null = no restriction): only a session with updatedAt >= since — the
// controlled side sends it when the rules changed after older sessions were made (DSH keeps a session's rules).
// DSH's updatedAt = max(createdAt, lastPromptAt), ms epoch (dsh-api-session-controller list.js @ 0.3.0-rc.2).
// null = nothing to do (no such session, or DSH already shows it).
function pickResume(res, since) {
  if (!res || !res.ok || !Array.isArray(res.items)) return null;
  const min = typeof since === 'number' && Number.isFinite(since) && since > 0 ? since : 0;
  let best = null;
  for (const s of res.items) {
    if (!s || typeof s.sessionId !== 'string' || s.blank !== false) continue;
    const at = Number(s.updatedAt) || 0;
    if (min && at < min) continue;
    if (!best || at > (Number(best.updatedAt) || 0)) best = s;
  }
  if (!best || best.sessionId === res.current) return null;
  return best.sessionId;
}

// → { active: [ids], pending: n } | null (probe failed). A running session waiting for an approval (danger list
// "ask") or a question (ask_user_question, Computer Use consent cards) counts once.
function parseProbe(res) {
  if (!res || !res.ok || !Array.isArray(res.items)) return null;
  const active = res.items.filter(s => s && s.running === true && typeof s.sessionId === 'string').map(s => s.sessionId);
  let pending = 0;
  for (const id of active) {
    const p = res.pending && res.pending[id];
    if (Array.isArray(p) && (p.includes('approval') || p.includes('question'))) pending++;
  }
  return { active, pending };
}

// POST /agent/pair answer (spec §1.5): {"path":"/","cookie":{"name","value","maxAge"}} — the controlled side
// exchanged DSH's startup token itself — or the fallback {"path":"/?token=<t>"} (DSH answers 303 + Set-Cookie).
// Optional "resumeSince" (ms epoch, see pickResume); anything but a positive number = no restriction.
// → { path, cookie: {name, value, maxAge} | null, resumeSince: number | null }; throws on a malformed answer.
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,200}$/;
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]{1,4096}$/; // RFC 6265 cookie-octet
function pairPlan(j) {
  if (!j || typeof j.path !== 'string' || !j.path.startsWith('/') || j.path.startsWith('//')) throw new Error('配對回應沒有路徑');
  const resumeSince = typeof j.resumeSince === 'number' && Number.isFinite(j.resumeSince) && j.resumeSince > 0 ? Math.floor(j.resumeSince) : null;
  if (j.cookie == null) return { path: j.path, cookie: null, resumeSince };
  const c = j.cookie;
  if (typeof c !== 'object' || !COOKIE_NAME.test(String(c.name || '')) || !COOKIE_VALUE.test(String(c.value || ''))) throw new Error('配對回應的 Cookie 格式不對');
  const age = Number(c.maxAge);
  return { path: j.path, cookie: { name: c.name, value: c.value, maxAge: Number.isFinite(age) && age > 0 ? Math.round(age) : COOKIE_MAX_AGE }, resumeSince };
}

// Electron session.cookies.set() details for the tab's (non-persistent) partition.
function cookieDetails(origin, cookie, now) {
  return {
    url: origin, name: cookie.name, value: cookie.value, path: '/', httpOnly: true, sameSite: 'strict',
    expirationDate: Math.floor((now || Date.now()) / 1000) + (cookie.maxAge || COOKIE_MAX_AGE)
  };
}

module.exports = { CURRENT_KEY, STUB_PATH, RPC, LIST_EVERY_MS, resumeScript, setCurrentScript, PROBE, CANCEL, pickResume, parseProbe, pairPlan, cookieDetails };
