//! Small helpers: randomness, ID formatting, input validation, time formatting.

/// Fills `buf` with OS randomness. Panics only if the OS RNG is unavailable (never on supported Windows).
pub fn fill_random(buf: &mut [u8]) {
    getrandom::getrandom(buf).expect("OS random number generator unavailable");
}

fn random_from_alphabet(len: usize, alphabet: &[u8]) -> String {
    // Rejection sampling keeps the distribution uniform.
    let n = alphabet.len();
    assert!(n > 0 && n <= 256);
    let limit = 256 - (256 % n);
    let mut out = String::with_capacity(len);
    let mut buf = [0u8; 64];
    while out.len() < len {
        fill_random(&mut buf);
        for &b in buf.iter() {
            if (b as usize) < limit {
                out.push(alphabet[b as usize % n] as char);
                if out.len() == len {
                    break;
                }
            }
        }
    }
    out
}

/// Uniformly random decimal string, e.g. the 8-digit RustDesk password.
pub fn random_digits(len: usize) -> String {
    random_from_alphabet(len, b"0123456789")
}

/// Uniformly random `[A-Za-z0-9]` string (salt, ids).
pub fn random_alnum(len: usize) -> String {
    random_from_alphabet(len, b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")
}

/// Random lowercase hex string of `nbytes` bytes.
pub fn random_hex(nbytes: usize) -> String {
    let mut b = vec![0u8; nbytes];
    fill_random(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `true` if `s` is exactly `len` ASCII digits.
pub fn is_digits(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit())
}

/// Groups an ID in threes from the right: `297823200` → `297 823 200`, `1234567890` → `1 234 567 890`.
/// Non-numeric (custom) IDs are returned unchanged.
pub fn format_id(id: &str) -> String {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return id.to_string();
    }
    let bytes = id.as_bytes();
    let mut out = String::with_capacity(id.len() + id.len() / 3);
    for (i, &b) in bytes.iter().enumerate() {
        if i > 0 && (bytes.len() - i) % 3 == 0 {
            out.push(' ');
        }
        out.push(b as char);
    }
    out
}

/// Formats the 8-digit password as `1234 5678` (as in the UI demo).
pub fn format_password(pw: &str) -> String {
    if is_digits(pw, 8) {
        format!("{} {}", &pw[..4], &pw[4..])
    } else {
        pw.to_string()
    }
}

/// Validates a RustDesk server address entered by the customer: `host` or `host:port`,
/// host = IPv4 / DNS name (letters, digits, `-`, `.`) or `[IPv6]`. No scheme, path, spaces or credentials.
pub fn validate_server_host(input: &str) -> Result<(), &'static str> {
    let s = input.trim();
    if s.is_empty() || s.len() > 253 {
        return Err("請填寫有效的伺服器 IP / 域名。");
    }
    if s.contains(char::is_whitespace) || s.contains('/') || s.contains('@') || s.contains('\\') {
        return Err("請填寫有效的伺服器 IP / 域名。");
    }
    let (host, port) = if let Some(rest) = s.strip_prefix('[') {
        // [ipv6]:port
        let end = rest.find(']').ok_or("請填寫有效的伺服器 IP / 域名。")?;
        let host = &rest[..end];
        let after = &rest[end + 1..];
        let port = if after.is_empty() {
            None
        } else {
            Some(after.strip_prefix(':').ok_or("請填寫有效的伺服器 IP / 域名。")?)
        };
        if host.is_empty() || !host.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') {
            return Err("請填寫有效的伺服器 IP / 域名。");
        }
        (host, port)
    } else {
        match s.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (s, None),
        }
    };
    if let Some(p) = port {
        match p.parse::<u32>() {
            Ok(n) if (1..=65535).contains(&n) && !p.starts_with('+') => {}
            _ => return Err("連接埠必須是 1～65535 的數字。"),
        }
    }
    if !s.starts_with('[') {
        if host.is_empty()
            || host.starts_with('.')
            || host.ends_with('.') && host.len() == 1
            || host.starts_with('-')
            || !host.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
        {
            return Err("請填寫有效的伺服器 IP / 域名。");
        }
    }
    Ok(())
}

/// Validates a RustDesk server public key: standard Base64 of 32 bytes (44 chars ending in `=`).
pub fn validate_server_key(key: &str) -> Result<(), &'static str> {
    let k = key.trim();
    let ok = k.len() == 44
        && k.ends_with('=')
        && !k[..43].contains('=')
        && k[..43].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/');
    if ok {
        Ok(())
    } else {
        Err("請輸入有效的 32 位元組 Base64 公鑰（44 位，以 = 結尾）。")
    }
}

/// Splits `host[:port]` into the host part (brackets kept for IPv6) – used for the relay server.
pub fn host_part(addr: &str) -> &str {
    let a = addr.trim();
    if a.starts_with('[') {
        return match a.find(']') {
            Some(i) => &a[..=i],
            None => a,
        };
    }
    match a.rsplit_once(':') {
        Some((h, p)) if p.bytes().all(|b| b.is_ascii_digit()) && !p.is_empty() => h,
        _ => a,
    }
}

/// `host:port` key RustDesk uses in `[keys_confirmed]` (default rendezvous port 21116).
pub fn rendezvous_with_port(addr: &str) -> String {
    let a = addr.trim();
    if host_part(a).len() == a.len() {
        format!("{a}:21116")
    } else {
        a.to_string()
    }
}

/// Formats unix milliseconds as RFC 3339 UTC, e.g. `2026-12-05T15:40:17Z`.
pub fn iso_utc(unix_ms: i64) -> String {
    let secs = unix_ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    // civil_from_days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        y,
        m,
        d,
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    )
}

/// Constant-time string comparison (for bearer tokens).
pub fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digits_are_digits() {
        for _ in 0..200 {
            let p = random_digits(8);
            assert!(is_digits(&p, 8), "{p}");
        }
        assert_eq!(random_alnum(32).len(), 32);
        assert_eq!(random_hex(16).len(), 32);
    }

    #[test]
    fn id_grouping() {
        assert_eq!(format_id("297823200"), "297 823 200");
        assert_eq!(format_id("1234567890"), "1 234 567 890");
        assert_eq!(format_id("12"), "12");
        assert_eq!(format_id("abc123"), "abc123");
        assert_eq!(format_password("48153627"), "4815 3627");
    }

    #[test]
    fn server_validation() {
        assert!(validate_server_host("129.225.174.172").is_ok());
        assert!(validate_server_host("remote.example.com:21116").is_ok());
        assert!(validate_server_host("[2001:db8::1]:21116").is_ok());
        assert!(validate_server_host("http://x").is_err());
        assert!(validate_server_host("a b").is_err());
        assert!(validate_server_host("host:0").is_err());
        assert!(validate_server_host("host:99999").is_err());
        assert!(validate_server_host("").is_err());
        assert!(validate_server_key("jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU=").is_ok());
        assert!(validate_server_key("jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU").is_err());
        assert_eq!(host_part("a.example.com:21116"), "a.example.com");
        assert_eq!(host_part("1.2.3.4"), "1.2.3.4");
        assert_eq!(rendezvous_with_port("129.225.174.172"), "129.225.174.172:21116");
        assert_eq!(rendezvous_with_port("h:30000"), "h:30000");
    }

    #[test]
    fn iso_time() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(1_796_485_217_000), "2026-12-05T15:40:17Z");
        assert_eq!(iso_utc(951_782_400_000), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn constant_time_eq() {
        assert!(ct_eq("abc", "abc"));
        assert!(!ct_eq("abc", "abd"));
        assert!(!ct_eq("abc", "ab"));
    }
}
