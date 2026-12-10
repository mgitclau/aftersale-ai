'use strict';
// Default prompt templates (PRD 3.3, Demo v5; t15 壓力測試 from Demo v7, spec 3.4.0 §4.5). 4 categories, max 20.

const CATS = ['診斷', '修復', '畫面操作', '收尾'];
const MAX_TPL = 20;

const DEFAULT_TEMPLATES = [
  { id: 't1', cat: '診斷', star: true, title: '全面體檢', text: '請對這台電腦做一次全面體檢：系統版本、硬體、磁碟空間與健康、近 7 天的錯誤事件與當機、開機啟動項、驅動狀態、溫度與負載。全程只讀取，不要修改任何東西。最後用表格列出「異常清單」，每一項附上證據（用了什麼命令、看到什麼結果）。' },
  { id: 't2', cat: '診斷', star: true, title: '卡頓排查', text: '客戶反映：【在此補充現象，例如玩遊戲每隔幾分鐘卡一下】。請在客戶重現問題時取樣 60 秒的處理器、記憶體、磁碟、網路使用率和佔用最高的程式，再查同一時段的系統事件、溫度與降頻。列出可能原因，標明「已證實／較可能／待驗證」，先不要修改。' },
  { id: 't3', cat: '診斷', star: true, title: '藍屏分析', text: '請分析最近 30 天的藍屏與自動重開機：列出時間、停止碼、相關驅動，對照同期安裝的更新和驅動。給出最可能的原因和建議做法，先不要修改。' },
  { id: 't4', cat: '診斷', star: true, title: '網路排查', text: '客戶反映無法上網或網路不穩。請依序檢查網路卡狀態、IP 與閘道、DNS、對 8.8.8.8 和 www.microsoft.com 的連通與遺失率、代理與 VPN。任何會中斷網路的操作都要先問我。' },
  { id: 't5', cat: '診斷', star: false, title: '磁碟空間', text: '請找出 C 槽空間被什麼佔用：列出前 20 大的資料夾和檔案（只看名稱和大小，不打開內容），分成「可安全清理」（暫存、更新快取、回收站）和「需要客戶決定」兩類。先給方案，不要刪除。' },
  { id: 't6', cat: '診斷', star: false, title: '驅動檢查', text: '請列出顯示卡、音效、網路、晶片組的驅動版本和日期，標出有錯誤碼的裝置和明顯過舊的驅動。只讀取，不要安裝或更新。' },
  { id: 't7', cat: '修復', star: true, title: '清理暫存', text: '請清理系統與使用者暫存資料夾、Windows 更新下載快取和回收站。清理前先列出各項大小、告訴我總共可以釋放多少空間；清理後回報實際釋放的空間。' },
  { id: 't8', cat: '修復', star: false, title: '整理開機啟動項', text: '請列出所有開機啟動項和它們對開機的影響，建議可以停用的項目（不包含防毒和驅動相關）。等我確認後再停用，並告訴我怎麼恢復。' },
  { id: 't9', cat: '修復', star: false, title: '修復系統檔', text: '請依序執行 DISM /Online /Cleanup-Image /RestoreHealth 和 sfc /scannow，回報每一步的結果。執行前先確認電源已接上。' },
  { id: 't10', cat: '畫面操作', star: false, title: '在畫面上設定', text: '這件事需要在畫面上操作：【在此描述，例如在 NVIDIA 控制面板把電源管理模式改成「偏好最高效能」】。能用命令完成就用命令；必須點畫面時，先截圖或讀取介面文字確認位置再點擊，完成後截圖給我看結果。' },
  { id: 't11', cat: '畫面操作', star: false, title: '截圖看現況', text: '請截取目前的螢幕畫面或讀取介面文字，說明客戶現在開著哪些視窗、有沒有錯誤提示。不要點擊任何東西。' },
  { id: 't12', cat: '收尾', star: false, title: '複測', text: '請重新執行剛才發現問題時用的檢測，對比修復前後的數據，告訴我問題是否已解決。' },
  { id: 't13', cat: '收尾', star: true, title: '客戶版報告', text: '請用客戶看得懂的白話，寫一份 200 字以內的處理報告：問題是什麼、我們做了什麼、結果如何、之後要注意什麼。不要出現命令和技術縮寫。' },
  { id: 't14', cat: '收尾', star: false, title: '內部紀錄', text: '請整理本次處理的內部紀錄：現象、證據、根因、做過的所有修改（含命令）、複測結果、遺留事項。用條列。' },
  { id: 't15', cat: '診斷', star: true, title: '壓力測試', text: '請對這台電腦做【10】分鐘壓力測試，項目：處理器、記憶體、SSD（客戶反映玩遊戲時出問題，再加顯示卡）。用內建的測試腳本，同時用 HWiNFO 記錄溫度、頻率和降頻。開始前先告訴我預計時間和對客戶的影響；跑完列出每一項「通過／失敗」、最高溫度、有沒有降頻、有沒有新的硬體錯誤，最後給結論。' }
];

// One-time changes to an existing user's templates (3.4.0). Each runs once (its id is remembered in templates.json),
// so a template the staff deleted or edited afterwards is never brought back or overwritten.
const OLD_TEXT = {
  t10: '這件事需要在畫面上操作：【在此描述，例如在 NVIDIA 控制面板把電源管理模式改成「偏好最高效能」】。能用命令完成就用命令；必須點畫面時，每一步先截圖確認位置再點擊，完成後截圖給我看結果。',
  t11: '請截取目前的螢幕畫面，說明客戶現在開著哪些視窗、有沒有錯誤提示。不要點擊任何東西。'
};
const MIGRATIONS = [
  { id: '3.4.0-t15', run: list => { // spec §4.5: append 壓力測試 if missing and there is room
    const t15 = DEFAULT_TEMPLATES.find(t => t.id === 't15');
    if (list.some(t => t.id === 't15' || t.title === t15.title) || list.length >= MAX_TPL) return false;
    list.push({ ...t15 });
    return true;
  } },
  { id: '3.4.0-t10t11', run: list => { // spec §6: text-only models — only when the staff never edited the text
    let changed = false;
    for (const t of list) {
      if (OLD_TEXT[t.id] && t.text === OLD_TEXT[t.id]) { t.text = DEFAULT_TEMPLATES.find(x => x.id === t.id).text; changed = true; }
    }
    return changed;
  } }
];
const TEMPLATE_MIGRATIONS = MIGRATIONS.map(m => m.id);

// → { list, done, changed }: runs the migrations not in `done` (a copy of the list is changed, not the input).
function migrateTemplates(list, done) {
  const out = (list || []).map(t => ({ ...t }));
  const did = new Set(done || []);
  let changed = false;
  for (const m of MIGRATIONS) {
    if (did.has(m.id)) continue;
    m.run(out);
    did.add(m.id);
    changed = true; // even when nothing in the list changed, the migration id must be saved
  }
  return { list: out, done: Array.from(did), changed };
}

const DEFAULT_RULES = `# 被控端 Agent 規則（每次自動帶上）
- 這是客戶正在使用的電腦，電腦前可能有人。
- 能用命令完成就用命令；必須操作畫面時，才截圖、點擊。
- 會中斷網路或需要重開機的操作，先說明，等客服確認。
- 不確定命令有沒有執行時，先查清楚狀態，不要重送。
- 回答使用繁體中文，結論標明「已證實／較可能／待驗證」。`;

function validTemplate(t) {
  return !!(t && typeof t.id === 'string' && t.id && typeof t.title === 'string' && t.title.trim() &&
    typeof t.text === 'string' && t.text.trim() && CATS.includes(t.cat));
}

function cleanTemplates(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  const out = [];
  for (const t of list) {
    if (!validTemplate(t) || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push({ id: t.id, cat: t.cat, star: !!t.star, title: t.title.trim().slice(0, 24), text: t.text.trim() });
    if (out.length >= MAX_TPL) break;
  }
  return out;
}

module.exports = { CATS, MAX_TPL, DEFAULT_TEMPLATES, DEFAULT_RULES, TEMPLATE_MIGRATIONS, validTemplate, cleanTemplates, migrateTemplates };
