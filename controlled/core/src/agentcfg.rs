//! `AgentConfig` (contract §3) → OpenCode 2.4.3 V2 configuration + `AGENTS.md`.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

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
                "models": {
                    MODEL_KEY: {
                        "modelID": model_id,
                        "name": model_id,
                        "capabilities": { "input": input }
                    }
                }
            }
        },
        "policies": policies(cfg, with_mcp),
        "permissions": permissions(cfg, with_mcp),
    });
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

/// `AGENTS.md`: our system rules first, then the staff-editable rules from the controller.
pub fn agents_md(cfg: &AgentConfig, admin: bool, with_mcp: bool) -> String {
    let mut s = String::new();
    s.push_str("# 系統規則（由被控端程式自動加入，優先於後面的規則）\n\n");
    s.push_str("- 你在客戶的 Windows 電腦上工作，由售後客服遠端指揮。一律用繁體中文回答客服。\n");
    s.push_str("- Shell 是 Windows PowerShell 5.1（不是 bash、不是 cmd），請用 PowerShell 語法。\n");
    s.push_str(&format!(
        "- 每一條 shell 命令都必須以 `{UTF8_PREFIX}` 開頭（中文 Windows 的 PowerShell 預設不是 UTF-8 輸出，不加會亂碼）。例如：`{UTF8_PREFIX} Get-ChildItem C:\\`\n"
    ));
    s.push_str("- 如果命令輸出出現 `?`、`�` 或亂碼，表示你忘了加上面的前綴：加上前綴重新執行。絕對不要猜測或捏造輸出、錯誤訊息或檢查結果。\n");
    if admin {
        s.push_str("- 被控端程式以系統管理員權限執行，你的命令也有管理員權限：修改系統前務必先說明影響。\n");
    } else {
        s.push_str("- 你沒有管理員權限：需要管理員權限的操作（例如修改系統服務、HKLM 登錄、系統檔、建立還原點）會失敗。請改用不需管理員權限的方法，做不到時直接告訴客服。\n");
    }
    if with_mcp {
        if cfg.model.vision {
            s.push_str("- 需要看畫面時，可以用 windows-mcp 的 Screenshot 或 Snapshot 工具；先用命令，命令做不到再操作畫面。\n");
        } else {
            s.push_str("- 你使用的模型只能讀文字、看不到圖片。需要看畫面時，用 windows-mcp 的 Snapshot 工具讀取介面文字樹（不要設定 use_vision=true，也不要要求截圖），再用 Click(label=編號)、Type 等工具操作。先用命令，命令做不到再操作畫面。\n");
        }
    } else if !cfg.model.vision {
        s.push_str("- 你使用的模型只能讀文字、看不到圖片。\n");
    }
    s.push_str("- 命令被拒絕（Permission denied 或 Blocked by configuration policy）時，不要換別的寫法繞過，向客服說明原因並等待指示。\n");
    s.push_str("- 不要自行重新開機、關機、登出或中斷網路；需要時先向客服說明並等候確認。\n");
    s.push_str("- 不要嘗試讀取、顯示或外傳環境變數中的金鑰與密碼。\n");
    let rules = cfg.rules.trim();
    if !rules.is_empty() {
        s.push_str("\n# 客服規則（由控制端下發）\n\n");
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

    #[test]
    fn agents_md_contents() {
        let c = sample(false);
        let md = agents_md(&c, false, true);
        assert!(md.contains(UTF8_PREFIX));
        assert!(md.contains("你沒有管理員權限"));
        assert!(md.contains("看不到圖片"));
        assert!(md.contains("繁體中文"));
        assert!(md.ends_with("先用命令，再用畫面。\n"));
        let md = agents_md(&sample(true), true, true);
        assert!(md.contains("系統管理員權限執行"));
        assert!(md.contains("Screenshot"));
        assert!(!md.contains("看不到圖片"));
    }
}
