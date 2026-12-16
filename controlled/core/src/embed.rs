//! (3.5.1) The DSH edition of the controlled program (`AfterSaleAssistant-x64-dsh.exe`) is the normal exe with the
//! pinned DSH bundle zip appended, followed by a 64-byte footer (written by `scripts/append-dsh.ps1`):
//!
//! `zip offset (u64 LE) | zip length (u64 LE) | SHA256 of the zip (32 bytes) | "AfterSaleDSHzip1"`
//!
//! Windows ignores data after the last section, so the exe itself is unchanged; the program reads the zip straight
//! out of its own file. Pure, so it is unit-tested on any OS.

pub const FOOTER_LEN: u64 = 64;
pub const MAGIC: &[u8; 16] = b"AfterSaleDSHzip1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Footer {
    /// Where the zip starts in the exe.
    pub offset: u64,
    pub len: u64,
    /// Lowercase hex; must equal the manifest's DSH asset for this architecture.
    pub sha256: String,
}

/// `tail` = the last [`FOOTER_LEN`] bytes of a file of `file_len` bytes. `None` = no (valid) DSH inside.
pub fn parse_footer(tail: &[u8], file_len: u64) -> Option<Footer> {
    if tail.len() as u64 != FOOTER_LEN || &tail[48..64] != MAGIC {
        return None;
    }
    let offset = u64::from_le_bytes(tail[0..8].try_into().ok()?);
    let len = u64::from_le_bytes(tail[8..16].try_into().ok()?);
    // the zip must sit right before the footer, after at least some exe
    if len == 0 || offset == 0 || offset.checked_add(len)?.checked_add(FOOTER_LEN)? != file_len {
        return None;
    }
    let sha256 = tail[16..48].iter().map(|b| format!("{b:02x}")).collect();
    Some(Footer { offset, len, sha256 })
}

/// The footer for a zip of `len` bytes at `offset` (the format `scripts/append-dsh.ps1` writes).
pub fn footer_bytes(offset: u64, len: u64, sha256_hex: &str) -> Option<Vec<u8>> {
    if sha256_hex.len() != 64 {
        return None;
    }
    let mut out = Vec::with_capacity(FOOTER_LEN as usize);
    out.extend_from_slice(&offset.to_le_bytes());
    out.extend_from_slice(&len.to_le_bytes());
    for i in 0..32 {
        out.push(u8::from_str_radix(sha256_hex.get(i * 2..i * 2 + 2)?, 16).ok()?);
    }
    out.extend_from_slice(MAGIC);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "e90f6540b479af19236069db7beee010a101de02644bfa4120ede9f66789518d";

    #[test]
    fn round_trip() {
        let f = footer_bytes(19_000_000, 176_079_975, SHA).unwrap();
        assert_eq!(f.len() as u64, FOOTER_LEN);
        let p = parse_footer(&f, 19_000_000 + 176_079_975 + FOOTER_LEN).unwrap();
        assert_eq!(p, Footer { offset: 19_000_000, len: 176_079_975, sha256: SHA.into() });
        // uppercase hex in, lowercase out
        let f = footer_bytes(10, 20, &SHA.to_uppercase()).unwrap();
        assert_eq!(parse_footer(&f, 94).unwrap().sha256, SHA);
    }

    #[test]
    fn rejects_anything_else() {
        let f = footer_bytes(100, 200, SHA).unwrap();
        assert!(parse_footer(&f, 365).is_none(), "length does not add up");
        assert!(parse_footer(&f[1..], 364).is_none(), "short tail");
        let mut bad = f.clone();
        bad[63] = b'2';
        assert!(parse_footer(&bad, 364).is_none(), "magic");
        assert!(parse_footer(&footer_bytes(100, 0, SHA).unwrap(), 164).is_none(), "empty zip");
        assert!(parse_footer(&footer_bytes(0, 200, SHA).unwrap(), 264).is_none(), "no exe before the zip");
        assert!(parse_footer(&footer_bytes(u64::MAX, 2, SHA).unwrap(), 10).is_none(), "overflow");
        // a normal exe ends with anything but the magic
        assert!(parse_footer(&[0u8; 64], 1_000_000).is_none());
        assert!(footer_bytes(1, 1, "abc").is_none());
        assert!(footer_bytes(1, 1, &"zz".repeat(32)).is_none());
    }
}
