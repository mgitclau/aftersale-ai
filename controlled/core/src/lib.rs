//! Platform-independent logic of the AfterSale controlled program (被控端).
//!
//! Everything here is pure (no Win32, no I/O besides randomness) so it can be unit-tested on any OS.

pub mod agentcfg;
pub mod conn;
pub mod dshcfg;
pub mod dshrun;
pub mod embed;
pub mod manifest;
pub mod perm;
pub mod rdapi;
pub mod rdconfig;
pub mod rdpass;
pub mod restore_err;
pub mod session;
pub mod tools;
pub mod util;

#[cfg(all(test, windows))]
mod wintests;

/// Version of the controlled program (also reported by `GET /__as/v1/info`).
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
