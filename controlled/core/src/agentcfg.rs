//! `AgentConfig` (contract §3) → OpenCode 2.4.3 V2 configuration + `AGENTS.md`; (3.5.0) the DSH variant of the
//! system rules (`dsh_persona`, DSH's own config lives in `dshcfg`).

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

use crate::tools::ps_quote;

pub const PROVIDER_ID: &str = "support";
pub const MODEL_KEY: &str = "main";
pub const MCP_SERVER: &str = "windows-mcp";

/// UTF-8 prefix every PowerShell command must start with (verified in the VM: it does not
/// produce a permission resource, so deny/ask rules still match the real command).
pub const UTF8_PREFIX: &str = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelFormat {
    Openai,
    Anthropic,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfig {
    pub format: ModelFormat,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    #[serde(default)]
    pub vision: bool,
    /// (3.4.0) Context window in tokens → OpenCode `limit.context`. Absent / null / 0 = OpenCode's default.
    #[serde(default, deserialize_with = "tokens")]
    pub context: Option<u64>,
    /// (3.4.0) Maximum output tokens → OpenCode `limit.output`.
    #[serde(default, deserialize_with = "tokens")]
    pub max_output: Option<u64>,
    /// (3.4.0) Assistant-message field that carries the model's reasoning (e.g. `reasoning_content`) → provider
    /// `compatibility.reasoningField` (OpenCode then sends it back on every earlier assistant message).
    #[serde(default)]
    pub reasoning_field: Option<String>,
    /// (3.5.0) DSH only: pi-ai `compat.thinkingFormat` (e.g. `deepseek`, `zai`). OpenCode ignores it.
    #[serde(default)]
    pub thinking_format: Option<String>,
}

/// (3.5.0) Which agent the controlled side runs. Each is a fixed pair: OpenCode + Windows-MCP, or DeepSeek Harness
/// with its own Computer Use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentKind {
    Opencode,
    Dsh,
}

impl AgentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentKind::Opencode => "opencode",
            AgentKind::Dsh => "dsh",
        }
    }
    /// Name shown to people (status texts).
    pub fn label(self) -> &'static str {
        match self {
            AgentKind::Opencode => "OpenCode",
            AgentKind::Dsh => "DSH",
        }
    }
    /// `"opencode"` / `"dsh"` (case-insensitive, trimmed); anything else = `None` (the caller falls back to
    /// OpenCode, the 3.4.0 behaviour).
    pub fn parse(s: &str) -> Option<AgentKind> {
        match s.trim().to_ascii_lowercase().as_str() {
            "opencode" => Some(AgentKind::Opencode),
            "dsh" => Some(AgentKind::Dsh),
            _ => None,
        }
    }
}

/// Token counts: any JSON number ≥ 1 (rounded); null, 0 or negative = not given.
fn tokens<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    let v = Option::<f64>::deserialize(d)?;
    Ok(v.filter(|n| n.is_finite() && *n >= 1.0).map(|n| n.round() as u64))
}

/// Upper bound for `context` / `maxOutput` (OpenCode stores them as integers; 100 M tokens is far beyond any model).
const MAX_TOKENS: u64 = 100_000_000;
/// Fields of an OpenAI chat assistant message that a reasoning field must not overwrite (OpenCode refuses them).
const RESERVED_REASONING_FIELDS: [&str; 4] = ["role", "content", "refusal", "tool_calls"];

impl ModelConfig {
    /// The reasoning field to configure, if one was given (blank = none).
    pub fn reasoning_field(&self) -> Option<&str> {
        self.reasoning_field.as_deref().map(str::trim).filter(|f| !f.is_empty())
    }

    /// (3.5.0) The thinking format to configure for DSH, if one was given (blank = none).
    pub fn thinking_format(&self) -> Option<&str> {
        self.thinking_format.as_deref().map(str::trim).filter(|f| !f.is_empty())
    }
}

/// (3.4.0) Tool locations chosen by the staff.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsConfig {
    /// HWiNFO folder, unexpanded (e.g. `%LOCALAPPDATA%\AfterSale\tools\HWiNFO`); none = the default folder.
    #[serde(default)]
    pub hwinfo_dir: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Effect {
    Deny,
    Ask,
    Allow,
}

impl Effect {
    pub fn as_str(self) -> &'static str {
        match self {
            Effect::Deny => "deny",
            Effect::Ask => "ask",
            Effect::Allow => "allow",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DangerRule {
    pub pattern: String,
    pub action: Effect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DefaultAction {
    Allow,
    Ask,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfig {
    pub model: ModelConfig,
    #[serde(default)]
    pub rules: String,
    #[serde(default)]
    pub danger: Vec<DangerRule>,
    #[serde(default = "default_action")]
    pub default_action: DefaultAction,
    #[serde(default)]
    pub target_version: String,
    /// (3.4.0)
    #[serde(default)]
    pub tools: Option<ToolsConfig>,
    /// (3.5.0) Agent to run; absent = OpenCode (3.4.0 controllers). `targetVersion` is a version of this agent.
    #[serde(default)]
    pub agent: Option<AgentKind>,
}

fn default_action() -> DefaultAction {
    DefaultAction::Allow
}

impl AgentConfig {
    /// Checks the config the controller sent; returns a Traditional Chinese message on error.
    pub fn validate(&self) -> Result<(), String> {
        let url = self.model.base_url.trim();
        if !(url.starts_with("https://") || url.starts_with("http://")) || url.len() < 10 {
            return Err("模型 API 地址必須以 http:// 或 https:// 開頭".into());
        }
        if url.contains(char::is_whitespace) {
            return Err("模型 API 地址不可包含空白".into());
        }
        if self.model.api_key.trim().is_empty() {
            return Err("缺少模型 API 金鑰".into());
        }
        if self.model.api_key.len() > 4096 || self.model.api_key.contains(['\r', '\n', '\0']) {
            return Err("模型 API 金鑰格式不正確".into());
        }
        let m = self.model.model.trim();
        if m.is_empty() || m.len() > 200 || m.contains(char::is_control) {
            return Err("模型名稱不正確".into());
        }
        for (name, v) in [("上下文長度", self.model.context), ("最大輸出", self.model.max_output)] {
            if v.is_some_and(|n| n > MAX_TOKENS) {
                return Err(format!("模型{name}不正確"));
            }
        }
        if let Some(f) = self.model.reasoning_field() {
            let ok = f.len() <= 64
                && f.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                && f.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                && !RESERVED_REASONING_FIELDS.contains(&f);
            if !ok {
                return Err("模型相容設定（reasoningField）不正確".into());
            }
        }
        if let Some(f) = self.model.thinking_format() {
            let ok = f.len() <= 64 && f.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
            if !ok {
                return Err("模型相容設定（thinkingFormat）不正確".into());
            }
        }
        if let Some(d) = self.hwinfo_dir() {
            if d.chars().count() > 260 || d.contains(char::is_control) {
                return Err("HWiNFO 位置不正確".into());
            }
        }
        if self.rules.len() > 512 * 1024 {
            return Err("Agent 規則太長（上限 512 KB）".into());
        }
        if self.danger.len() > 20_000 {
            return Err("危險命令清單太長（上限 20000 條）".into());
        }
        for d in &self.danger {
            let p = d.pattern.trim();
            if p.is_empty() || p.len() > 1000 || p.contains(char::is_control) {
                return Err(format!("危險命令清單有無效的項目：{:?}", d.pattern));
            }
        }
        Ok(())
    }

    /// (3.5.0) The agent this config is for (absent = OpenCode).
    pub fn kind(&self) -> AgentKind {
        self.agent.unwrap_or(AgentKind::Opencode)
    }

    /// HWiNFO folder as the staff set it (unexpanded), if any.
    pub fn hwinfo_dir(&self) -> Option<&str> {
        self.tools.as_ref().and_then(|t| t.hwinfo_dir.as_deref()).map(str::trim).filter(|d| !d.is_empty())
    }

    /// Base URL as OpenCode expects it. Anthropic-compatible needs the `/v1` suffix
    /// (requests go to `baseURL + "/messages"`); OpenAI-compatible is used as given.
    pub fn provider_base_url(&self) -> String {
        let u = self.model.base_url.trim().trim_end_matches('/').to_string();
        match self.model.format {
            ModelFormat::Openai => u,
            ModelFormat::Anthropic => {
                if u.ends_with("/v1") {
                    u
                } else {
                    format!("{u}/v1")
                }
            }
        }
    }
}

/// Windows-MCP tools exposed to the model (research/windows-mcp.md). `Screenshot` only for vision models.
pub fn wmcp_tools(vision: bool) -> &'static str {
    if vision {
        "Snapshot,Screenshot,Click,Type,Scroll,Move,Shortcut,Wait,WaitFor,DisplayInventory"
    } else {
        "Snapshot,Click,Type,Scroll,Move,Shortcut,Wait,WaitFor,DisplayInventory"
    }
}

/// Paths of the installed components needed in the config.
#[derive(Debug, Clone)]
pub struct ConfigPaths {
    /// `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`
    pub powershell: String,
    /// Windows-MCP bundle dir (contains `python\pythonw.exe` and `windows-mcp.toml`); `None` = no MCP.
    pub wmcp_dir: Option<String>,
    /// (3.4.0) HWiNFO folder (expanded): OpenCode's own file tools may not look into it (the Pro key lies there).
    pub hwinfo_dir: Option<String>,
}

fn rule(action: &str, resource: &str, effect: &str) -> Value {
    json!({ "action": action, "resource": resource, "effect": effect })
}

/// `permissions` (last match wins): broad default → allow → ask → deny, then non-shell tools.
pub fn permissions(cfg: &AgentConfig, with_mcp: bool) -> Vec<Value> {
    let default = match cfg.default_action {
        DefaultAction::Allow => "allow",
        DefaultAction::Ask => "ask",
    };
    let mut out = vec![rule("shell", "*", default)];
    for effect in [Effect::Allow, Effect::Ask, Effect::Deny] {
        for d in cfg.danger.iter().filter(|d| d.action == effect) {
            out.push(rule("shell", d.pattern.trim(), effect.as_str()));
        }
    }
    // Light-touch policy (PRD 1.2.4): file edits and web fetches follow the default action.
    out.push(rule("edit", "*", default));
    out.push(rule("webfetch", "*", default));
    out.push(rule("question", "*", "allow"));
    // Keep everything in one visible conversation; Code Mode would run JS outside the shell scanner.
    out.push(rule("subagent", "*", "deny"));
    out.push(rule("execute", "*", "deny"));
    if with_mcp {
        out.push(rule(&format!("{MCP_SERVER}_*"), "*", "allow"));
        out.push(rule(&format!("{MCP_SERVER}_ControlStatus"), "*", "deny"));
    }
    out
}

/// `policies` (hard limits nothing can override, last match wins).
pub fn policies(cfg: &AgentConfig, with_mcp: bool) -> Vec<Value> {
    let mut out = vec![
        rule("provider.use", "*", "deny"),
        rule("provider.use", PROVIDER_ID, "allow"),
        rule("integration.connect", "*", "deny"),
        rule("websearch.use", "*", "deny"),
        rule("skill.use", "*", "deny"),
        rule("mcp.use", "*", "deny"),
    ];
    if with_mcp {
        out.push(rule("mcp.use", MCP_SERVER, "allow"));
        out.push(rule("tool.use", &format!("{MCP_SERVER}_ControlStatus:*"), "deny"));
    }
    for d in cfg.danger.iter().filter(|d| d.action == Effect::Deny) {
        out.push(rule("tool.use", &format!("shell:{}", d.pattern.trim()), "deny"));
    }
    out
}

/// (3.4.0) Hard limits that keep the HWiNFO Pro key (`HWiNFO64_KEY.txt`, a licence) away from the model; the
/// AGENTS.md sentence alone is only a request. OpenCode 2.4.3 checks every permission request against `tool.use`
/// policies as `<action>:<resource>` (`packages/core/src/config/plugin/policy.ts:99-118`; on Windows the match
/// ignores case and `\` = `/`, `util/wildcard.ts`):
/// - `shell:*HWiNFO64_KEY*` — any shell command naming the key file;
/// - `read:*HWiNFO64_KEY*` / `edit:*HWiNFO64_KEY*` — the read and edit tools (resource = the file path,
///   `file-access.ts:344-372`);
/// - `external_directory:<HWiNFO folder>/*` — read, glob and grep into that folder (they ask for the folder of
///   an outside path first, `file-access.ts:270-283`; grep's own resource is only its regex). A grep from a parent
///   folder skips the key through the `.ignore` file the program puts next to it (ripgrep honours it).
pub fn key_policies(hwinfo_dir: Option<&str>) -> Vec<Value> {
    let key = crate::tools::HWINFO_KEY_FILE.trim_end_matches(".txt");
    let mut out = vec![
        rule("tool.use", &format!("shell:*{key}*"), "deny"),
        rule("tool.use", &format!("read:*{key}*"), "deny"),
        rule("tool.use", &format!("edit:*{key}*"), "deny"),
    ];
    if let Some(d) = hwinfo_dir.map(|d| d.trim().replace('\\', "/")).map(|d| d.trim_end_matches('/').to_string()) {
        if !d.is_empty() && !d.contains(['*', '?']) {
            out.push(rule("tool.use", &format!("external_directory:{d}/*"), "deny"));
        }
    }
    out
}

/// Full OpenCode V2 config. The API key is NOT in it: the provider reads `OC_MODEL_API_KEY`
/// from the environment (keeps it out of `/api/config` and out of the file on disk).
pub fn opencode_config(cfg: &AgentConfig, paths: &ConfigPaths) -> Value {
    let input = if cfg.model.vision { json!(["text", "image"]) } else { json!(["text"]) };
    let package = match cfg.model.format {
        ModelFormat::Openai => "@opencode/ai/providers/openai-compatible",
        ModelFormat::Anthropic => "@opencode/ai/providers/anthropic-compatible",
    };
    let model_id = cfg.model.model.trim();
    let with_mcp = paths.wmcp_dir.is_some();
    let mut model = json!({
        "modelID": model_id,
        "name": model_id,
        "capabilities": { "input": input }
    });
    // Only what the controller sent: without it OpenCode keeps its defaults (context 200000, output 32000).
    let mut limit = serde_json::Map::new();
    if let Some(c) = cfg.model.context {
        limit.insert("context".into(), json!(c));
    }
    if let Some(o) = cfg.model.max_output {
        limit.insert("output".into(), json!(o));
    }
    if !limit.is_empty() {
        model["limit"] = Value::Object(limit);
    }
    let mut conf = json!({
        "$schema": "https://opencode.ai/config.json",
        "model": format!("{PROVIDER_ID}/{MODEL_KEY}"),
        "default_agent": "build",
        "shell": paths.powershell,
        "update": "disable",
        "share": "disabled",
        "snapshots": false,
        "formatter": false,
        "lsp": false,
        "automations": false,
        "websearch": false,
        "warming": false,
        "providers": {
            PROVIDER_ID: {
                "name": "Support Model",
                "package": package,
                "env": ["OC_MODEL_API_KEY"],
                "settings": { "baseURL": cfg.provider_base_url() },
                "models": { MODEL_KEY: model }
            }
        },
        "policies": policies(cfg, with_mcp).into_iter().chain(key_policies(paths.hwinfo_dir.as_deref())).collect::<Vec<_>>(),
        "permissions": permissions(cfg, with_mcp),
    });
    if let Some(field) = cfg.model.reasoning_field() {
        // Provider-level defaults inherited by its models (OpenCode V2 `providers.<id>.compatibility`).
        conf["providers"][PROVIDER_ID]["compatibility"] = json!({ "reasoningField": field });
    }
    if let Some(dir) = &paths.wmcp_dir {
        let dir = dir.trim_end_matches('\\');
        conf["mcp"] = json!({
            "timeout": { "startup": 90000, "catalog": 30000, "execution": 120000 },
            "servers": {
                MCP_SERVER: {
                    "type": "local",
                    "command": [
                        format!("{dir}\\python\\pythonw.exe"),
                        "-X", "utf8", "-m", "windows_mcp", "serve",
                        "--transport", "stdio",
                        "--config", format!("{dir}\\windows-mcp.toml"),
                        "--no-control",
                        "--tools", wmcp_tools(cfg.model.vision)
                    ],
                    "cwd": dir,
                    "environment": {
                        "ANONYMIZED_TELEMETRY": "false",
                        "WINDOWS_MCP_DISABLE_FLASH": "1",
                        "WINDOWS_MCP_CONTROL": "false",
                        "WINDOWS_MCP_LANGUAGE": "en",
                        "FASTMCP_CHECK_FOR_UPDATES": "off"
                    },
                    "codemode": false,
                    "protocol": "legacy",
                    "timeout": { "startup": 90000, "catalog": 30000, "execution": 120000 }
                }
            }
        });
    }
    conf
}

/// What the system rules need to know about this PC (paths already expanded).
#[derive(Debug, Clone)]
pub struct RulesEnv {
    /// The controlled program (and so the agent's shell) runs elevated.
    pub admin: bool,
    /// Windows-MCP is available.
    pub with_mcp: bool,
    /// HWiNFO folder (from `tools.hwinfoDir`, expanded) and the exe for this PC's architecture.
    pub hwinfo_dir: String,
    pub hwinfo_exe: String,
    /// Folder of the stress-test bundle (`stress-run.ps1`), whether it is installed yet or not.
    pub stress_dir: String,
    /// The agent's `%TEMP%` (exists): HWiNFO logs and the stress-test WorkRoot go there.
    pub temp_dir: String,
}

impl RulesEnv {
    /// `stress-run.ps1 -WorkRoot` (also what the program cleans up after the session).
    pub fn stress_work_root(&self) -> String {
        format!("{}\\{}", self.temp_dir.trim_end_matches('\\'), crate::tools::STRESS_WORK_DIR)
    }
}

fn join(dir: &str, name: &str) -> String {
    format!("{}\\{name}", dir.trim_end_matches('\\'))
}

/// `AGENTS.md`: our system rules first, then the staff-editable rules from the controller.
/// (3.4.0) Short sections: 基本, Shell 命令, 畫面, 工作方法, HWiNFO, 壓力測試.
pub fn agents_md(cfg: &AgentConfig, env: &RulesEnv) -> String {
    rules_text(cfg, env, AgentKind::Opencode)
}

/// Header of the staff rules below our system rules (counted in the 120-line budget).
pub const STAFF_RULES_HEADER: &str = "# 客服規則（由控制端下發）";

/// (3.5.0) DSH: the same rules for the preset's `persona.prefix` (system prompt; `$DSH_HOME\AGENTS.md` is not
/// written). Differences to OpenCode (spec 3.5.0 §3.5): no UTF-8 prefix rules (DSH adds the prefix itself), DSH's
/// texts for refused commands, Computer Use (`cua_run_code`) instead of Windows-MCP, and the WorkRoot under DSH's
/// `TEMP` (`env.temp_dir`; DSH gives each shell a private TEMP subfolder, so it must be explicit).
pub fn dsh_persona(cfg: &AgentConfig, env: &RulesEnv) -> String {
    rules_text(cfg, env, AgentKind::Dsh)
}

fn rules_text(cfg: &AgentConfig, env: &RulesEnv, kind: AgentKind) -> String {
    let dsh = kind == AgentKind::Dsh;
    // In front of every example command ("" for DSH, which adds the UTF-8 prefix itself).
    let p = if dsh { String::new() } else { format!("{UTF8_PREFIX} ") };
    let mut s = String::new();
    let mut line = |t: &str| {
        s.push_str(t);
        s.push('\n');
    };
    line("# 系統規則（由被控端程式自動加入，優先於後面的規則）");
    line("");
    line("## 基本");
    line("- 你在客戶的 Windows 電腦上工作，由售後客服遠端指揮。一律用繁體中文回答客服。");
    line("- 不要自行重新開機、關機、登出或中斷網路；需要時先向客服說明並等候確認。");
    line("- 不要嘗試讀取、顯示或外傳環境變數中的金鑰與密碼。");
    if dsh {
        line("- 命令被拒絕（出現 `Blocked by AfterSale policy` 或 `the user rejected tool`）時，不要換別的寫法繞過，向客服說明原因並等待指示。");
    } else {
        line("- 命令被拒絕（Permission denied 或 Blocked by configuration policy）時，不要換別的寫法繞過，向客服說明原因並等待指示。");
    }
    line("");
    line("## Shell 命令");
    line("- Shell 是 Windows PowerShell 5.1（不是 bash、不是 cmd），請用 PowerShell 語法。");
    if dsh {
        line("- 絕對不要猜測或捏造輸出、錯誤訊息或檢查結果。");
    } else {
        line(&format!(
            "- 每一條 shell 命令都必須以 `{UTF8_PREFIX}` 開頭（中文 Windows 的 PowerShell 預設不是 UTF-8 輸出，不加會亂碼）。例如：`{p}Get-ChildItem C:\\`"
        ));
        line("- 如果命令輸出出現 `?`、`�` 或亂碼，表示你忘了加上面的前綴：加上前綴重新執行。絕對不要猜測或捏造輸出、錯誤訊息或檢查結果。");
    }
    if env.admin {
        line("- 被控端程式以系統管理員權限執行，你的命令也有管理員權限：修改系統前務必先說明影響。");
    } else {
        line("- 你沒有管理員權限：需要管理員權限的操作（例如修改系統服務、HKLM 登錄、系統檔、建立還原點）會失敗。請改用不需管理員權限的方法，做不到時直接告訴客服。");
    }
    if dsh {
        line("");
        line("## 畫面");
        line("- 先用命令；命令做不到時，才用 `cua_run_code`（Computer Use）操作畫面。");
        line("- 第一次操作某個應用程式時，客服必須在 Agent 介面按「允許」。被拒絕就不要再試那個應用程式：改用命令，或請客服在遠端畫面上自己操作。");
        line("- 遇到 UAC 提示、鎖定畫面（`SESSION_LOCKED`）或任何 Computer Use 錯誤時，不要重試，請客服在遠端畫面上自己操作。");
        if !cfg.model.vision {
            line("- 你使用的模型只能讀文字、看不到圖片：用輔助功能樹（accessibility tree）讀取介面文字再操作，不要截圖，也不要要求截圖。");
        }
    } else if env.with_mcp || !cfg.model.vision {
        line("");
        line("## 畫面");
        if env.with_mcp {
            if cfg.model.vision {
                line("- 需要看畫面時，可以用 windows-mcp 的 Screenshot 或 Snapshot 工具；先用命令，命令做不到再操作畫面。");
            } else {
                line("- 你使用的模型只能讀文字、看不到圖片。需要看畫面時，用 windows-mcp 的 Snapshot 工具讀取介面文字樹（不要設定 use_vision=true，也不要要求截圖），再用 Click(label=編號)、Type 等工具操作。先用命令，命令做不到再操作畫面。");
            }
        } else {
            line("- 你使用的模型只能讀文字、看不到圖片。");
        }
    }
    line("");
    line("## 工作方法");
    line("- 先唯讀：先用只讀取資訊的命令了解狀況，找到原因後才修改。");
    line("- 先蒐集證據再下結論。每個結論標上「已證實」「較可能」或「待驗證」，並寫出證明它的命令；沒有證據的就是「待驗證」。");
    line("- 優先用 Windows 內建的工具（PowerShell、事件記錄、sfc、DISM 等），不要另外下載或安裝軟體。");
    line("- 一次只改一個地方，改完重新測試確認效果，再決定下一步。");
    line("- 會讓客戶電腦變慢或打擾客戶的操作（壓力測試、大量掃描、重新啟動服務或程式等），先告訴客服影響和需要的時間，等客服確認後才做。");

    let hw_exe = join(&env.hwinfo_dir, &env.hwinfo_exe);
    let csv = join(&env.temp_dir, "hwinfo-1.csv");
    line("");
    line("## HWiNFO（溫度、頻率、降頻等感測器）");
    line(&format!(
        "- 位置：`{hw_exe}`（金鑰和設定檔已一起放好）。使用前先用 `Test-Path` 確認；不存在時，請客服在「電腦狀態」按「傳送 HWiNFO」，傳好後再繼續。不要自己下載 HWiNFO。"
    ));
    if env.admin {
        line("- 只能用 `Start-Process` 啟動（用 `& exe` 或直接執行會失敗），而且一定要加 `-max_time=<秒>`：啟動後無法提前停止，到時間會自己結束。例如記錄 60 秒：");
        line(&format!(
            "  `{p}Start-Process {} -ArgumentList {}`",
            ps_quote(&hw_exe),
            ps_quote(&format!("-l\"{csv}\" -poll_rate=2000 -log_format=1 -max_time=60"))
        ));
        line("  每次換一個 CSV 檔名；等 max_time 秒後再讀 CSV。");
    } else {
        line("- 被控端沒有管理員權限，不能啟動 HWiNFO（會跳出 UAC 視窗，而且之後停不掉）。需要溫度時，請客服讓客戶在被控端「設定 → 權限檢查」按「以管理員身分重新啟動」。");
    }
    line("- CSV 是 UTF-8 帶 BOM，第一行是表頭，欄名格式是 `裝置|感測器 [單位]`（例如 `CPU [#0]: …|CPU Package [°C]`），用 `Import-Csv -Encoding UTF8` 讀取。HWiNFO 的結束代碼不代表成敗，以 CSV 內容為準。");
    line("- 不要修改 HWiNFO64.INI，也不要讀出或顯示金鑰檔 HWiNFO64_KEY.txt 的內容。");

    let script = join(&env.stress_dir, crate::tools::STRESS_RUN);
    let wr = env.stress_work_root();
    line("");
    line("## 壓力測試");
    line(&format!(
        "- 只能用內建的測試腳本 `{script}`，不要用其他工具或自己寫壓力測試。檔案不存在表示工具還沒下載好或無法使用：告訴客服，不要自己下載。"
    ));
    line("- 開始前：");
    line("  1. 檢查管理員權限（沒有時讀不到溫度，先請客戶以管理員身分重新啟動）、HWiNFO 是否就緒（見上一節）、C 槽可用空間、是否接著電源（`Get-CimInstance Win32_Battery`；用電池時提醒客服）。");
    line("  2. 告訴客服測試項目、時間和影響（電腦會變慢、風扇變大聲；SSD 測試會寫入大量資料，並暫時佔用最多 4 GB 空間），等客服確認後才開始。");
    line("- 啟動：只執行一次下面的命令，用背景執行（background），timeout 設成（秒數 + 300）× 1000 毫秒，例如 600 秒 → 900000：");
    line(&format!(
        "  `{p}powershell.exe -NoProfile -ExecutionPolicy Bypass -File {} -Seconds 600 -Tests cpu,ram,ssd -HwinfoDir {} -WorkRoot {}`",
        ps_quote(&script),
        ps_quote(env.hwinfo_dir.trim_end_matches('\\')),
        ps_quote(&wr)
    ));
    line("  `-Tests` 可選 cpu,ram,gpu,ssd，`-Seconds` 依客服要求（10～86400）。腳本會自己用 HWiNFO 記錄，不要另外啟動 HWiNFO；同時只能跑一次（第二次會直接結束並回報 another stress run is active）。");
    line(&format!(
        "- 等待：啟動後告訴客服預計多久完成，然後結束這一輪回覆。不要輪詢，完成時系統會自動通知你。客服問進度時，才讀一次 `{}`。",
        join(&wr, "progress.json")
    ));
    line(&format!("- 提前停止：`{p}New-Item -ItemType File -Force {}`（2 秒內停止）。", ps_quote(&join(&wr, "STOP"))));
    line(&format!(
        "- 結果：腳本最後輸出一個 JSON（也存在 `{}`）。依序寫出每一項的結果（PASS 通過、FAIL 失敗、INCOMPLETE 未完成、SKIPPED 未測，附錯誤數）、最高溫度、有沒有降頻、WHEA 硬體錯誤有沒有增加、SMART 前後變化，最後給結論。任何一項 FAIL 會讓全部測試提前結束，提前結束時說明原因（abortReason）；`sensors` 為 false 時說明這次沒有溫度資料。",
        join(&wr, "result.json")
    ));
    line("- 顯示卡測試在我們的實驗室還沒實測過：SKIPPED 時寫「未實測」並附原因；有結果時照實列出，結論標「待驗證」。");

    let rules = cfg.rules.trim();
    if !rules.is_empty() {
        s.push_str(&format!("\n{STAFF_RULES_HEADER}\n\n"));
        s.push_str(rules);
        s.push('\n');
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(vision: bool) -> AgentConfig {
        serde_json::from_value(json!({
            "model": { "format": "openai", "baseUrl": "https://api.deepseek.com/v1/", "apiKey": "sk-test", "model": "deepseek-v4-pro", "vision": vision },
            "rules": "先用命令，再用畫面。",
            "danger": [
                { "pattern": "Remove-Item *", "action": "deny" },
                { "pattern": "Get-ChildItem *", "action": "allow" },
                { "pattern": "Stop-Process *", "action": "ask" },
                { "pattern": "rm *", "action": "deny" }
            ],
            "defaultAction": "allow",
            "targetVersion": "2.4.3"
        }))
        .unwrap()
    }

    fn paths(mcp: bool) -> ConfigPaths {
        ConfigPaths {
            powershell: r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe".into(),
            wmcp_dir: if mcp { Some(r"C:\Users\u\AppData\Local\AfterSale\components\windows-mcp\0.9.1-x64\windows-mcp".into()) } else { None },
            hwinfo_dir: Some(r"C:\Users\u\AppData\Local\AfterSale\tools\HWiNFO".into()),
        }
    }

    #[test]
    fn parses_contract_example_and_validates() {
        let c = sample(false);
        assert!(c.validate().is_ok());
        assert_eq!(c.provider_base_url(), "https://api.deepseek.com/v1");
        let mut bad = sample(false);
        bad.model.base_url = "ftp://x".into();
        assert!(bad.validate().is_err());
        let mut bad = sample(false);
        bad.model.api_key = " ".into();
        assert!(bad.validate().is_err());
        let mut bad = sample(false);
        bad.danger.push(DangerRule { pattern: "  ".into(), action: Effect::Deny });
        assert!(bad.validate().is_err());
        // defaultAction / rules / danger may be omitted
        let min: AgentConfig = serde_json::from_value(json!({
            "model": { "format": "anthropic", "baseUrl": "https://api.anthropic.com", "apiKey": "k", "model": "m" }
        }))
        .unwrap();
        assert_eq!(min.default_action, DefaultAction::Allow);
        assert_eq!(min.provider_base_url(), "https://api.anthropic.com/v1");
        assert!(!min.model.vision);
    }

    #[test]
    fn danger_list_order_and_policies() {
        let c = sample(false);
        let p = permissions(&c, true);
        let shell: Vec<(String, String)> = p
            .iter()
            .filter(|r| r["action"] == "shell")
            .map(|r| (r["resource"].as_str().unwrap().to_string(), r["effect"].as_str().unwrap().to_string()))
            .collect();
        assert_eq!(
            shell,
            vec![
                ("*".to_string(), "allow".to_string()),
                ("Get-ChildItem *".into(), "allow".into()),
                ("Stop-Process *".into(), "ask".into()),
                ("Remove-Item *".into(), "deny".into()),
                ("rm *".into(), "deny".into()),
            ]
        );
        assert!(p.iter().any(|r| r["action"] == "windows-mcp_*" && r["effect"] == "allow"));
        assert!(p.iter().any(|r| r["action"] == "execute" && r["effect"] == "deny"));
        let pol = policies(&c, true);
        let shell_pol: Vec<&str> = pol
            .iter()
            .filter(|r| r["action"] == "tool.use" && r["resource"].as_str().unwrap().starts_with("shell:"))
            .map(|r| r["resource"].as_str().unwrap())
            .collect();
        assert_eq!(shell_pol, vec!["shell:Remove-Item *", "shell:rm *"]);
        assert!(pol.iter().all(|r| r["effect"] == "deny" || r["effect"] == "allow"));
        // provider lock-down: deny all, then allow ours (last match wins)
        let pi = pol.iter().position(|r| r["action"] == "provider.use" && r["resource"] == "*").unwrap();
        let pa = pol.iter().position(|r| r["action"] == "provider.use" && r["resource"] == PROVIDER_ID).unwrap();
        assert!(pi < pa);
        // ask default
        let mut a = sample(false);
        a.default_action = DefaultAction::Ask;
        assert_eq!(permissions(&a, false)[0]["effect"], "ask");
        assert!(!permissions(&a, false).iter().any(|r| r["action"] == "windows-mcp_*"));
    }

    #[test]
    fn config_text_only_vs_vision() {
        let c = sample(false);
        let conf = opencode_config(&c, &paths(true));
        assert_eq!(conf["model"], "support/main");
        assert_eq!(conf["shell"], r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        let prov = &conf["providers"]["support"];
        assert_eq!(prov["env"], json!(["OC_MODEL_API_KEY"]));
        assert_eq!(prov["settings"]["baseURL"], "https://api.deepseek.com/v1");
        assert_eq!(prov["models"]["main"]["capabilities"]["input"], json!(["text"]));
        assert_eq!(prov["models"]["main"]["modelID"], "deepseek-v4-pro");
        let text = conf.to_string();
        assert!(!text.contains("sk-test"), "API key must never be in the config");
        let cmd: Vec<&str> = conf["mcp"]["servers"]["windows-mcp"]["command"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(cmd[0].ends_with(r"\python\pythonw.exe"));
        assert!(cmd.contains(&"--no-control"));
        assert!(!cmd.last().unwrap().contains("Screenshot"));
        assert_eq!(conf["mcp"]["servers"]["windows-mcp"]["environment"]["ANONYMIZED_TELEMETRY"], "false");

        let v = sample(true);
        let conf = opencode_config(&v, &paths(true));
        assert_eq!(conf["providers"]["support"]["models"]["main"]["capabilities"]["input"], json!(["text", "image"]));
        let last = conf["mcp"]["servers"]["windows-mcp"]["command"].as_array().unwrap().last().unwrap().clone();
        assert!(last.as_str().unwrap().contains("Screenshot"));

        let no_mcp = opencode_config(&c, &paths(false));
        assert!(no_mcp.get("mcp").is_none());
        let anth = AgentConfig { model: ModelConfig { format: ModelFormat::Anthropic, ..c.model.clone() }, ..c.clone() };
        assert_eq!(
            opencode_config(&anth, &paths(false))["providers"]["support"]["package"],
            "@opencode/ai/providers/anthropic-compatible"
        );
    }

    #[test]
    fn big_danger_list() {
        let mut c = sample(false);
        c.danger = (0..1200)
            .map(|i| DangerRule {
                pattern: format!("cmd{i} *"),
                action: if i % 2 == 0 { Effect::Deny } else { Effect::Ask },
            })
            .collect();
        assert!(c.validate().is_ok());
        let conf = opencode_config(&c, &paths(true));
        assert!(conf.to_string().len() > 32_767, "too large for an environment variable -> must go to a file");
        assert_eq!(policies(&c, true).iter().filter(|r| r["action"] == "tool.use").count(), 600 + 1);
    }

    fn env(admin: bool, mcp: bool) -> RulesEnv {
        RulesEnv {
            admin,
            with_mcp: mcp,
            hwinfo_dir: r"C:\Users\O'Neil\AppData\Local\AfterSale\tools\HWiNFO".into(),
            hwinfo_exe: "HWiNFO64.exe".into(),
            stress_dir: r"C:\Users\O'Neil\AppData\Local\AfterSale\components\stress\1-x64".into(),
            temp_dir: r"C:\Users\O'Neil\AppData\Local\AfterSale\oc\tmp".into(),
        }
    }

    fn system_part(md: &str) -> &str {
        md.split("\n# 客服規則").next().unwrap()
    }

    #[test]
    fn agents_md_contents() {
        let c = sample(false);
        let md = agents_md(&c, &env(false, true));
        assert!(md.contains(UTF8_PREFIX));
        assert!(md.contains("你沒有管理員權限"));
        assert!(md.contains("看不到圖片"));
        assert!(md.contains("Snapshot"));
        assert!(md.contains("繁體中文"));
        assert!(md.contains("PowerShell 5.1"));
        assert!(md.contains("不要自行重新開機"));
        assert!(md.contains("Blocked by configuration policy"));
        assert!(md.contains("金鑰與密碼"));
        assert!(md.ends_with("先用命令，再用畫面。\n"));
        let md = agents_md(&sample(true), &env(true, true));
        assert!(md.contains("系統管理員權限執行"));
        assert!(md.contains("Screenshot"));
        assert!(!md.contains("看不到圖片"));
        // text-only model without Windows-MCP still gets the note; vision without MCP has no 畫面 section
        assert!(agents_md(&c, &env(true, false)).contains("看不到圖片"));
        assert!(!agents_md(&sample(true), &env(true, false)).contains("## 畫面"));
    }

    #[test]
    fn agents_md_sections_and_length() {
        for (vision, admin, mcp) in [(false, false, true), (true, true, true), (false, true, false), (true, false, false)] {
            let md = agents_md(&sample(vision), &env(admin, mcp));
            let sys = system_part(&md);
            for h in ["## 基本", "## Shell 命令", "## 工作方法", "## HWiNFO", "## 壓力測試"] {
                assert!(sys.contains(h), "missing {h}");
            }
            let n = sys.lines().count();
            assert!(n <= 120, "system rules have {n} lines");
            // every PowerShell command we show starts with the UTF-8 prefix
            for l in sys.lines().filter(|l| l.trim_start().starts_with('`') && l.contains("-File")) {
                assert!(l.contains(UTF8_PREFIX), "{l}");
            }
        }
        // no staff rules → no staff section
        let mut c = sample(false);
        c.rules = "  ".into();
        assert!(!agents_md(&c, &env(true, true)).contains("# 客服規則"));
    }

    #[test]
    fn agents_md_work_method() {
        let md = agents_md(&sample(false), &env(true, true));
        for t in ["先唯讀", "先蒐集證據再下結論", "「已證實」「較可能」或「待驗證」", "證明它的命令", "Windows 內建", "一次只改一個地方", "等客服確認後才做"] {
            assert!(md.contains(t), "{t}");
        }
    }

    #[test]
    fn agents_md_hwinfo() {
        let md = agents_md(&sample(false), &env(true, true));
        assert!(md.contains(r"`C:\Users\O'Neil\AppData\Local\AfterSale\tools\HWiNFO\HWiNFO64.exe`"));
        assert!(md.contains("「傳送 HWiNFO」"));
        // elevated: Start-Process only, always -max_time, path quoted for PowerShell
        assert!(md.contains(r"Start-Process 'C:\Users\O''Neil\AppData\Local\AfterSale\tools\HWiNFO\HWiNFO64.exe' -ArgumentList '-l"));
        assert!(md.contains("-max_time=60'"));
        assert!(md.contains("& exe"));
        assert!(md.contains("UTF-8 帶 BOM") && md.contains("`裝置|感測器 [單位]`"));
        assert!(md.contains("不要修改 HWiNFO64.INI"));
        // not elevated: never start it, ask for the restart as administrator
        let md = agents_md(&sample(false), &env(false, true));
        assert!(!md.contains("Start-Process"));
        assert!(md.contains("以管理員身分重新啟動"));
        // ARM64 exe
        let mut e = env(true, true);
        e.hwinfo_exe = "HWiNFO_ARM64.exe".into();
        assert!(agents_md(&sample(false), &e).contains(r"HWiNFO\HWiNFO_ARM64.exe"));
    }

    #[test]
    fn agents_md_stress_test() {
        let e = env(true, true);
        assert_eq!(e.stress_work_root(), r"C:\Users\O'Neil\AppData\Local\AfterSale\oc\tmp\AfterSaleStress");
        let md = agents_md(&sample(false), &e);
        let cmd = format!(
            "`{UTF8_PREFIX} powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\components\\stress\\1-x64\\stress-run.ps1' -Seconds 600 -Tests cpu,ram,ssd -HwinfoDir 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\tools\\HWiNFO' -WorkRoot 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\oc\\tmp\\AfterSaleStress'`"
        );
        assert!(md.contains(&cmd), "exact command line:\n{md}");
        for t in [
            "背景執行（background）",
            "（秒數 + 300）× 1000 毫秒",
            "不要輪詢",
            r"AfterSaleStress\progress.json",
            r"New-Item -ItemType File -Force 'C:\Users\O''Neil\AppData\Local\AfterSale\oc\tmp\AfterSaleStress\STOP'",
            r"AfterSaleStress\result.json",
            "Win32_Battery",
            "等客服確認後才開始",
            "PASS 通過、FAIL 失敗、INCOMPLETE 未完成、SKIPPED 未測",
            "WHEA",
            "SMART",
            "「未實測」",
            "`sensors` 為 false",
            "abortReason",
            "（10～86400）",
            "同時只能跑一次",
        ] {
            assert!(md.contains(t), "{t}");
        }
    }

    /// Mirrors OpenCode's `Wildcard.match` on Windows (`packages/core/src/util/wildcard.ts`): `\` = `/`, `*` = any
    /// text (also across `/` and lines), `?` = one character, case ignored.
    fn oc_match(input: &str, pattern: &str) -> bool {
        fn m(i: &[char], p: &[char]) -> bool {
            match p.first() {
                None => i.is_empty(),
                Some('*') => (0..=i.len()).any(|k| m(&i[k..], &p[1..])),
                Some('?') => !i.is_empty() && m(&i[1..], &p[1..]),
                Some(c) => i.first() == Some(c) && m(&i[1..], &p[1..]),
            }
        }
        let norm = |s: &str| s.replace('\\', "/").to_lowercase().chars().collect::<Vec<char>>();
        m(&norm(input), &norm(pattern))
    }

    fn denied(conf: &Value, action: &str, resource: &str) -> bool {
        conf["policies"].as_array().unwrap().iter().any(|p| {
            p["action"] == "tool.use"
                && p["effect"] == "deny"
                && oc_match(&format!("{action}:{resource}"), p["resource"].as_str().unwrap())
        })
    }

    #[test]
    fn hwinfo_key_is_out_of_reach() {
        let conf = opencode_config(&sample(false), &paths(true));
        let dir = "C:/Users/u/AppData/Local/AfterSale/tools/HWiNFO";
        // shell, any spelling of the case
        assert!(denied(&conf, "shell", r"[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Content 'C:\Users\u\AppData\Local\AfterSale\tools\HWiNFO\HWiNFO64_KEY.txt'"));
        assert!(denied(&conf, "shell", "type hwinfo64_key.txt"));
        assert!(denied(&conf, "shell", "Get-Content x\nGet-Content HWiNFO64_KEY.txt"), "multi-line commands too");
        // OpenCode's read / edit tools (resource = the path, forward slashes)
        assert!(denied(&conf, "read", &format!("{dir}/HWiNFO64_KEY.txt")));
        assert!(denied(&conf, "read", "../../tools/hwinfo/hwinfo64_key.txt"));
        assert!(denied(&conf, "edit", &format!("{dir}/HWiNFO64_KEY.txt")));
        // read / glob / grep into the folder ask for it as an outside directory first
        assert!(denied(&conf, "external_directory", &format!("{dir}/*")));
        assert!(denied(&conf, "external_directory", &format!("{}/*", dir.to_uppercase())));
        // everything else stays allowed
        assert!(!denied(&conf, "shell", r"Test-Path 'C:\Users\u\AppData\Local\AfterSale\tools\HWiNFO\HWiNFO64.exe'"));
        assert!(!denied(&conf, "shell", "Start-Process HWiNFO64.exe -ArgumentList '-l\"x.csv\" -max_time=60'"));
        assert!(!denied(&conf, "read", "C:/Users/u/AppData/Local/AfterSale/oc/tmp/hwinfo-1.csv"));
        assert!(!denied(&conf, "external_directory", "C:/Users/u/AppData/Local/AfterSale/oc/tmp/*"));
        assert!(!denied(&conf, "external_directory", "C:/Users/u/AppData/Local/AfterSale/tools/*"));
        // no folder known: the key-name rules still apply
        let mut p = paths(false);
        p.hwinfo_dir = None;
        let conf = opencode_config(&sample(false), &p);
        assert!(denied(&conf, "read", "D:/x/HWiNFO64_KEY.txt"));
        assert!(!conf["policies"].as_array().unwrap().iter().any(|r| r["resource"].as_str().unwrap().starts_with("external_directory:")));
        // the prompt sentence stays
        assert!(agents_md(&sample(false), &env(true, true)).contains("不要讀出或顯示金鑰檔 HWiNFO64_KEY.txt 的內容"));
    }

    #[test]
    fn limit_and_reasoning_field() {
        // 3.3.1 controllers send neither → nothing written (OpenCode defaults)
        let c = sample(false);
        let conf = opencode_config(&c, &paths(false));
        assert!(conf["providers"]["support"]["models"]["main"].get("limit").is_none());
        assert!(conf["providers"]["support"].get("compatibility").is_none());

        let v: AgentConfig = serde_json::from_value(json!({
            "model": { "format": "openai", "baseUrl": "https://api.moonshot.ai/v1", "apiKey": "k", "model": "kimi-k3.1-pro",
                       "vision": true, "context": 1048576, "maxOutput": 131072, "reasoningField": "reasoning_content" },
            "tools": { "hwinfoDir": "%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO" }
        }))
        .unwrap();
        assert!(v.validate().is_ok());
        assert_eq!(v.hwinfo_dir(), Some(r"%LOCALAPPDATA%\AfterSale\tools\HWiNFO"));
        let conf = opencode_config(&v, &paths(true));
        let prov = &conf["providers"]["support"];
        assert_eq!(prov["models"]["main"]["limit"], json!({ "context": 1048576, "output": 131072 }));
        assert_eq!(prov["compatibility"], json!({ "reasoningField": "reasoning_content" }));
        assert_eq!(prov["models"]["main"]["modelID"], "kimi-k3.1-pro");

        // only one of them / nulls / zero
        let one: AgentConfig = serde_json::from_value(json!({
            "model": { "format": "anthropic", "baseUrl": "https://api.minimax.io/anthropic/v1", "apiKey": "k", "model": "MiniMax-M4",
                       "context": null, "maxOutput": 262144.0, "reasoningField": null },
            "tools": null
        }))
        .unwrap();
        assert_eq!(one.model.context, None);
        assert_eq!(one.hwinfo_dir(), None);
        let conf = opencode_config(&one, &paths(false));
        assert_eq!(conf["providers"]["support"]["models"]["main"]["limit"], json!({ "output": 262144 }));
        assert!(conf["providers"]["support"].get("compatibility").is_none());
        let zero: AgentConfig = serde_json::from_value(json!({
            "model": { "format": "openai", "baseUrl": "https://x.example", "apiKey": "k", "model": "m", "context": 0, "reasoningField": " " },
            "tools": { "hwinfoDir": "" }
        }))
        .unwrap();
        assert_eq!(zero.model.context, None);
        assert_eq!(zero.model.reasoning_field(), None);
        assert_eq!(zero.hwinfo_dir(), None);
        assert!(opencode_config(&zero, &paths(false))["providers"]["support"]["models"]["main"].get("limit").is_none());
    }

    fn dsh_env(admin: bool) -> RulesEnv {
        RulesEnv {
            admin,
            with_mcp: false,
            hwinfo_dir: r"C:\Users\O'Neil\AppData\Local\AfterSale\tools\HWiNFO".into(),
            hwinfo_exe: "HWiNFO64.exe".into(),
            stress_dir: r"C:\Users\O'Neil\AppData\Local\AfterSale\components\stress\2-x64".into(),
            temp_dir: r"C:\Users\O'Neil\AppData\Local\AfterSale\dsh\tmp".into(),
        }
    }

    #[test]
    fn agent_kind_and_thinking_format() {
        // absent = OpenCode (3.4.0 controllers)
        assert_eq!(sample(false).kind(), AgentKind::Opencode);
        let c: AgentConfig = serde_json::from_value(json!({
            "agent": "dsh",
            "model": { "format": "openai", "baseUrl": "https://api.deepseek.com", "apiKey": "k", "model": "m", "thinkingFormat": "deepseek" },
            "targetVersion": "0.3.0-rc.2"
        }))
        .unwrap();
        assert_eq!(c.kind(), AgentKind::Dsh);
        assert_eq!(c.model.thinking_format(), Some("deepseek"));
        assert!(c.validate().is_ok());
        assert!(serde_json::from_value::<AgentConfig>(json!({
            "agent": "claude", "model": { "format": "openai", "baseUrl": "https://x.example", "apiKey": "k", "model": "m" }
        }))
        .is_err(), "unknown agent → invalid_json");
        let mut c2 = c.clone();
        for ok in ["zai", "chat-template", "a_b-9", " deepseek ", ""] {
            c2.model.thinking_format = Some(ok.into());
            assert!(c2.validate().is_ok(), "{ok}");
        }
        c2.model.thinking_format = None;
        assert!(c2.validate().is_ok());
        for bad in ["deep seek", "x;y", "中文", "a.b", &"x".repeat(65)] {
            c2.model.thinking_format = Some(bad.to_string());
            assert!(c2.validate().is_err(), "{bad}");
        }
        assert_eq!(AgentKind::parse(" DSH "), Some(AgentKind::Dsh));
        assert_eq!(AgentKind::parse("opencode"), Some(AgentKind::Opencode));
        assert_eq!(AgentKind::parse("x"), None);
        assert_eq!(serde_json::to_value(AgentKind::Dsh).unwrap(), json!("dsh"));
        // OpenCode ignores thinkingFormat
        let mut oc = sample(false);
        oc.model.thinking_format = Some("deepseek".into());
        assert!(!opencode_config(&oc, &paths(true)).to_string().contains("thinking"));
    }

    #[test]
    fn dsh_rules_differ_from_opencode_as_specified() {
        let c = sample(false);
        let md = dsh_persona(&c, &dsh_env(true));
        let sys = system_part(&md);
        for h in ["## 基本", "## Shell 命令", "## 畫面", "## 工作方法", "## HWiNFO", "## 壓力測試"] {
            assert!(sys.contains(h), "missing {h}");
        }
        // no UTF-8 prefix anywhere, no "garbled output → re-run" rule; the "never guess" sentence stays
        assert!(!md.contains(UTF8_PREFIX));
        assert!(!md.contains("亂碼"));
        assert!(md.contains("絕對不要猜測或捏造輸出、錯誤訊息或檢查結果。"));
        // DSH's texts for refused commands
        assert!(md.contains("`Blocked by AfterSale policy`") && md.contains("`the user rejected tool`"));
        assert!(!md.contains("Blocked by configuration policy"));
        // Computer Use instead of Windows-MCP
        assert!(md.contains("`cua_run_code`") && md.contains("「允許」") && md.contains("`SESSION_LOCKED`") && md.contains("UAC"));
        assert!(!md.contains("windows-mcp") && !md.contains("Snapshot"));
        assert!(md.contains("看不到圖片") && md.contains("輔助功能樹") && md.contains("不要要求截圖"));
        assert!(!dsh_persona(&sample(true), &dsh_env(true)).contains("看不到圖片"), "vision model: no text-only note");
        // examples without prefix, WorkRoot under DSH's TEMP
        let cmd = "`powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\components\\stress\\2-x64\\stress-run.ps1' -Seconds 600 -Tests cpu,ram,ssd -HwinfoDir 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\tools\\HWiNFO' -WorkRoot 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\dsh\\tmp\\AfterSaleStress'`";
        assert!(md.contains(cmd), "exact command line:\n{md}");
        assert!(md.contains("`Start-Process 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\tools\\HWiNFO\\HWiNFO64.exe' -ArgumentList '-l\"C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\dsh\\tmp\\hwinfo-1.csv\""));
        assert!(md.contains("提前停止：`New-Item -ItemType File -Force 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\dsh\\tmp\\AfterSaleStress\\STOP'`"));
        // every other section as in 3.4.0
        let oc = agents_md(&c, &env(true, true));
        for t in ["先唯讀", "「已證實」「較可能」或「待驗證」", "「傳送 HWiNFO」", "不要修改 HWiNFO64.INI", "背景執行（background）", "「未實測」", "不要讀出或顯示金鑰檔 HWiNFO64_KEY.txt 的內容", "系統管理員權限執行"] {
            assert!(oc.contains(t) && md.contains(t), "{t}");
        }
        assert!(dsh_persona(&c, &dsh_env(false)).contains("你沒有管理員權限"));
        assert!(md.ends_with("先用命令，再用畫面。\n"));
    }

    #[test]
    fn dsh_rules_length() {
        for (vision, admin) in [(false, false), (true, true), (false, true), (true, false)] {
            let md = dsh_persona(&sample(vision), &dsh_env(admin));
            let n = system_part(&md).lines().count() + 1; // + the staff rules header
            assert!(n <= 120, "{n} lines");
        }
        let mut c = sample(false);
        c.rules = " ".into();
        assert!(!dsh_persona(&c, &dsh_env(true)).contains(STAFF_RULES_HEADER));
    }

    #[test]
    fn opencode_rules_unchanged_by_the_refactor() {
        // 3.4.0 text, character for character (the DSH variant must not leak into OpenCode's AGENTS.md)
        let md = agents_md(&sample(false), &env(false, true));
        assert!(md.contains(&format!("- 每一條 shell 命令都必須以 `{UTF8_PREFIX}` 開頭（中文 Windows 的 PowerShell 預設不是 UTF-8 輸出，不加會亂碼）。例如：`{UTF8_PREFIX} Get-ChildItem C:\\`\n")));
        assert!(md.contains("- 如果命令輸出出現 `?`、`�` 或亂碼，表示你忘了加上面的前綴：加上前綴重新執行。絕對不要猜測或捏造輸出、錯誤訊息或檢查結果。\n"));
        assert!(md.contains("- 命令被拒絕（Permission denied 或 Blocked by configuration policy）時，不要換別的寫法繞過，向客服說明原因並等待指示。\n"));
        assert!(!md.contains("cua_run_code") && !md.contains("AfterSale policy"));
        assert!(md.contains("\n# 客服規則（由控制端下發）\n\n先用命令，再用畫面。\n"));
    }

    #[test]
    fn invalid_new_fields() {
        let mut c = sample(false);
        c.model.reasoning_field = Some("content".into());
        assert!(c.validate().is_err(), "reserved OpenAI field");
        c.model.reasoning_field = Some("reasoning content".into());
        assert!(c.validate().is_err());
        c.model.reasoning_field = Some("reasoning".into());
        assert!(c.validate().is_ok());
        c.model.context = Some(MAX_TOKENS + 1);
        assert!(c.validate().is_err());
        let mut c = sample(false);
        c.tools = Some(ToolsConfig { hwinfo_dir: Some("C:\\a\nb".into()) });
        assert!(c.validate().is_err());
        assert!(serde_json::from_value::<AgentConfig>(json!({
            "model": { "format": "openai", "baseUrl": "https://x.example", "apiKey": "k", "model": "m", "context": "big" }
        }))
        .is_err());
    }
}
