'use strict';
const AGENT_STATE_TXT = { waiting_config: '等待設定', downloading: '下載中', installing: '安裝中', starting: '啟動中', running: '執行中', stopping: '停止中', stopped: '已停止', error: '錯誤' };

// contract §3 "Implementation notes": {"error":"<code>","message":"…"?} → Traditional Chinese for the UI.
function apiError(r, what) {
  const j = (r && r.json) || {};
  const code = j.error;
  const base = {
    invalid_json: '被控端無法讀取送出的資料',
    invalid_config: '被控端拒絕這份設定（格式不正確）',
    unknown_version: '被控端程式不認得這個 OpenCode 版本，請更新客戶的被控端程式',
    unauthorized: '這次協助已結束（客戶按了斷開，或連線逾時）',
    not_found: '客戶的被控端程式版本不相符',
    method_not_allowed: '客戶的被控端程式版本不相符',
    busy: '這台電腦正在接受其他客服的協助，請稍後再試',
    agent_not_running: `Agent 沒有在執行${j.state ? '（目前：' + (AGENT_STATE_TXT[j.state] || j.state) + '）' : ''}`,
    no_config: '還沒有送出模型 API 設定',
    body_too_large: '送出的設定太大，被控端拒絕（超過 8 MB）',
    pair_failed: 'Agent 介面配對失敗，請按 ↻ 重試',
    agent_unreachable: 'Agent 沒有回應，請稍後再試'
  }[code];
  const msg = base || `${what || '操作'}失敗（${r ? r.status : '無回應'}${code ? ' ' + code : ''}）`;
  return j.message && base ? `${msg}（${j.message}）` : msg;
}

const PORT_BASE = 47400;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let partitionSeq = 0;

module.exports = { apiError, AGENT_STATE_TXT };
