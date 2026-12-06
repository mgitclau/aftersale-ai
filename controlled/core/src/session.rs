//! Who may open an API session while another one exists (contract §3 `POST /session/open`, 3.2.2).
//!
//! A live session (heartbeat within the timeout) normally blocks everybody else with `409 busy`. The exception:
//! the **same controller** (same `controllerId`, a random id the controller keeps per installation) may replace its
//! own session at once. That is the controller that crashed or lost its tunnel and reconnects with the same password
//! (PRD 2.3 "重新連上後，客服在原會話繼續") — without this it had to wait up to 20 s for the old session to time out.
//! The id is not a secret: whoever reaches `/session/open` already passed RustDesk's password check. It only keeps
//! two staff members from taking a session away from each other by accident.

/// What `POST /session/open` does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenDecision {
    /// No session: open one.
    Fresh,
    /// The previous session timed out: end it, open a new one.
    ReplaceStale,
    /// Live session of the same controller: end it, open a new one (`"resumed": true`).
    Resume,
    /// Live session of somebody else (or of a controller that sent no id): `409 busy`.
    Busy,
}

/// `existing`: the current session's controller id (empty = none sent) and whether it is still live.
/// `requester`: the cleaned id of the caller (see [`clean_controller_id`]).
pub fn open_decision(existing: Option<(&str, bool)>, requester: &str) -> OpenDecision {
    match existing {
        None => OpenDecision::Fresh,
        Some((_, false)) => OpenDecision::ReplaceStale,
        Some((owner, true)) if !requester.is_empty() && owner == requester => OpenDecision::Resume,
        Some((_, true)) => OpenDecision::Busy,
    }
}

/// Accepts 8–64 characters of `[0-9A-Za-z_-]`; anything else counts as "no id" (empty string).
pub fn clean_controller_id(raw: &str) -> String {
    let t = raw.trim();
    let ok = (8..=64).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok {
        t.to_string()
    } else {
        String::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0123456789abcdef0123456789abcdef";
    const B: &str = "fedcba9876543210fedcba9876543210";

    #[test]
    fn no_session_opens_fresh() {
        assert_eq!(open_decision(None, A), OpenDecision::Fresh);
        assert_eq!(open_decision(None, ""), OpenDecision::Fresh);
    }

    #[test]
    fn timed_out_session_is_replaced_by_anybody() {
        assert_eq!(open_decision(Some((A, false)), B), OpenDecision::ReplaceStale);
        assert_eq!(open_decision(Some(("", false)), ""), OpenDecision::ReplaceStale);
    }

    #[test]
    fn same_controller_resumes_its_live_session() {
        assert_eq!(open_decision(Some((A, true)), A), OpenDecision::Resume);
    }

    #[test]
    fn others_and_anonymous_callers_get_busy() {
        assert_eq!(open_decision(Some((A, true)), B), OpenDecision::Busy);
        assert_eq!(open_decision(Some((A, true)), ""), OpenDecision::Busy);
        // an old controller (no id) never matches another old controller
        assert_eq!(open_decision(Some(("", true)), ""), OpenDecision::Busy);
    }

    #[test]
    fn controller_id_is_validated() {
        assert_eq!(clean_controller_id(A), A);
        assert_eq!(clean_controller_id(&format!("  {A} ")), A);
        assert_eq!(clean_controller_id("short"), "");
        assert_eq!(clean_controller_id(&"x".repeat(65)), "");
        assert_eq!(clean_controller_id("abc def ghi"), "");
        assert_eq!(clean_controller_id("ünïcödé-ids"), "");
        assert_eq!(clean_controller_id("pc_01-ABCDEF"), "pc_01-ABCDEF");
    }
}
