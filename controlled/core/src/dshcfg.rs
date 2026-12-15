//! (3.5.0) `AgentConfig` → the `--patch` overlay for DeepSeek Harness `dsh web` (`@deepseek-ai/dsh@0.3.0-rc.2`),
//! spec 3.5.0 §3.3, research `docs/research/dsh.md` (skeleton `dsh-prototype/aftersale.patch.yml`, VM-verified).
//!
//! The overlay is a YAML patch list (`- id: <row>` + `config:` / `disabled:`, `- insert: [...]`). A patch row
//! replaces the whole `config` of the row it names, and rows pinned here cannot be changed from DSH's web UI.
//! Row ids checked against `dsh web --dump-config` of 0.3.0-rc.2.
//!
//! The API key is never in the overlay: pi-ai reads it from the environment variable named in `apiKeyEnv`
//! ([`API_KEY_ENV`], set by the controlled program; DSH removes variables named `*KEY*` from tool processes).

use serde_json::{json, Map, Value};

use crate::agentcfg::{AgentConfig, DefaultAction, Effect, ModelFormat};

/// Environment variable carrying the model API key into DSH (only its name is in the overlay).
pub const API_KEY_ENV: &str = "AS_MODEL_API_KEY";
/// DSH's own DeepSeek adapter is not used; it is pointed at a variable nobody sets.
pub const UNUSED_KEY_ENV: &str = "AS_UNUSED_KEY";
/// pi-ai route id of our model (the readiness check expects it as the catalog default).
pub const PROVIDER_ID: &str = "support";
/// Our only permission preset / agent preset.
pub const PERMISSION_PRESET: &str = "support";
pub const AGENT_PRESET: &str = "aftersale";
/// File names in the per-connection folder `dsh\conn-<rand>\`.
pub const OVERLAY_FILE: &str = "aftersale.patch.yml";
pub const GUARD_FILE: &str = "aftersale-guard.mjs";
/// The guard plugin (spec §4; written next to the overlay at every start, loaded by absolute path).
pub const GUARD_PLUGIN: &str = include_str!("../assets/dsh/aftersale-guard.mjs");
/// DSH's "预览版说明" notice version (`packages/client/ui-settings-models/src/onboarding-copy.ts`): pre-acknowledged.
pub const WELCOME_NOTICE_VERSION: &str = "2026-09-28.1";
/// Protected names for the guard (case-insensitive substrings of shell text / paths).
pub const PROTECT_NAMES: [&str; 1] = ["HWiNFO64_KEY"];
/// pi-ai `compat.thinkingFormat` values of 0.3.0-rc.2 (`packages/llm/llm-pi-ai/src/catalog.ts`). Any other value
/// would make DSH refuse the whole overlay at start, so it is left out (logged by the caller).
pub const THINKING_FORMATS: [&str; 11] = [
    "openai", "deepseek", "openrouter", "together", "baseten", "zai", "qwen", "chat-template", "qwen-chat-template",
    "string-thinking", "ant-ling",
];
/// Helper of DSH's Computer Use inside the bundle (npm ships only the x64 build; ARM64-native Node needs it named
/// explicitly as `cua-windows.helperPath`, it runs under emulation).
pub const CUA_HELPER_REL: &str = r"app\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64\dsh-cua-windows.exe";
/// `bin.js` of DSH inside the bundle, and Node.
pub const DSH_BIN_REL: &str = r"app\node_modules\@deepseek-ai\dsh\lib\bin.js";
pub const NODE_REL: &str = r"node\node.exe";
/// Workspace below `workspace-controller.documentsDirectory` (DSH's own layout, `default-directory.ts`).
pub const WORKSPACE_REL: &str = r"deepseek-harness\default-workspace";

/// Paths the overlay needs (all absolute, expanded, Windows separators).
#[derive(Debug, Clone)]
pub struct DshPaths {
    /// `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` (a customer's PowerShell 7 must not be picked).
    pub powershell: String,
    /// `%LOCALAPPDATA%\AfterSale\dsh\docs` → `workspace-controller.documentsDirectory`.
    pub docs_dir: String,
    /// `…\dsh\docs\deepseek-harness\default-workspace` → `sandbox-policy.workspaceRoot`.
    pub workspace: String,
    /// `…\dsh\conn-<rand>\aftersale-guard.mjs`.
    pub guard_plugin: String,
    /// HWiNFO folder of this config (expanded): protected by the guard.
    pub hwinfo_dir: String,
    /// `cua-windows.helperPath`: the x64 helper on ARM64 (`None` on x64, where DSH finds it itself).
    pub cua_helper: Option<String>,
}

/// Base URL for pi-ai: Anthropic format without a trailing `/v1` (pi-ai appends `/v1/messages`; with it requests
/// went to `/v1/v1/messages`, research Q3); OpenAI format as given (pi-ai appends `/chat/completions`).
pub fn provider_base_url(cfg: &AgentConfig) -> String {
    let u = cfg.model.base_url.trim().trim_end_matches('/');
    match cfg.model.format {
        ModelFormat::Openai => u.to_string(),
        ModelFormat::Anthropic => {
            let lower = u.to_ascii_lowercase();
            if lower.ends_with("/v1") {
                u[..u.len() - 3].trim_end_matches('/').to_string()
            } else {
                u.to_string()
            }
        }
    }
}

/// The thinking format written into the overlay (known values only).
pub fn thinking_format(cfg: &AgentConfig) -> Option<&str> {
    cfg.model.thinking_format().filter(|f| THINKING_FORMATS.contains(f))
}

/// `persona.prefix` is a template: complete `{{name}}` groups are interpolated strictly and an unknown one makes
/// every model request fail (`packages/core/system-prompt/src/index.ts` `interpolate`). Staff rules are free text,
/// so no `{{` may survive.
pub fn template_safe(text: &str) -> String {
    let mut s = text.to_string();
    while s.contains("{{") {
        s = s.replace("{{", "{ {");
    }
    s
}

/// Tools a session must offer (sorted), spec §3.3: pwsh / fs / jobs / ask_user_question / todo / `cua_run_code`,
/// `read_image` only for vision models.
pub fn expected_tools(vision: bool) -> Vec<&'static str> {
    let mut v = vec![
        "apply_patch", "ask_user_question", "cua_run_code", "edit", "glob", "grep", "job_kill", "job_list", "job_output",
        "pwsh", "read", "todo_write", "write",
    ];
    if vision {
        v.push("read_image");
    }
    v.sort_unstable();
    v
}

fn row_config(id: &str, config: Value) -> Value {
    json!({ "id": id, "config": config })
}

fn row_disabled(id: &str) -> Value {
    json!({ "id": id, "disabled": true })
}

/// Guard config (spec §4.1): danger list in the 3.4.0 order (allow… ask… deny…; last match wins), default action,
/// protected names and folders.
fn guard_config(cfg: &AgentConfig, paths: &DshPaths) -> Value {
    let mut rules = Vec::new();
    for effect in [Effect::Allow, Effect::Ask, Effect::Deny] {
        for d in cfg.danger.iter().filter(|d| d.action == effect) {
            rules.push(json!({ "pattern": d.pattern.trim(), "action": effect.as_str() }));
        }
    }
    let default = match cfg.default_action {
        DefaultAction::Allow => "allow",
        DefaultAction::Ask => "ask",
    };
    let mut dirs = Vec::new();
    let d = paths.hwinfo_dir.trim().trim_end_matches(['\\', '/']);
    if !d.is_empty() {
        dirs.push(json!(d));
    }
    json!({ "defaultAction": default, "rules": rules, "protectNames": PROTECT_NAMES, "protectDirs": dirs })
}

/// The overlay as a patch list. `persona` = system rules (+ staff rules), from `agentcfg::dsh_persona`.
pub fn overlay(cfg: &AgentConfig, paths: &DshPaths, persona: &str) -> Value {
    let model_id = cfg.model.model.trim();
    let mut model = Map::new();
    model.insert("id".into(), json!(model_id));
    if let Some(c) = cfg.model.context {
        model.insert("contextWindow".into(), json!(c));
    }
    if let Some(o) = cfg.model.max_output {
        model.insert("maxTokens".into(), json!(o));
    }
    model.insert("input".into(), if cfg.model.vision { json!(["text", "image"]) } else { json!(["text"]) });
    let mut provider = Map::new();
    provider.insert("displayName".into(), json!("Support Model"));
    provider.insert("apiKeyEnv".into(), json!(API_KEY_ENV));
    provider.insert(
        "api".into(),
        json!(match cfg.model.format {
            ModelFormat::Openai => "openai-completions",
            ModelFormat::Anthropic => "anthropic-messages",
        }),
    );
    provider.insert("baseURL".into(), json!(provider_base_url(cfg)));
    if let Some(f) = thinking_format(cfg) {
        provider.insert("compat".into(), json!({ "thinkingFormat": f }));
    }
    provider.insert("models".into(), json!([Value::Object(model)]));

    let mut cua_windows = Map::new();
    cua_windows.insert("agentPreset".into(), json!("ptc")); // restated: a patch replaces the whole config
    if let Some(h) = &paths.cua_helper {
        cua_windows.insert("helperPath".into(), json!(h));
    }

    let mut rows = vec![
        // ── model: one pi-ai route; DeepSeek's own adapter is never used ──
        row_config("llm-pi-ai", json!({ "providers": { PROVIDER_ID: Value::Object(provider) } })),
        row_config("agent-default-model", json!({ "provider": PROVIDER_ID, "model": model_id })),
        row_config("llm-deepseek", json!({ "apiKeyEnv": UNUSED_KEY_ENV, "baseURL": "https://api.deepseek.com/anthropic" })),
        row_disabled("llm-deepseek-account"),
        row_disabled("deepseek-account"),
        row_config("session-log-deepseek", json!({ "enabled": false })),
        row_config("plugin-package-inventory-deepseek", json!({ "enabled": false })),
        // ── shell, permissions, workspace ──
        row_config("pwsh-sandbox", json!({ "pwshPath": paths.powershell })),
        row_config("sandbox-policy", json!({ "mode": "danger-full-access", "workspaceRoot": paths.workspace })),
        row_config("approval", json!({ "policy": "ask" })),
        row_config(
            "permission",
            json!({
                "presets": { PERMISSION_PRESET: { "sandbox": "danger-full-access", "approval": "ask", "name": "AfterSale",
                                                  "description": "Full access; the danger list asks or denies." } },
                "defaultPreset": PERMISSION_PRESET
            }),
        ),
        row_config("workspace-controller", json!({ "documentsDirectory": paths.docs_dir })),
        // ── one locked-down agent preset ──
        json!({ "insert": [{
            "id": "preset-aftersale",
            "name": "@deepseek-ai/dsh-agent-preset",
            "config": {
                "id": AGENT_PRESET,
                "order": 0,
                "plugins": [
                    { "id": "persona", "name": "@deepseek-ai/dsh-persona", "config": { "prefix": template_safe(persona) } },
                    { "id": "agent-instructions", "name": "@deepseek-ai/dsh-agent-instructions",
                      "config": { "maxBytes": 65536, "instructionFileCandidates": [], "localInstructionFileCandidates": [] } },
                    { "id": "time-context", "name": "@deepseek-ai/dsh-time-context" },
                    { "id": "tool-pwsh", "name": "@deepseek-ai/dsh-tool-pwsh" },
                    { "id": "tool-fs", "name": "@deepseek-ai/dsh-tool-fs", "config": { "readImage": cfg.model.vision } },
                    { "id": "tool-fs-search", "name": "@deepseek-ai/dsh-tool-fs-search", "config": { "sampleOverCapGlobResults": false } },
                    { "id": "tool-jobs", "name": "@deepseek-ai/dsh-tool-jobs" },
                    { "id": "tool-ask-user", "name": "@deepseek-ai/dsh-tool-ask-user" },
                    { "id": "tool-todo", "name": "@deepseek-ai/dsh-tool-todo", "config": { "allowParallelInProgress": true } },
                    { "id": "compaction", "name": "cordis:group", "group": true,
                      "isolate": { "compaction": true, "toolResultPruner": true },
                      "config": [
                          { "id": "compaction-basic", "name": "@deepseek-ai/dsh-compaction-basic" },
                          { "id": "command-compact", "name": "@deepseek-ai/dsh-command-compact" },
                          { "id": "tool-result-pruner", "name": "@deepseek-ai/dsh-compaction-tool-result-pruner",
                            "config": { "thresholdChars": 8192, "headChars": 4096, "tailChars": 1024 } }
                      ] }
                ]
            }
        }] }),
        row_config("agent-preset-registry", json!({ "default": AGENT_PRESET })),
    ];
    for p in ["preset-standard", "preset-chat", "preset-ptc", "preset-minimal", "preset-cordis"] {
        rows.push(row_disabled(p));
    }
    // ── danger list + HWiNFO key protection (our plugin; DSH has no such rules) ──
    rows.push(json!({ "insert": [{ "id": "aftersale-guard", "name": paths.guard_plugin.replace('\\', "/"),
                                   "config": guard_config(cfg, paths) }] }));
    // ── Computer Use: always on in DSH mode ──
    rows.push(row_config("ui-cua", json!({ "enabled": true, "blockSystemInput": true })));
    rows.push(row_config("cua-windows", Value::Object(cua_windows)));
    // ── UI and features we do not want; anything reaching the network or the customer's desktop ──
    rows.push(row_config("ui-settings-general", json!({ "welcomeNoticeVersion": WELCOME_NOTICE_VERSION })));
    for id in [
        "hmr",
        "plugin-manager",
        "harness-dev-context",
        "remote-connection",
        "ui-settings-account",
        "ui-account-notifications",
        "deepseek-chat-import",
        "schedule",
        "ui-schedule",
        "terminal-controller",
        "ui-sidebar-terminal",
        "open-in-app",
        "ui-open-in-app",
        "web-fetch-http",
        "web-deepseek-api",
        "web-search-deepseek",
        // LibreOffice is not in our bundle
        "office-kit",
        "skill-office",
        "ui-sidebar-documentpreview",
        // these four wait for pluginManager (startup warning otherwise)
        "creation-recommendations",
        "client-ui-creation-recommendations",
        "plugin-recommendations",
        "client-ui-plugin-recommendations",
    ] {
        rows.push(row_disabled(id));
    }
    rows.push(row_config("mcp-manager", json!({ "servers": {} })));
    rows.push(row_config("ui-plugin-manager", json!({ "registryProbeEnabled": false })));
    rows.push(row_config("ui-settings-models", json!({ "credentialOnboarding": false })));
    Value::Array(rows)
}

/// Every row id the overlay targets or inserts (for checking against `--dump-config`).
pub fn row_ids(overlay: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for r in overlay.as_array().into_iter().flatten() {
        if let Some(id) = r.get("id").and_then(Value::as_str) {
            out.push(id.to_string());
        }
        for i in r.get("insert").and_then(Value::as_array).into_iter().flatten() {
            if let Some(id) = i.get("id").and_then(Value::as_str) {
                out.push(id.to_string());
            }
        }
    }
    out
}

/// The overlay file: a comment header plus the patch list as block YAML. Strings are written as JSON
/// double-quoted scalars (valid YAML 1.2, which DSH's `yaml` parser reads), so no value can turn into a tag,
/// an anchor, a number or a `!!js` expression.
pub fn overlay_yaml(cfg: &AgentConfig, paths: &DshPaths, persona: &str) -> String {
    let mut out = String::from(
        "# AfterSale overlay for `dsh web` — generated by the controlled program for one connection (spec 3.5.0 §3.3).\n\
         # The model API key is not in this file (env AS_MODEL_API_KEY).\n",
    );
    emit(&overlay(cfg, paths, persona), 0, &mut out);
    out
}

fn scalar(v: &Value) -> String {
    // serde_json escapes control characters; everything else stays UTF-8.
    v.to_string()
}

fn plain_key(k: &str) -> bool {
    !k.is_empty()
        && k.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn key_text(k: &str) -> String {
    if plain_key(k) {
        k.to_string()
    } else {
        Value::String(k.to_string()).to_string()
    }
}

fn is_scalar_or_empty(v: &Value) -> bool {
    match v {
        Value::Array(a) => a.is_empty() || a.iter().all(|x| !x.is_array() && !x.is_object()),
        Value::Object(o) => o.is_empty(),
        _ => true,
    }
}

/// Inline form of a scalar, an empty container or an array of scalars (flow style).
fn inline(v: &Value) -> String {
    match v {
        Value::Array(a) => format!("[{}]", a.iter().map(scalar).collect::<Vec<_>>().join(", ")),
        Value::Object(_) => "{}".into(),
        _ => scalar(v),
    }
}

/// Keys in a readable order: a row's `id` / `name` / `disabled` first, `config` last, the rest alphabetically.
fn ordered(o: &Map<String, Value>) -> Vec<(&String, &Value)> {
    const FIRST: [&str; 6] = ["id", "name", "disabled", "insert", "group", "isolate"];
    let rank = |k: &str| FIRST.iter().position(|f| *f == k).unwrap_or(if k == "config" { FIRST.len() + 1 } else { FIRST.len() });
    let mut v: Vec<(&String, &Value)> = o.iter().collect();
    v.sort_by(|a, b| rank(a.0).cmp(&rank(b.0)).then_with(|| a.0.cmp(b.0)));
    v
}

fn emit(v: &Value, indent: usize, out: &mut String) {
    let pad = " ".repeat(indent);
    match v {
        Value::Array(a) if !is_scalar_or_empty(v) => {
            for item in a {
                if item.is_object() && !is_scalar_or_empty(item) {
                    // "- key: value" with the following keys aligned under the first one
                    let mut first = true;
                    for (k, val) in ordered(item.as_object().unwrap()) {
                        let lead = if first { format!("{pad}- ") } else { format!("{pad}  ") };
                        first = false;
                        emit_entry(&lead, k, val, indent + 2, out);
                    }
                } else if is_scalar_or_empty(item) {
                    out.push_str(&format!("{pad}- {}\n", inline(item)));
                } else {
                    out.push_str(&format!("{pad}-\n"));
                    emit(item, indent + 2, out);
                }
            }
        }
        Value::Object(o) if !o.is_empty() => {
            for (k, val) in ordered(o) {
                emit_entry(&pad, k, val, indent, out);
            }
        }
        _ => out.push_str(&format!("{pad}{}\n", inline(v))),
    }
}

fn emit_entry(lead: &str, k: &str, val: &Value, indent: usize, out: &mut String) {
    if is_scalar_or_empty(val) {
        out.push_str(&format!("{lead}{}: {}\n", key_text(k), inline(val)));
    } else {
        out.push_str(&format!("{lead}{}:\n", key_text(k)));
        emit(val, indent + 2, out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agentcfg::{dsh_persona, RulesEnv};

    fn cfg(v: Value) -> AgentConfig {
        serde_json::from_value(v).unwrap()
    }

    fn sample() -> AgentConfig {
        cfg(json!({
            "agent": "dsh",
            "model": { "format": "openai", "baseUrl": "https://api.deepseek.com", "apiKey": "sk-secret-123",
                       "model": "deepseek-v4-pro", "vision": false, "context": 1048576, "maxOutput": 65536,
                       "thinkingFormat": "deepseek", "reasoningField": "reasoning_content" },
            "rules": "先用命令。",
            "danger": [
                { "pattern": "Remove-Item *", "action": "deny" },
                { "pattern": "Get-ChildItem *", "action": "allow" },
                { "pattern": "Stop-Process *", "action": "ask" },
                { "pattern": " rm * ", "action": "deny" }
            ],
            "defaultAction": "allow",
            "targetVersion": "0.3.0-rc.2"
        }))
    }

    fn paths(arm: bool) -> DshPaths {
        DshPaths {
            powershell: r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe".into(),
            docs_dir: r"C:\Users\u\AppData\Local\AfterSale\dsh\docs".into(),
            workspace: r"C:\Users\u\AppData\Local\AfterSale\dsh\docs\deepseek-harness\default-workspace".into(),
            guard_plugin: r"C:\Users\u\AppData\Local\AfterSale\dsh\conn-ab12\aftersale-guard.mjs".into(),
            hwinfo_dir: r"C:\Users\u\AppData\Local\AfterSale\tools\HWiNFO\".into(),
            cua_helper: arm.then(|| format!(r"C:\Users\u\AppData\Local\AfterSale\components\dsh\0.3.0-rc.2-arm64\{CUA_HELPER_REL}")),
        }
    }

    fn row<'a>(o: &'a Value, id: &str) -> &'a Value {
        o.as_array().unwrap().iter().find(|r| r["id"] == id).unwrap_or_else(|| panic!("row {id}"))
    }

    fn inserted<'a>(o: &'a Value, id: &str) -> &'a Value {
        o.as_array()
            .unwrap()
            .iter()
            .filter_map(|r| r.get("insert").and_then(Value::as_array))
            .flatten()
            .find(|r| r["id"] == id)
            .unwrap_or_else(|| panic!("insert {id}"))
    }

    fn preset_plugins(o: &Value) -> Vec<String> {
        inserted(o, "preset-aftersale")["config"]["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn model_route_openai() {
        let c = sample();
        let o = overlay(&c, &paths(false), "RULES");
        let p = &row(&o, "llm-pi-ai")["config"]["providers"]["support"];
        assert_eq!(p["apiKeyEnv"], API_KEY_ENV);
        assert_eq!(p["api"], "openai-completions");
        assert_eq!(p["baseURL"], "https://api.deepseek.com");
        assert_eq!(p["compat"], json!({ "thinkingFormat": "deepseek" }));
        assert_eq!(p["models"], json!([{ "id": "deepseek-v4-pro", "contextWindow": 1048576, "maxTokens": 65536, "input": ["text"] }]));
        assert_eq!(row(&o, "agent-default-model")["config"], json!({ "provider": "support", "model": "deepseek-v4-pro" }));
        assert_eq!(row(&o, "llm-deepseek")["config"]["apiKeyEnv"], UNUSED_KEY_ENV);
        // reasoningField is ignored in DSH mode (pi-ai echoes reasoning_content by itself)
        assert!(!o.to_string().contains("reasoningField") && !o.to_string().contains("reasoning_content"));
        // never the key
        assert!(!o.to_string().contains("sk-secret-123"));
        assert!(!overlay_yaml(&c, &paths(false), "RULES").contains("sk-secret-123"));
    }

    #[test]
    fn model_route_anthropic_and_defaults() {
        let c = cfg(json!({ "agent": "dsh",
            "model": { "format": "anthropic", "baseUrl": "https://api.minimax.io/anthropic/v1/", "apiKey": "k", "model": "MiniMax-M4",
                       "vision": true, "context": null, "maxOutput": 0, "thinkingFormat": null } }));
        let o = overlay(&c, &paths(false), "");
        let p = &row(&o, "llm-pi-ai")["config"]["providers"]["support"];
        assert_eq!(p["api"], "anthropic-messages");
        assert_eq!(p["baseURL"], "https://api.minimax.io/anthropic", "no /v1: pi-ai appends /v1/messages");
        assert!(p.get("compat").is_none());
        assert_eq!(p["models"], json!([{ "id": "MiniMax-M4", "input": ["text", "image"] }]), "null context/maxOutput → pi-ai defaults");
        for (u, want) in [
            ("https://x.example/anthropic", "https://x.example/anthropic"),
            ("https://x.example/anthropic/V1", "https://x.example/anthropic"),
            ("https://x.example/v1", "https://x.example"),
            ("https://x.example/v10", "https://x.example/v10"),
        ] {
            let mut a = c.clone();
            a.model.base_url = u.into();
            assert_eq!(provider_base_url(&a), want, "{u}");
        }
        // OpenAI format: as given (trailing slash only)
        let mut b = sample();
        b.model.base_url = "https://api.moonshot.ai/v1/".into();
        assert_eq!(provider_base_url(&b), "https://api.moonshot.ai/v1");
        // unknown thinking format: left out (DSH would refuse the overlay)
        b.model.thinking_format = Some("my-format".into());
        assert!(b.validate().is_ok());
        assert!(row(&overlay(&b, &paths(false), ""), "llm-pi-ai")["config"]["providers"]["support"].get("compat").is_none());
        b.model.thinking_format = Some(" zai ".into());
        assert_eq!(thinking_format(&b), Some("zai"));
    }

    #[test]
    fn permissions_workspace_and_shell() {
        let o = overlay(&sample(), &paths(false), "");
        assert_eq!(row(&o, "pwsh-sandbox")["config"]["pwshPath"], r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        assert_eq!(row(&o, "sandbox-policy")["config"]["mode"], "danger-full-access");
        assert_eq!(
            row(&o, "sandbox-policy")["config"]["workspaceRoot"],
            r"C:\Users\u\AppData\Local\AfterSale\dsh\docs\deepseek-harness\default-workspace"
        );
        assert_eq!(row(&o, "approval")["config"]["policy"], "ask");
        let perm = &row(&o, "permission")["config"];
        assert_eq!(perm["presets"].as_object().unwrap().len(), 1, "one preset only");
        assert_eq!(perm["presets"]["support"]["name"], "AfterSale");
        assert_eq!(perm["presets"]["support"]["sandbox"], "danger-full-access");
        assert_eq!(perm["presets"]["support"]["approval"], "ask");
        assert_eq!(perm["defaultPreset"], "support");
        assert_eq!(row(&o, "workspace-controller")["config"]["documentsDirectory"], r"C:\Users\u\AppData\Local\AfterSale\dsh\docs");
    }

    #[test]
    fn preset_tools_and_instructions() {
        let o = overlay(&sample(), &paths(false), "RULES");
        assert_eq!(
            preset_plugins(&o),
            ["persona", "agent-instructions", "time-context", "tool-pwsh", "tool-fs", "tool-fs-search", "tool-jobs", "tool-ask-user", "tool-todo", "compaction"]
        );
        let plugins = &inserted(&o, "preset-aftersale")["config"]["plugins"];
        assert_eq!(plugins[0]["config"]["prefix"], "RULES");
        assert_eq!(plugins[1]["config"]["instructionFileCandidates"], json!([]));
        assert_eq!(plugins[1]["config"]["localInstructionFileCandidates"], json!([]));
        assert_eq!(plugins[4]["config"]["readImage"], false, "text-only model: no read_image");
        let mut v = sample();
        v.model.vision = true;
        assert_eq!(inserted(&overlay(&v, &paths(false), ""), "preset-aftersale")["config"]["plugins"][4]["config"]["readImage"], true);
        assert_eq!(row(&o, "agent-preset-registry")["config"]["default"], "aftersale");
        for p in ["preset-standard", "preset-chat", "preset-ptc", "preset-minimal", "preset-cordis"] {
            assert_eq!(row(&o, p)["disabled"], true, "{p}");
        }
        // no skills, web tools, plugin manager, sub-agents, schedules in our preset
        let text = inserted(&o, "preset-aftersale").to_string();
        for t in ["skill", "tool-web", "plugin-manager", "subagent", "schedule", "delegation", "workflow", "goal"] {
            assert!(!text.contains(t), "{t}");
        }
        assert_eq!(expected_tools(false).len(), 13);
        assert!(expected_tools(true).contains(&"read_image") && !expected_tools(false).contains(&"read_image"));
    }

    #[test]
    fn guard_plugin_rows() {
        let o = overlay(&sample(), &paths(false), "");
        let g = inserted(&o, "aftersale-guard");
        assert_eq!(g["name"], "C:/Users/u/AppData/Local/AfterSale/dsh/conn-ab12/aftersale-guard.mjs");
        assert_eq!(g["config"]["defaultAction"], "allow");
        // 3.4.0 order: allow… ask… deny… (last match wins), patterns trimmed
        assert_eq!(
            g["config"]["rules"],
            json!([
                { "pattern": "Get-ChildItem *", "action": "allow" },
                { "pattern": "Stop-Process *", "action": "ask" },
                { "pattern": "Remove-Item *", "action": "deny" },
                { "pattern": "rm *", "action": "deny" }
            ])
        );
        assert_eq!(g["config"]["protectNames"], json!(["HWiNFO64_KEY"]));
        assert_eq!(g["config"]["protectDirs"], json!([r"C:\Users\u\AppData\Local\AfterSale\tools\HWiNFO"]));
        let mut a = sample();
        a.default_action = DefaultAction::Ask;
        a.danger.clear();
        let g = overlay(&a, &paths(false), "");
        assert_eq!(inserted(&g, "aftersale-guard")["config"]["defaultAction"], "ask");
        assert_eq!(inserted(&g, "aftersale-guard")["config"]["rules"], json!([]));
        // the plugin itself is compiled in (interface of spec §4.1)
        assert!(GUARD_PLUGIN.contains("export const name = 'aftersale-guard'"));
        assert!(GUARD_PLUGIN.contains("export function apply"));
    }

    #[test]
    fn computer_use_and_lockdown() {
        let o = overlay(&sample(), &paths(false), "");
        assert_eq!(row(&o, "ui-cua")["config"], json!({ "enabled": true, "blockSystemInput": true }));
        assert_eq!(row(&o, "cua-windows")["config"], json!({ "agentPreset": "ptc" }), "x64: DSH finds the helper itself");
        let arm = overlay(&sample(), &paths(true), "");
        let h = row(&arm, "cua-windows")["config"]["helperPath"].as_str().unwrap().to_string();
        assert!(h.ends_with(r"\native\bin\win-x64\dsh-cua-windows.exe") && h.contains(r"dsh\0.3.0-rc.2-arm64\app\node_modules"));
        assert_eq!(row(&o, "ui-settings-general")["config"]["welcomeNoticeVersion"], WELCOME_NOTICE_VERSION);
        for id in [
            "session-log-deepseek", "plugin-package-inventory-deepseek",
        ] {
            assert_eq!(row(&o, id)["config"]["enabled"], false, "{id}");
        }
        for id in [
            "plugin-manager", "remote-connection", "terminal-controller", "ui-sidebar-terminal", "open-in-app", "ui-open-in-app",
            "web-fetch-http", "web-deepseek-api", "web-search-deepseek", "harness-dev-context", "deepseek-account",
            "llm-deepseek-account", "ui-settings-account", "ui-account-notifications", "hmr", "office-kit", "skill-office",
            "ui-sidebar-documentpreview",
        ] {
            assert_eq!(row(&o, id)["disabled"], true, "{id}");
        }
        assert_eq!(row(&o, "ui-plugin-manager")["config"]["registryProbeEnabled"], false);
        // every id once (a second patch of the same row would silently win)
        let ids = row_ids(&o);
        let mut sorted = ids.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), ids.len());
    }

    /// Row ids of `dsh web --dump-config` (0.3.0-rc.2) that the overlay patches; inserted ids must be new.
    #[test]
    fn row_ids_exist_in_dsh_0_3_0_rc_2() {
        let known = include_str!("../testdata/dsh-rows-0.3.0-rc.2.txt");
        let known: Vec<&str> = known.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).collect();
        let o = overlay(&sample(), &paths(true), "");
        let inserted: Vec<String> = o
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|r| r.get("insert").and_then(Value::as_array))
            .flatten()
            .map(|r| r["id"].as_str().unwrap().to_string())
            .collect();
        for id in row_ids(&o) {
            if inserted.contains(&id) {
                assert!(!known.contains(&id.as_str()), "inserted row {id} already exists in DSH");
            } else {
                assert!(known.contains(&id.as_str()), "row {id} does not exist in DSH 0.3.0-rc.2");
            }
        }
    }

    #[test]
    fn persona_is_template_safe() {
        assert_eq!(template_safe("a {{x}} b {{{y}}} c { d }"), "a { {x}} b { { {y}}} c { d }");
        assert!(!template_safe("{{{{{").contains("{{"));
        let mut c = sample();
        c.rules = "用 {{model}} 和 ${{env}}".into();
        let env = RulesEnv {
            admin: true,
            with_mcp: false,
            hwinfo_dir: r"C:\H\HWiNFO".into(),
            hwinfo_exe: "HWiNFO64.exe".into(),
            stress_dir: r"C:\S".into(),
            temp_dir: r"C:\T".into(),
        };
        let o = overlay(&c, &paths(false), &dsh_persona(&c, &env));
        let prefix = inserted(&o, "preset-aftersale")["config"]["plugins"][0]["config"]["prefix"].as_str().unwrap().to_string();
        assert!(!prefix.contains("{{"));
        assert!(prefix.contains("用 { {model}} 和 ${ {env}}"));
    }

    /// Minimal reader for the YAML subset we emit (block maps/lists, JSON scalars and flow arrays of scalars):
    /// proves the text round-trips to the same value.
    fn parse_yaml(text: &str) -> Value {
        let lines: Vec<(usize, String)> = text
            .lines()
            .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
            .map(|l| (l.len() - l.trim_start().len(), l.trim_start().to_string()))
            .collect();
        fn scalar(s: &str) -> Value {
            serde_json::from_str(s).unwrap_or_else(|e| panic!("scalar {s:?}: {e}"))
        }
        fn split_key(s: &str) -> (String, &str) {
            if s.starts_with('"') {
                let mut de = serde_json::Deserializer::from_str(s).into_iter::<String>();
                let k = de.next().unwrap().unwrap();
                let rest = &s[de.byte_offset()..];
                (k, rest.strip_prefix(':').unwrap())
            } else {
                let i = s.find(':').unwrap();
                (s[..i].to_string(), &s[i + 1..])
            }
        }
        fn block(lines: &[(usize, String)], i: &mut usize, ind: usize) -> Value {
            if lines[*i].1.starts_with("- ") || lines[*i].1 == "-" {
                let mut arr = Vec::new();
                while *i < lines.len() && lines[*i].0 == ind && (lines[*i].1.starts_with("- ") || lines[*i].1 == "-") {
                    let rest = lines[*i].1[1..].trim_start().to_string();
                    if rest.is_empty() {
                        *i += 1;
                        arr.push(block(lines, i, ind + 2));
                    } else if rest.starts_with('"') && !rest.contains("\":") || rest.starts_with('[') || rest.starts_with('{')
                        || !rest.contains(": ") && !rest.ends_with(':')
                    {
                        arr.push(scalar(&rest));
                        *i += 1;
                    } else {
                        // map item: rewrite the "- " line as a map line at ind + 2
                        let mut sub = lines.to_vec();
                        sub[*i] = (ind + 2, rest);
                        let mut j = *i;
                        let v = map(&sub, &mut j, ind + 2);
                        *i = j;
                        arr.push(v);
                    }
                }
                Value::Array(arr)
            } else {
                map(lines, i, ind)
            }
        }
        fn map(lines: &[(usize, String)], i: &mut usize, ind: usize) -> Value {
            let mut m = Map::new();
            while *i < lines.len() && lines[*i].0 == ind && !lines[*i].1.starts_with("- ") {
                let (k, rest) = split_key(&lines[*i].1);
                let rest = rest.trim();
                *i += 1;
                if rest.is_empty() {
                    let child_ind = lines[*i].0;
                    m.insert(k, block(lines, i, child_ind));
                } else {
                    m.insert(k, scalar(rest));
                }
            }
            Value::Object(m)
        }
        let mut i = 0;
        block(&lines, &mut i, 0)
    }

    #[test]
    fn yaml_round_trips() {
        let mut c = sample();
        c.danger.push(crate::agentcfg::DangerRule { pattern: "echo \"a: b\" # c 'd' \\ * ? 中文".into(), action: Effect::Ask });
        c.model.model = "model: with \"quotes\"\tand tab".into();
        let persona = "# 系統規則\n- 行 1：`x`\n  - 行 2 \"q\" 'p' \\ C:\\Users\n\n## 標題 {a}\n";
        for arm in [false, true] {
            let o = overlay(&c, &paths(arm), persona);
            let y = overlay_yaml(&c, &paths(arm), persona);
            assert!(y.starts_with("# AfterSale overlay"));
            assert_eq!(parse_yaml(&y), o, "YAML must round-trip:\n{y}");
            assert!(!y.contains("!!"), "no tags");
        }
    }

    #[test]
    fn big_danger_list_in_overlay() {
        let mut c = sample();
        c.danger = (0..20_000)
            .map(|i| crate::agentcfg::DangerRule { pattern: format!("cmd{i} *"), action: if i % 3 == 0 { Effect::Deny } else { Effect::Ask } })
            .collect();
        let y = overlay_yaml(&c, &paths(false), "R");
        assert!(y.len() > 500_000);
        assert_eq!(inserted(&overlay(&c, &paths(false), "R"), "aftersale-guard")["config"]["rules"].as_array().unwrap().len(), 20_000);
    }
}
