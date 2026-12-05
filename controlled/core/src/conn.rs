//! What the customer sees as "someone is connected" (BUG-2).
//!
//! Two independent facts exist:
//! * the **API session** (the controller opened `/session/open` and keeps a heartbeat), and
//! * the **RustDesk connection** (an incoming RustDesk connection window `--cm` exists).
//!
//! The customer cares about the second one: as long as RustDesk shows our screen to somebody, the UI must say
//! so, even when the API session was dropped after a heartbeat timeout (controller crashed). The tracker below
//! turns the raw once-a-second samples of "is a `--cm` process there?" into a stable connected / idle view
//! without flicker, and keeps the original start time so the elapsed counter does not jump.

/// Consecutive samples (≈1 s each) without a RustDesk connection before the UI goes back to idle.
/// RustDesk may briefly restart its connection window; this hides such blips.
pub const ABSENT_SAMPLES_TO_END: u32 = 3;
/// Consecutive samples with a RustDesk connection before the UI shows it (when there is no API session).
/// A rejected login (wrong password) can spawn the window for a moment; do not flash "客服正在遠端協助你".
pub const PRESENT_SAMPLES_TO_START: u32 = 2;

#[derive(Debug, Clone, Default)]
pub struct ConnTracker {
    connected: bool,
    since_ms: Option<i64>,
    present_run: u32,
    absent_run: u32,
}

/// What the customer UI shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnView {
    /// Show 客服正在遠端協助你 + 斷開.
    pub active: bool,
    /// An API session (controller with heartbeat) exists. `false` + `active` = RustDesk connection only.
    pub api_session: bool,
    /// Start of the connection (API session start while it exists, otherwise first sighting).
    pub since_ms: Option<i64>,
}

impl ConnTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed one sample.
    /// * `rd_present`: a RustDesk connection window exists right now.
    /// * `session_since_ms`: start time of the API session, if one is open.
    pub fn observe(&mut self, rd_present: bool, session_since_ms: Option<i64>, now_ms: i64) {
        if rd_present {
            self.present_run = self.present_run.saturating_add(1);
            self.absent_run = 0;
            // With an API session the connection is certain (the session itself arrived through RustDesk).
            if !self.connected && (self.present_run >= PRESENT_SAMPLES_TO_START || session_since_ms.is_some()) {
                self.connected = true;
                self.since_ms = Some(session_since_ms.unwrap_or(now_ms));
            }
        } else {
            self.absent_run = self.absent_run.saturating_add(1);
            self.present_run = 0;
            if self.connected && self.absent_run >= ABSENT_SAMPLES_TO_END && session_since_ms.is_none() {
                self.connected = false;
                self.since_ms = None;
            }
        }
        // The API session start is the better "since" while the session exists; it stays after a timeout.
        if self.connected {
            if let Some(s) = session_since_ms {
                self.since_ms = Some(s);
            }
        }
    }

    /// Forget everything (customer pressed 斷開 / RustDesk restarted: every connection is gone).
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn view(&self, session_since_ms: Option<i64>) -> ConnView {
        let api_session = session_since_ms.is_some();
        let active = api_session || self.connected;
        let since_ms = if active { session_since_ms.or(self.since_ms) } else { None };
        ConnView { active, api_session, since_ms }
    }
}

/// ID and password are only worth showing while the staff could actually connect with them:
/// RustDesk must be usable and the local API port must be listening.
pub fn credentials_usable(rustdesk_failed: bool, http_failed: bool) -> bool {
    !rustdesk_failed && !http_failed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(t: &mut ConnTracker, samples: &[bool], session: Option<i64>) {
        for (i, s) in samples.iter().enumerate() {
            t.observe(*s, session, 1000 + i as i64 * 1000);
        }
    }

    #[test]
    fn idle_by_default() {
        let t = ConnTracker::new();
        assert_eq!(t.view(None), ConnView { active: false, api_session: false, since_ms: None });
    }

    #[test]
    fn rustdesk_only_connection_shows_after_two_samples() {
        let mut t = ConnTracker::new();
        t.observe(true, None, 10_000);
        assert!(!t.view(None).active, "one sample may be a rejected login: not shown yet");
        t.observe(true, None, 11_000);
        let v = t.view(None);
        assert!(v.active && !v.api_session);
        assert_eq!(v.since_ms, Some(11_000));
    }

    #[test]
    fn single_blip_does_not_show() {
        let mut t = ConnTracker::new();
        run(&mut t, &[true, false, true, false, false, false], None);
        assert!(!t.view(None).active);
    }

    #[test]
    fn api_session_is_active_immediately_and_uses_session_start() {
        let mut t = ConnTracker::new();
        t.observe(true, Some(5_000), 6_000);
        let v = t.view(Some(5_000));
        assert!(v.active && v.api_session);
        assert_eq!(v.since_ms, Some(5_000));
    }

    #[test]
    fn view_with_session_is_active_even_without_rustdesk_sample() {
        let t = ConnTracker::new();
        let v = t.view(Some(7_000));
        assert!(v.active && v.api_session);
        assert_eq!(v.since_ms, Some(7_000));
    }

    /// BUG-2: heartbeat timeout drops the API session, RustDesk still connected -> UI stays "connected".
    #[test]
    fn heartbeat_timeout_keeps_showing_the_rustdesk_connection() {
        let mut t = ConnTracker::new();
        t.observe(true, Some(5_000), 6_000);
        t.observe(true, Some(5_000), 7_000);
        // session gone, window still there
        for i in 0..30 {
            t.observe(true, None, 30_000 + i * 1000);
        }
        let v = t.view(None);
        assert!(v.active, "still connected");
        assert!(!v.api_session);
        assert_eq!(v.since_ms, Some(5_000), "elapsed time keeps counting from the session start");
    }

    #[test]
    fn rustdesk_connection_ending_goes_idle_after_debounce() {
        let mut t = ConnTracker::new();
        t.observe(true, Some(5_000), 6_000);
        t.observe(true, None, 30_000); // session timed out
        for i in 0..(ABSENT_SAMPLES_TO_END - 1) {
            t.observe(false, None, 31_000 + i as i64 * 1000);
            assert!(t.view(None).active, "debounce: still shown after {} absent samples", i + 1);
        }
        t.observe(false, None, 40_000);
        assert_eq!(t.view(None), ConnView { active: false, api_session: false, since_ms: None });
    }

    #[test]
    fn short_absence_does_not_flicker() {
        let mut t = ConnTracker::new();
        run(&mut t, &[true, true], None);
        run(&mut t, &[false, false, true, true, false, true], None);
        assert!(t.view(None).active);
    }

    #[test]
    fn open_session_keeps_view_active_when_window_sample_is_missing() {
        let mut t = ConnTracker::new();
        t.observe(true, Some(1_000), 2_000);
        for i in 0..10 {
            t.observe(false, Some(1_000), 3_000 + i * 1000);
        }
        let v = t.view(Some(1_000));
        assert!(v.active && v.api_session);
        // and once the session goes (timeout) with no window, we are idle
        t.observe(false, None, 20_000);
        assert!(!t.view(None).active);
    }

    #[test]
    fn reset_clears_immediately() {
        let mut t = ConnTracker::new();
        run(&mut t, &[true, true, true], None);
        assert!(t.view(None).active);
        t.reset();
        assert!(!t.view(None).active);
        // a stale sample right after reset must not bring it back at once
        t.observe(true, None, 99_000);
        assert!(!t.view(None).active);
    }

    #[test]
    fn credentials_hidden_on_blocking_errors() {
        assert!(credentials_usable(false, false));
        assert!(!credentials_usable(true, false));
        assert!(!credentials_usable(false, true));
        assert!(!credentials_usable(true, true));
    }
}
