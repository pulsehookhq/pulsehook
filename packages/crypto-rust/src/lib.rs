#![deny(clippy::all)]

//! Narrow Rust crypto surface for PulseHook (ADR-006).
//!
//! Exported to JavaScript (napi-rs camelCases the names):
//! - `verifyHmacSha256(secret, payload, signature) -> Promise<boolean>`
//! - `hashSha256(payload) -> Promise<Buffer>`
//! - `signHmacSha256(secret, payload) -> Promise<Buffer>` (fixtures/tooling)
//!
//! Every export is an `async fn` with napi-rs's `tokio_rt` feature: the body
//! runs on napi-rs's Tokio worker pool and resolves a JS Promise, so the
//! calling JS thread never executes the hash. A synchronous `#[napi] fn`
//! would run on the event-loop thread and block it exactly like JS would.
//!
//! Buffers are borrowed, not copied: napi-rs takes a reference to the JS
//! Buffer (`napi_create_reference`) and reads its bytes in place, keeping it
//! alive for the task. Callers must not mutate a Buffer while a call is in
//! flight. No Rust types cross the boundary — only Buffers and booleans.

use hmac::{Hmac, Mac};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

/// Length of an HMAC-SHA256 tag in bytes.
pub const SIGNATURE_LEN: usize = 32;

fn sign(secret: &[u8], payload: &[u8]) -> [u8; SIGNATURE_LEN] {
    // HMAC accepts keys of any length (long keys are hashed, short ones
    // padded), so construction cannot fail for &[u8].
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(payload);
    mac.finalize().into_bytes().into()
}

/// Constant-time verification. `verify_slice` compares via `subtle`'s
/// `ConstantTimeEq`; a signature of the wrong length is rejected up front,
/// which leaks only the length — public information for a fixed-size MAC.
fn verify(secret: &[u8], payload: &[u8], signature: &[u8]) -> bool {
    if signature.len() != SIGNATURE_LEN {
        return false;
    }
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(payload);
    mac.verify_slice(signature).is_ok()
}

fn hash(payload: &[u8]) -> [u8; 32] {
    Sha256::digest(payload).into()
}

/// Verifies an HMAC-SHA256 signature in constant time. Never throws: an
/// empty, truncated, or oversized signature simply returns `false`.
#[napi]
pub async fn verify_hmac_sha256(secret: Buffer, payload: Buffer, signature: Buffer) -> bool {
    verify(secret.as_ref(), payload.as_ref(), signature.as_ref())
}

/// SHA-256 of the payload, as a 32-byte Buffer.
#[napi]
pub async fn hash_sha256(payload: Buffer) -> Buffer {
    Buffer::from(hash(payload.as_ref()).to_vec())
}

/// HMAC-SHA256 tag of the payload, as a 32-byte Buffer. Used for test
/// fixtures and operator tooling; the gateway itself only verifies.
#[napi]
pub async fn sign_hmac_sha256(secret: Buffer, payload: Buffer) -> Buffer {
    Buffer::from(sign(secret.as_ref(), payload.as_ref()).to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hex_literal::hex;

    // RFC 4231 test case 1.
    const KEY: [u8; 20] = [0x0b; 20];
    const DATA: &[u8] = b"Hi There";
    const TAG: [u8; 32] = hex!("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");

    #[test]
    fn sign_matches_rfc4231_vector() {
        assert_eq!(sign(&KEY, DATA), TAG);
    }

    #[test]
    fn rfc4231_case2_short_key() {
        // Test case 2: key "Jefe", data "what do ya want for nothing?"
        let tag = hex!("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        assert_eq!(sign(b"Jefe", b"what do ya want for nothing?"), tag);
        assert!(verify(b"Jefe", b"what do ya want for nothing?", &tag));
    }

    #[test]
    fn rfc4231_case6_key_longer_than_block_size() {
        let key = [0xaa_u8; 131];
        let data = b"Test Using Larger Than Block-Size Key - Hash Key First";
        let tag = hex!("60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
        assert_eq!(sign(&key, data), tag);
    }

    #[test]
    fn verify_accepts_valid_signature() {
        assert!(verify(&KEY, DATA, &TAG));
    }

    #[test]
    fn verify_rejects_different_payload() {
        assert!(!verify(&KEY, b"Hi There!", &TAG));
    }

    #[test]
    fn verify_rejects_different_secret() {
        assert!(!verify(&[0x0c; 20], DATA, &TAG));
    }

    #[test]
    fn verify_rejects_tampered_signature_at_any_position() {
        for i in 0..SIGNATURE_LEN {
            let mut t = TAG;
            t[i] ^= 0x01;
            assert!(!verify(&KEY, DATA, &t), "flipped byte {i} was accepted");
        }
    }

    #[test]
    fn verify_rejects_malformed_signatures_without_panicking() {
        assert!(!verify(&KEY, DATA, &[]));
        assert!(!verify(&KEY, DATA, &TAG[..31]));
        let mut long = TAG.to_vec();
        long.push(0);
        assert!(!verify(&KEY, DATA, &long));
        assert!(!verify(&KEY, DATA, &[0u8; 64]));
    }

    #[test]
    fn empty_secret_and_payload_are_handled() {
        let tag = sign(b"", b"");
        assert!(verify(b"", b"", &tag));
        assert!(!verify(b"x", b"", &tag));
    }

    #[test]
    fn sha256_known_vectors_and_consistency() {
        assert_eq!(hash(b"abc"), hex!("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
        assert_eq!(hash(b""), hex!("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
        let big = vec![0x5a_u8; 1 << 20];
        assert_eq!(hash(&big), hash(&big));
    }

    /// dudect-style smoke test for constant-time verification: compares the
    /// timing distribution of "mismatch in the first byte" against "mismatch
    /// in the last byte" with Welch's t-test. A byte-by-byte early-exit
    /// comparison produces |t| in the hundreds; |t| < 10 is the usual dudect
    /// threshold for "no detectable leak". Ignored by default because timing
    /// is noisy on shared machines: run with
    /// `cargo test --release -- --ignored constant_time`.
    #[test]
    #[ignore]
    fn constant_time_verify_timing_smoke() {
        use std::hint::black_box;
        use std::time::Instant;

        let mut first = TAG;
        first[0] ^= 0xff;
        let mut last = TAG;
        last[SIGNATURE_LEN - 1] ^= 0xff;

        let rounds = 200_000;
        let mut a = Vec::with_capacity(rounds);
        let mut b = Vec::with_capacity(rounds);
        for i in 0..rounds * 2 {
            let (sig, sink) = if i % 2 == 0 { (&first, &mut a) } else { (&last, &mut b) };
            let start = Instant::now();
            black_box(verify(black_box(&KEY), black_box(DATA), black_box(sig)));
            sink.push(start.elapsed().as_nanos() as f64);
        }
        let stats = |v: &[f64]| {
            let n = v.len() as f64;
            let mean = v.iter().sum::<f64>() / n;
            let var = v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1.0);
            (mean, var, n)
        };
        let (ma, va, na) = stats(&a);
        let (mb, vb, nb) = stats(&b);
        let t = (ma - mb) / (va / na + vb / nb).sqrt();
        println!("mean first-byte mismatch {ma:.1}ns, last-byte mismatch {mb:.1}ns, welch t = {t:.2}");
        assert!(t.abs() < 10.0, "timing difference detected: t = {t}");
    }
}
