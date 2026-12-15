'use strict';
const AGENT_STATE_TXT = { waiting_config: '等待設定', downloading: '下載中', installing: '安裝中', starting: '啟動中', running: '執行中', stopping: '停止中', stopped: '已停止', error: '錯誤' };

// contract §3 "Implementation notes": {"error":"<code>","message":"…"?} → Traditional Chinese for the UI.
// agentName (3.5.0): the tab's agent (OpenCode | DSH) for messages that name it.
function apiError(r, what, agentName) {
  const j = (r && r.json) || {};
  const code = j.error;
  const base = {
    invalid_json: '被控端無法讀取送出的資料',
    invalid_config: '被控端拒絕這份設定（格式不正確）',
    unknown_version: `被控端程式不認得這個 ${agentName || 'OpenCode'} 版本，請更新客戶的被控端程式`,
    unauthorized: '這次協助已結束（客戶按了斷開，或連線逾時）',
    forbidden: '被控端拒絕：只接受經過 RustDesk 隧道的連線',
    not_found: '客戶的被控端程式版本不相符',
    method_not_allowed: '客戶的被控端程式版本不相符',
    busy: '這台電腦正在接受其他客服的協助，請稍後再試（如果是你剛才的連線中斷，約 20 秒後就能重新連上）',
    agent_not_running: `Agent 沒有在執行${j.state ? '（目前：' + (AGENT_STATE_TXT[j.state] || j.state) + '）' : ''}`,
    no_config: '還沒有送出模型 API 設定',
    body_too_large: '送出的設定太大，被控端拒絕（超過 8 MB）',
    pair_failed: 'Agent 介面配對失敗，請按 ↻ 重試',
    agent_unreachable: 'Agent 沒有回應，請稍後再試'
  }[code];
  const msg = base || `${what || '操作'}失敗（${r ? r.status : '無回應'}${code ? ' ' + code : ''}）`;
  return j.message && base ? `${msg}（${j.message}）` : msg;
}

// PUT /tools/hwinfo (spec 3.4.0 §3.2) → what the 電腦狀態 strip shows.
const HW_ERR = {
  bad_dest: '客戶電腦拒絕這個位置：必須是本機的完整路徑，不能是磁碟根目錄、Windows 或 Program Files。請到系統設定修改',
  bad_key: '客戶電腦讀不懂授權檔，請到系統設定重新選擇 HWiNFO 授權檔',
  bad_request: '控制端送出的資料不完整（缺少 zip 的 SHA256），請到系統設定重新選擇 HWiNFO 官方 zip 後再傳',
  upload_aborted: '傳送中斷：客戶電腦 60 秒沒有收到資料，或連線斷了。收到一半的檔案已刪除，請再傳一次',
  busy: '客戶電腦正在清理上一次的工具，請稍等一下再傳',
  in_use: '客戶電腦上舊的 HWiNFO 還在執行或被佔用，無法更換。請等它結束後再傳一次',
  install_failed: '客戶電腦安裝 HWiNFO 失敗，請再傳一次',
  no_session: '這次協助已結束，請重新連線',
  body_too_large: '檔案太大，客戶電腦拒絕（上限 64 MB）',
  hash_mismatch: '傳送途中檔案損壞（SHA256 不相符），請再傳一次',
  bad_zip: '客戶電腦打不開這個 zip，請確認選的是 HWiNFO 官方免安裝 zip',
  no_exe_for_arch: 'zip 裡沒有客戶電腦用的版本（x64 電腦要 HWiNFO64.exe，ARM 電腦要 HWiNFO_ARM64.exe）',
  not_found: '客戶的被控端程式版本太舊，不支援傳送 HWiNFO',
  method_not_allowed: '客戶的被控端程式版本太舊，不支援傳送 HWiNFO'
};
const HW_LOCAL = {
  local_files: '控制端這邊的 HWiNFO 檔案不見了或被改過，請到系統設定重新選擇',
  stalled: '傳送停住了（60 秒沒有進度），請檢查連線後再傳一次',
  timeout: '客戶電腦太久沒有回應，請再傳一次',
  reset: '傳送中連線中斷，請再傳一次',
  read: '讀不到控制端這邊的 zip，請到系統設定重新選擇'
};
function hwinfoError(r) {
  if (r && r.error) return HW_LOCAL[r.error] || ('傳送中連線中斷（' + r.error + '），請再傳一次');
  const code = r && r.json && r.json.error;
  const msg = r && r.json && typeof r.json.message === 'string' ? r.json.message.trim().slice(0, 120) : '';
  if (code === 'bad_dest' && /已存在/.test(msg)) {
    // contract §3: an existing folder must be empty or one we installed — never overwrite (and later delete) the customer's files
    return '客戶電腦上已經有這個資料夾，而且裡面有不是我們放的檔案。為了不刪到客戶的檔案，請到系統設定把位置改成一個新的資料夾';
  }
  // The controlled side's own text is the more precise one for the other 位置 problems (e.g. 無法展開的環境變數).
  if (code === 'bad_dest' && msg) return `客戶電腦拒絕這個位置：${msg}。請到系統設定修改`;
  if (code === 'install_failed' && msg) return `客戶電腦安裝 HWiNFO 失敗（${msg}），請再傳一次`;
  if (code && HW_ERR[code]) return HW_ERR[code];
  if (r && (r.status === 404 || r.status === 405)) return HW_ERR.not_found;
  return apiError(r, '傳送 HWiNFO');
}

module.exports = { apiError, hwinfoError, AGENT_STATE_TXT };
