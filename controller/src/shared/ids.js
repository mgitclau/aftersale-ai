'use strict';
// RustDesk connection ID + password rules (PRD 3.1, contract §4 step 1).
// Shared by the main process, the renderer (loaded as a plain script) and the tests.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AsIds = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // Spaces are always ignored; dashes only when the rest is all digits
  // (people often read numeric IDs as "857-392-614").
  function normId(v) {
    const s = String(v == null ? '' : v).replace(/\s+/g, '');
    if (/^[\d-]+$/.test(s)) return s.replace(/-/g, '');
    return s;
  }

  // Numeric IDs: groups of 3 from the right ("1 302 557 482"). Custom IDs unchanged.
  function fmtId(v) {
    const s = normId(v);
    return /^\d+$/.test(s) ? s.replace(/\B(?=(\d{3})+(?!\d))/g, ' ') : s;
  }

  // Formatting while typing: keep only characters that can be part of an ID.
  function fmtIdInput(v) {
    const s = String(v == null ? '' : v);
    const kept = s.replace(/[^A-Za-z0-9_\-\s]/g, '');
    const n = normId(kept);
    return /^\d+$/.test(n) ? fmtId(n) : kept.replace(/\s+/g, '');
  }

  // 9+ digit numeric IDs (RustDesk uses 9, or 10 after an ID clash; we cap at 16),
  // or a 6–16 character custom ID (RustDesk: starts with a letter; letters, digits, _ and -).
  function isValidId(v) {
    const s = normId(v);
    if (/^\d+$/.test(s)) return s.length >= 9 && s.length <= 16;
    return /^[A-Za-z][A-Za-z0-9_-]{5,15}$/.test(s);
  }

  // Our controlled program always generates an 8-digit numeric password.
  function isValidPassword(v) {
    return /^\d{8}$/.test(String(v == null ? '' : v).replace(/\s+/g, ''));
  }
  function normPassword(v) {
    return String(v == null ? '' : v).replace(/\s+/g, '');
  }

  const MSG = {
    badId: '請輸入客戶畫面上的連線 ID：9 位以上的數字，或客戶自訂的英數 ID（6～16 位）。',
    badPassword: '請輸入客戶畫面上的 8 位數字密碼。'
  };

  return { normId, fmtId, fmtIdInput, isValidId, isValidPassword, normPassword, MSG };
});
