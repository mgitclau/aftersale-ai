//! RustDesk 1.5.3 permanent-password storage (`RustDesk.toml` format → `password` + `salt`; ours is `AfterSaleRD.toml`).
//!
//! Format (hbb_common @ fae47e0, `src/config/permanent_password.rs` + `src/password_security.rs`):
//! ```text
//! h1       = SHA256(password_utf8 || salt_utf8)                       (32 bytes)
//! inner    = "00" + base64_std(h1)                                     ("hashed storage")
//! key      = MachineGuid string bytes, truncated / zero-padded to 32  (machine_uid::get(), HKLM\SOFTWARE\Microsoft\Cryptography)
//! sealed   = crypto_secretbox_easy(inner, nonce24, key)                (XSalsa20-Poly1305, tag first)
//! password = "01" + base64_std(0x01 || nonce24 || sealed)
//! salt     = any non-empty string (RustDesk generates 32 chars)
//! ```
//! When a client logs in, the server sends `salt`, the client answers `SHA256(SHA256(pw+salt)+challenge)`,
//! and the server compares it with `SHA256(h1+challenge)`.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use crypto_secretbox::{
    aead::{Aead, KeyInit},
    Key, Nonce, XSalsa20Poly1305,
};
use sha2::{Digest, Sha256};

pub const SALT_LEN: usize = 32;
const FORMAT_V1: u8 = 1;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;

/// Secretbox key derived from the MachineGuid exactly like `hbb_common::password_security::symmetric_crypt`.
pub fn machine_key(machine_guid: &str) -> [u8; 32] {
    let mut key = [0u8; 32];
    let b = machine_guid.trim().as_bytes();
    let n = b.len().min(32);
    key[..n].copy_from_slice(&b[..n]);
    key
}

/// `SHA256(password || salt)`.
pub fn h1(password: &str, salt: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(password.as_bytes());
    h.update(salt.as_bytes());
    let out = h.finalize();
    let mut a = [0u8; 32];
    a.copy_from_slice(&out);
    a
}

/// New random salt (32 alphanumerics, like RustDesk's own).
pub fn new_salt() -> String {
    crate::util::random_alnum(SALT_LEN)
}

/// Encodes the `password` field value with a caller-supplied nonce (tests).
pub fn encode_storage_with_nonce(password: &str, salt: &str, machine_guid: &str, nonce: [u8; NONCE_LEN]) -> String {
    let inner = format!("00{}", B64.encode(h1(password, salt)));
    let key = machine_key(machine_guid);
    let cipher = XSalsa20Poly1305::new(Key::from_slice(&key));
    let sealed = cipher
        .encrypt(Nonce::from_slice(&nonce), inner.as_bytes())
        .expect("secretbox encryption cannot fail without AAD");
    let mut payload = Vec::with_capacity(1 + NONCE_LEN + sealed.len());
    payload.push(FORMAT_V1);
    payload.extend_from_slice(&nonce);
    payload.extend_from_slice(&sealed);
    format!("01{}", B64.encode(payload))
}

/// Encodes the `password` field value for `RustDesk.toml` with a random nonce.
pub fn encode_storage(password: &str, salt: &str, machine_guid: &str) -> String {
    let mut nonce = [0u8; NONCE_LEN];
    crate::util::fill_random(&mut nonce);
    encode_storage_with_nonce(password, salt, machine_guid, nonce)
}

/// Decrypts a `password` field value and returns the stored `h1`, or `None` if it is not
/// current-format storage for this machine.
pub fn decode_storage_h1(storage: &str, machine_guid: &str) -> Option<[u8; 32]> {
    let payload = B64.decode(storage.strip_prefix("01")?).ok()?;
    if payload.len() < 1 + NONCE_LEN + TAG_LEN || payload[0] != FORMAT_V1 {
        return None;
    }
    let key = machine_key(machine_guid);
    let cipher = XSalsa20Poly1305::new(Key::from_slice(&key));
    let inner = cipher
        .decrypt(Nonce::from_slice(&payload[1..1 + NONCE_LEN]), &payload[1 + NONCE_LEN..])
        .ok()?;
    let inner = std::str::from_utf8(&inner).ok()?;
    let h = B64.decode(inner.strip_prefix("00")?).ok()?;
    h.try_into().ok()
}

/// `true` if `storage` + `salt` authenticate `password` on the machine with `machine_guid`.
pub fn verify(storage: &str, salt: &str, machine_guid: &str, password: &str) -> bool {
    match decode_storage_h1(storage, machine_guid) {
        Some(h) => h == h1(password, salt),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GUID: &str = "97101a38-9d85-40e9-86e4-8f24557a63be";
    const SALT: &str = "zWrncNISOhaDKgQ45JhNxpsPmvRzTNmT";

    #[test]
    fn matches_libsodium_vector() {
        // Generated with PyNaCl (libsodium crypto_secretbox) with nonce = 00 01 .. 17.
        let expected = "01AQABAgMEBQYHCAkKCwwNDg8QERITFBUWFyhcORKwhCSo68nSYVYnN8N7fdnsLMHZ2z1Z2JWN8v1mBx+UmiwyJ7VtEaHWt+KYbBgvssjbTeh3lmy/vjPi";
        let mut nonce = [0u8; 24];
        for (i, b) in nonce.iter_mut().enumerate() {
            *b = i as u8;
        }
        assert_eq!(encode_storage_with_nonce("48153627", SALT, GUID, nonce), expected);
        assert_eq!(B64.encode(h1("48153627", SALT)), "n4xGrK0d8Jx+Y6nxZzupKEks57FOlL63fmX3PJPZCoE=");
    }

    #[test]
    fn decodes_value_accepted_by_rustdesk() {
        // Written into the Windows VM's RustDesk.toml during the spike; RustDesk 1.5.3 accepted
        // `--password 48153627` and rejected `11112222`.
        let storage = "01ASDG4cQEhFSEnMX3e3ND4EQKAfH0wDXZfE4rDP/oX0oHl+jH7uMTJmf7I3MUyzpujg4X8AF6lDWvaUGYhNJwJhHh70hH8aUWbrNZdKNBgIg2YVwkaeal";
        assert!(verify(storage, SALT, GUID, "48153627"));
        assert!(!verify(storage, SALT, GUID, "11112222"));
        assert!(!verify(storage, SALT, "00000000-0000-0000-0000-000000000000", "48153627"));
    }

    #[test]
    fn round_trip_random() {
        for _ in 0..20 {
            let pw = crate::util::random_digits(8);
            let salt = new_salt();
            let s = encode_storage(&pw, &salt, GUID);
            assert!(s.starts_with("01"));
            assert!(verify(&s, &salt, GUID, &pw));
            assert!(!verify(&s, &salt, GUID, "00000000x"));
            assert!(!verify(&s, "other-salt", GUID, &pw));
        }
        // Legacy / garbage values are not current storage.
        assert!(decode_storage_h1("12345678", GUID).is_none());
        assert!(decode_storage_h1("01!!!", GUID).is_none());
        assert!(decode_storage_h1("", GUID).is_none());
    }

    #[test]
    fn key_derivation() {
        let k = machine_key(" 97101a38-9d85-40e9-86e4-8f24557a63be ");
        assert_eq!(&k, b"97101a38-9d85-40e9-86e4-8f24557a");
        let short = machine_key("abc");
        assert_eq!(&short[..3], b"abc");
        assert!(short[3..].iter().all(|&b| b == 0));
    }
}
