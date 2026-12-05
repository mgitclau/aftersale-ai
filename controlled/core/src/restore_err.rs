//! Restore-point result handling (BUG-10).
//!
//! The PowerShell script reports `RESULT:created`, `RESULT:skipped:<code>` or
//! `RESULT:failed:<fqid>|<hresult>|<diag>` where the pieces are language-independent identifiers
//! (PowerShell `FullyQualifiedErrorId`, the exception HRESULT as `0x…`, and flags measured by the script:
//! `policy`, `svc`, `noshadow`). The Windows message text (which is localized: it can be Simplified Chinese)
//! is never shown to the customer and never parsed; it only goes to the log.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreCause {
    /// System Restore / system protection is switched off (or its service is disabled).
    Disabled,
    /// Windows allows one restore point per 24 h and one was created already.
    Throttled,
    /// Access denied: the process is not allowed to create a restore point.
    NoAdmin,
    Other,
}

/// Outcome of the script, before turning it into the status the controller sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestoreOutcome {
    Created,
    Skipped(RestoreCause),
    Failed(RestoreCause),
}

impl RestoreCause {
    /// Customer-facing text (Traditional Chinese).
    pub fn message(self) -> &'static str {
        match self {
            RestoreCause::Disabled => "系統還原未啟用（Windows 的系統保護已關閉）",
            RestoreCause::Throttled => "24 小時內已建立過還原點，Windows 不允許再建立",
            RestoreCause::NoAdmin => "沒有管理員權限，無法建立還原點",
            RestoreCause::Other => "建立還原點失敗",
        }
    }
}

const HR_ACCESS_DENIED: u32 = 0x8007_0005;
const HR_SERVICE_DISABLED: u32 = 0x8007_0422; // HRESULT_FROM_WIN32(ERROR_SERVICE_DISABLED = 1058)
const HR_SERVICE_NOT_ACTIVE: u32 = 0x8007_0426; // 1062
const HR_PRIVILEGE_NOT_HELD: u32 = 0x8007_0522; // 1314

pub fn parse_hresult(s: &str) -> Option<u32> {
    let t = s.trim();
    let hex = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X"))?;
    u32::from_str_radix(hex, 16).ok()
}

/// Cause of a failed `Checkpoint-Computer` from language-independent facts only.
pub fn classify(fqid: &str, hresult: Option<u32>, diag: &str) -> RestoreCause {
    let id = fqid.trim().to_ascii_lowercase();
    let flags: Vec<&str> = diag.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    // Access problems first: with no rights the "disabled" flags are not reliable.
    if hresult == Some(HR_ACCESS_DENIED)
        || hresult == Some(HR_PRIVILEGE_NOT_HELD)
        || id.contains("unauthorizedaccess")
        || id.contains("accessdenied")
        || id.contains("privilege")
    {
        return RestoreCause::NoAdmin;
    }
    if id.starts_with("servicedisabled")
        || hresult == Some(HR_SERVICE_DISABLED)
        || hresult == Some(HR_SERVICE_NOT_ACTIVE)
        || flags.iter().any(|f| matches!(*f, "policy" | "svc" | "noshadow"))
    {
        return RestoreCause::Disabled;
    }
    RestoreCause::Other
}

/// Parses the `RESULT:` line the script printed. Anything unexpected is a plain failure.
pub fn parse_result(line: &str) -> RestoreOutcome {
    let Some(rest) = line.trim().strip_prefix("RESULT:") else {
        return RestoreOutcome::Failed(RestoreCause::Other);
    };
    if rest == "created" {
        return RestoreOutcome::Created;
    }
    if rest == "skipped" || rest.starts_with("skipped:") {
        // The 24 h throttle is the only reason the script reports a skip.
        return RestoreOutcome::Skipped(RestoreCause::Throttled);
    }
    if let Some(f) = rest.strip_prefix("failed:") {
        let mut parts = f.splitn(3, '|');
        let fqid = parts.next().unwrap_or("");
        let hr = parts.next().and_then(parse_hresult);
        let diag = parts.next().unwrap_or("");
        return match classify(fqid, hr, diag) {
            RestoreCause::NoAdmin => RestoreOutcome::Skipped(RestoreCause::NoAdmin),
            c => RestoreOutcome::Failed(c),
        };
    }
    RestoreOutcome::Failed(RestoreCause::Other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_service_from_the_qa_vm_is_recognised_without_looking_at_text() {
        // Checkpoint-Computer on the zh-CN VM: FQID ServiceDisabled, HResult 0x80070057 (ArgumentException).
        let o = parse_result("RESULT:failed:ServiceDisabled,Microsoft.PowerShell.Commands.CheckpointComputerCommand|0x80070057|noshadow");
        assert_eq!(o, RestoreOutcome::Failed(RestoreCause::Disabled));
        assert_eq!(RestoreCause::Disabled.message(), "系統還原未啟用（Windows 的系統保護已關閉）");
    }

    #[test]
    fn disabled_service_id_alone_is_enough() {
        let o = parse_result("RESULT:failed:ServiceDisabled,Microsoft.PowerShell.Commands.CheckpointComputerCommand|0x80070057|");
        assert_eq!(o, RestoreOutcome::Failed(RestoreCause::Disabled));
    }

    #[test]
    fn disabled_by_hresult_or_flags() {
        assert_eq!(classify("", Some(0x8007_0422), ""), RestoreCause::Disabled);
        assert_eq!(classify("Whatever", None, "noshadow"), RestoreCause::Disabled);
        assert_eq!(classify("Whatever", None, "policy,svc"), RestoreCause::Disabled);
    }

    #[test]
    fn access_denied_is_no_admin_and_wins_over_flags() {
        assert_eq!(classify("X", Some(0x8007_0005), "noshadow"), RestoreCause::NoAdmin);
        assert_eq!(classify("UnauthorizedAccessException,Foo", None, ""), RestoreCause::NoAdmin);
        assert_eq!(
            parse_result("RESULT:failed:X|0x80070005|"),
            RestoreOutcome::Skipped(RestoreCause::NoAdmin)
        );
        assert_eq!(RestoreCause::NoAdmin.message(), "沒有管理員權限，無法建立還原點");
    }

    #[test]
    fn unknown_failure_is_generic() {
        assert_eq!(parse_result("RESULT:failed:Boom|0x80004005|"), RestoreOutcome::Failed(RestoreCause::Other));
        assert_eq!(RestoreCause::Other.message(), "建立還原點失敗");
    }

    #[test]
    fn throttle_and_created() {
        assert_eq!(parse_result("RESULT:created"), RestoreOutcome::Created);
        // whatever localized warning text follows is ignored
        assert_eq!(parse_result("RESULT:skipped:由于最近已建立..."), RestoreOutcome::Skipped(RestoreCause::Throttled));
        assert_eq!(parse_result("RESULT:skipped:"), RestoreOutcome::Skipped(RestoreCause::Throttled));
        assert_eq!(RestoreCause::Throttled.message(), "24 小時內已建立過還原點，Windows 不允許再建立");
    }

    #[test]
    fn garbage_is_a_generic_failure() {
        assert_eq!(parse_result(""), RestoreOutcome::Failed(RestoreCause::Other));
        assert_eq!(parse_result("something"), RestoreOutcome::Failed(RestoreCause::Other));
        assert_eq!(parse_result("RESULT:failed:"), RestoreOutcome::Failed(RestoreCause::Other));
    }

    #[test]
    fn hresult_parsing() {
        assert_eq!(parse_hresult("0x80070005"), Some(0x8007_0005));
        assert_eq!(parse_hresult(" 0X8007000d "), Some(0x8007_000d));
        assert_eq!(parse_hresult("80070005"), None);
        assert_eq!(parse_hresult(""), None);
    }

    #[test]
    fn messages_are_traditional_chinese_only() {
        for c in [RestoreCause::Disabled, RestoreCause::Throttled, RestoreCause::NoAdmin, RestoreCause::Other] {
            let m = c.message();
            for bad in ['还', '错', '无', '禁', '启', '关', '闭', '权', '创', '统', '护', '时'] {
                assert!(!m.contains(bad), "{m} contains simplified {bad}");
            }
        }
    }
}
