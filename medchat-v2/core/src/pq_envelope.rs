//! Signed AEAD envelope v3 with an optional hybrid post-quantum mode.
//!
//! Wire format (JSON, camelCase, base64 fields) — the one contract every
//! client implements. Clients in JavaScript mirror this module byte for byte
//! (`mobile/modules/medcore-crypto/src/envelopeV3.mjs` and
//! `web/src/services/envelopeV3.mjs`) and are checked against the vectors this
//! module generates (`cargo run --example gen_envelope_vectors`), so a
//! Rust/web/mobile mismatch fails a test instead of surfacing in production.
//!
//! Crypto:
//!   * KEM. Classic: X25519 ephemeral-static (`epk` + recipient static key).
//!     Hybrid: the same X25519 DH concatenated with an ML-KEM-768 shared
//!     secret (FIPS 203) and collapsed by HKDF-SHA256 inside `pq.rs` — an
//!     attacker has to break both to learn the secret.
//!   * Key: HKDF-SHA256(salt = 32 zero bytes, ikm = KEM secret,
//!     info = "medchat/envelope/v3" || 0x00 || mode || context). The context
//!     binds chat, sender user/key and recipient key, so a ciphertext cannot
//!     be replayed into another conversation even by the relay that stores it.
//!   * AEAD: XChaCha20-Poly1305 with a random 24-byte nonce and
//!     AAD = canonical bytes of every metadata field (see `aad_bytes`).
//!   * Signature: Ed25519 over AAD || ciphertext. The relay can verify it
//!     against the sender's registered signing key without any private key.
//!
//! Anti-downgrade: an envelope that carries `pqct` must be opened as hybrid;
//! an envelope for a recipient that published a PQ key must be hybrid unless
//! the caller explicitly allows the classic mode. Neither falls back silently.
//!
//! Status: implemented and tested here; NOT audited. The mobile client enables
//! it in classic mode only until the native bindings ship the PQ key store.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use rand_core::RngCore;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret};

use crate::pq::{PqKeyPair, PqPublicKey, PQ_PUBLIC_KEY_LEN};

/// Envelope version this module writes. Older values are rejected, never
/// upgraded silently.
pub const ENVELOPE_V3: u8 = 3;
pub const X25519_LEN: usize = 32;
pub const NONCE_LEN: usize = 24;
pub const SIG_LEN: usize = 64;
const KDF_INFO_PREFIX: &[u8] = b"medchat/envelope/v3";
const AAD_PREFIX: &[u8] = b"medchat/aad/v3";
const MODE_CLASSIC: u8 = 1;
const MODE_HYBRID: u8 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvelopeError {
    /// Field of the wrong length or not base64.
    Malformed(&'static str),
    /// Version other than 3.
    UnsupportedVersion(u8),
    /// Unknown `alg` string.
    UnknownMode(String),
    /// Hybrid metadata missing while `alg` says hybrid, or the reverse.
    ModeMismatch,
    /// Recipient published a PQ key but the envelope is classic.
    DowngradeRejected,
    /// AEAD authentication failed (tampered ciphertext, wrong key or AAD).
    OpenFailed,
    /// Ed25519 signature did not verify.
    BadSignature,
    /// KEM layer refused the input.
    Kem,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Classic,
    Hybrid,
}

impl Mode {
    pub fn alg(self) -> &'static str {
        match self {
            Mode::Classic => "x25519-xchacha20poly1305-ed25519",
            Mode::Hybrid => "pqxdh-mlkem768-x25519-xchacha20poly1305-ed25519",
        }
    }

    fn tag(self) -> u8 {
        match self {
            Mode::Classic => MODE_CLASSIC,
            Mode::Hybrid => MODE_HYBRID,
        }
    }

    fn parse(alg: &str) -> Result<Self, EnvelopeError> {
        match alg {
            "x25519-xchacha20poly1305-ed25519" => Ok(Mode::Classic),
            "pqxdh-mlkem768-x25519-xchacha20poly1305-ed25519" => Ok(Mode::Hybrid),
            other => Err(EnvelopeError::UnknownMode(other.to_string())),
        }
    }
}

/// What the key directory publishes for one device.
#[derive(Clone)]
pub struct RecipientPublic {
    pub x25519: [u8; X25519_LEN],
    /// `Some` once the device registered a hybrid key (X25519 || ML-KEM-768).
    pub pq: Option<[u8; PQ_PUBLIC_KEY_LEN]>,
}

impl RecipientPublic {
    pub fn classic(x25519: [u8; X25519_LEN]) -> Self {
        Self { x25519, pq: None }
    }

    pub fn hybrid(x25519: [u8; X25519_LEN], pq: [u8; PQ_PUBLIC_KEY_LEN]) -> Self {
        Self {
            x25519,
            pq: Some(pq),
        }
    }
}

/// The recipient's private material. Never leaves the device.
pub struct RecipientSecret {
    pub x25519: StaticSecret,
    pub pq: Option<PqKeyPair>,
}

/// The sender's signing identity (device key, registered as `signingPublicKey`).
pub struct SenderIdentity {
    pub user_id: String,
    pub key_id: String,
    pub signing: SigningKey,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnvelopeV3 {
    pub v: u8,
    pub alg: String,
    pub chat: String,
    #[serde(rename = "fromUser")]
    pub from_user: String,
    pub from: String,
    pub to: String,
    /// Per-sender monotonic counter; the receiver drops replays.
    pub seq: u64,
    /// X25519 ephemeral public key, base64.
    pub epk: String,
    /// PQ container (1121 bytes: version ‖ ephemeral X25519 pub ‖ ML-KEM-768
    /// ciphertext 1088), base64. Hybrid only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pqct: Option<String>,
    pub nonce: String,
    pub ct: String,
    pub sig: String,
}

/// How strictly an incoming envelope is checked.
#[derive(Debug, Clone, Copy)]
pub struct OpenOptions {
    /// Reject a classic envelope even when the recipient has no PQ key. Use it
    /// for conversations where the user turned the PQ mode on.
    pub require_hybrid: bool,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            require_hybrid: false,
        }
    }
}

fn lp(out: &mut Vec<u8>, field: &[u8]) {
    out.extend_from_slice(&(field.len() as u32).to_be_bytes());
    out.extend_from_slice(field);
}

fn decode(field: &str, name: &'static str) -> Result<Vec<u8>, EnvelopeError> {
    B64.decode(field)
        .map_err(|_| EnvelopeError::Malformed(name))
}

impl EnvelopeV3 {
    pub fn mode(&self) -> Result<Mode, EnvelopeError> {
        let mode = Mode::parse(&self.alg)?;
        match (mode, self.pqct.is_some()) {
            (Mode::Hybrid, false) | (Mode::Classic, true) => Err(EnvelopeError::ModeMismatch),
            _ => Ok(mode),
        }
    }

    fn context(&self, mode: Mode) -> Vec<u8> {
        let mut out = Vec::with_capacity(128);
        out.extend_from_slice(KDF_INFO_PREFIX);
        out.push(0);
        out.push(mode.tag());
        lp(&mut out, self.chat.as_bytes());
        lp(&mut out, self.from_user.as_bytes());
        lp(&mut out, self.from.as_bytes());
        lp(&mut out, self.to.as_bytes());
        out
    }

    /// Canonical AAD: every field an attacker could try to move between
    /// conversations, length-prefixed so no two layouts collide.
    pub fn aad_bytes(&self) -> Result<Vec<u8>, EnvelopeError> {
        let mode = self.mode()?;
        let epk = decode(&self.epk, "epk")?;
        let nonce = decode(&self.nonce, "nonce")?;
        if epk.len() != X25519_LEN {
            return Err(EnvelopeError::Malformed("epk"));
        }
        if nonce.len() != NONCE_LEN {
            return Err(EnvelopeError::Malformed("nonce"));
        }
        let pqct = match &self.pqct {
            Some(value) => decode(value, "pqct")?,
            None => Vec::new(),
        };

        let mut out = Vec::with_capacity(256);
        out.extend_from_slice(AAD_PREFIX);
        out.push(0);
        out.push(mode.tag());
        lp(&mut out, self.chat.as_bytes());
        lp(&mut out, self.from_user.as_bytes());
        lp(&mut out, self.from.as_bytes());
        lp(&mut out, self.to.as_bytes());
        lp(&mut out, &epk);
        lp(&mut out, &pqct);
        out.extend_from_slice(&self.seq.to_be_bytes());
        lp(&mut out, &nonce);
        Ok(out)
    }

    /// Bytes the sender signs: the AAD plus the ciphertext.
    pub fn signed_bytes(&self) -> Result<Vec<u8>, EnvelopeError> {
        let mut out = self.aad_bytes()?;
        lp(&mut out, &decode(&self.ct, "ct")?);
        Ok(out)
    }

    /// Verify the sender's Ed25519 signature. The relay runs this before it
    /// stores anything; the receiver runs it again before decryption.
    pub fn verify(&self, sender_key: &VerifyingKey) -> Result<(), EnvelopeError> {
        let sig_bytes = decode(&self.sig, "sig")?;
        if sig_bytes.len() != SIG_LEN {
            return Err(EnvelopeError::Malformed("sig"));
        }
        let mut sig_arr = [0u8; SIG_LEN];
        sig_arr.copy_from_slice(&sig_bytes);
        let signature = Signature::from_bytes(&sig_arr);
        sender_key
            .verify_strict(&self.signed_bytes()?, &signature)
            .map_err(|_| EnvelopeError::BadSignature)
    }
}

fn derive_key(material: &[u8], context: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(&[0u8; 32]), material);
    let mut key = [0u8; 32];
    hk.expand(context, &mut key)
        .expect("32 bytes is a valid HKDF-SHA256 output length");
    key
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    crypto_box::aead::OsRng.fill_bytes(&mut out);
    out
}

/// Caller-supplied randomness. Production uses [`seal`]; the vector generator
/// and cross-language tests pass fixed values so Rust, web and mobile can be
/// compared byte for byte.
#[derive(Debug, Clone, Copy)]
pub struct SealRandomness {
    pub ephemeral: [u8; 32],
    pub nonce: [u8; NONCE_LEN],
}

/// Encrypt `plaintext` for `recipient` and sign the result.
///
/// `mode` is the caller's choice, but the hybrid mode needs the recipient to
/// have published a PQ key; asking for hybrid without one is a clear error,
/// never a silent fall back to classic.
pub fn seal(
    sender: &SenderIdentity,
    recipient_key_id: &str,
    recipient: &RecipientPublic,
    chat_id: &str,
    seq: u64,
    mode: Mode,
    plaintext: &[u8],
) -> Result<EnvelopeV3, EnvelopeError> {
    seal_with(
        sender,
        recipient_key_id,
        recipient,
        chat_id,
        seq,
        mode,
        plaintext,
        SealRandomness {
            ephemeral: random_bytes::<32>(),
            nonce: random_bytes::<NONCE_LEN>(),
        },
    )
}

/// [`seal`] with deterministic randomness. Only the classic mode can be made
/// deterministic: ML-KEM encapsulation draws its own coins internally.
pub fn seal_with(
    sender: &SenderIdentity,
    recipient_key_id: &str,
    recipient: &RecipientPublic,
    chat_id: &str,
    seq: u64,
    mode: Mode,
    plaintext: &[u8],
    randomness: SealRandomness,
) -> Result<EnvelopeV3, EnvelopeError> {
    let pq_bytes = match (mode, &recipient.pq) {
        (Mode::Hybrid, Some(key)) => Some(key),
        (Mode::Hybrid, None) => return Err(EnvelopeError::Kem),
        (Mode::Classic, _) => None,
    };

    let (kek, epk_b64, pqct_b64) = match (mode, pq_bytes) {
        (Mode::Hybrid, Some(pq_bytes)) => {
            let pq_public =
                PqPublicKey::from_bytes(pq_bytes).map_err(|_| EnvelopeError::Kem)?;
            let (wire, secret) = pq_public.encapsulate().map_err(|_| EnvelopeError::Kem)?;
            let epk = wire[1..1 + X25519_LEN].to_vec();
            (
                secret.to_vec(),
                B64.encode(epk),
                Some(B64.encode(wire)),
            )
        }
        _ => {
            let ephemeral = StaticSecret::from(randomness.ephemeral);
            let ephemeral_public = X25519PublicKey::from(&ephemeral);
            let peer = X25519PublicKey::from(recipient.x25519);
            let shared = ephemeral.diffie_hellman(&peer);
            (
                shared.as_bytes().to_vec(),
                B64.encode(ephemeral_public.to_bytes()),
                None,
            )
        }
    };

    let mut envelope = EnvelopeV3 {
        v: ENVELOPE_V3,
        alg: mode.alg().to_string(),
        chat: chat_id.to_string(),
        from_user: sender.user_id.clone(),
        from: sender.key_id.clone(),
        to: recipient_key_id.to_string(),
        seq,
        epk: epk_b64,
        pqct: pqct_b64,
        nonce: String::new(),
        ct: String::new(),
        sig: String::new(),
    };

    let key = derive_key(&kek, &envelope.context(mode));
    let nonce = randomness.nonce;
    envelope.nonce = B64.encode(nonce);

    let aad = envelope.aad_bytes()?;
    let cipher = XChaCha20Poly1305::new(key.as_slice().into());
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| EnvelopeError::OpenFailed)?;
    envelope.ct = B64.encode(&ciphertext);
    envelope.sig = B64.encode(sender.signing.sign(&envelope.signed_bytes()?).to_bytes());

    Ok(envelope)
}

/// Verify, authenticate and decrypt an envelope.
pub fn open(
    envelope: &EnvelopeV3,
    recipient: &RecipientSecret,
    sender_key: &VerifyingKey,
    options: OpenOptions,
) -> Result<Vec<u8>, EnvelopeError> {
    if envelope.v != ENVELOPE_V3 {
        return Err(EnvelopeError::UnsupportedVersion(envelope.v));
    }
    let mode = envelope.mode()?;
    if mode == Mode::Classic && (options.require_hybrid || recipient.pq.is_some()) {
        // The recipient published a PQ key, so a classic envelope is either an
        // old client that must upgrade or a downgrade attempt by the relay.
        return Err(EnvelopeError::DowngradeRejected);
    }

    envelope.verify(sender_key)?;

    let epk = decode(&envelope.epk, "epk")?;
    let nonce = decode(&envelope.nonce, "nonce")?;
    let kek = match mode {
        Mode::Hybrid => {
            let pqct = envelope.pqct.as_ref().ok_or(EnvelopeError::ModeMismatch)?;
            let wire = decode(pqct, "pqct")?;
            let pq = recipient.pq.as_ref().ok_or(EnvelopeError::DowngradeRejected)?;
            if epk.len() != X25519_LEN || wire.get(1..1 + X25519_LEN) != Some(epk.as_slice()) {
                return Err(EnvelopeError::ModeMismatch);
            }
            pq.decapsulate(&wire).map_err(|_| EnvelopeError::Kem)?.to_vec()
        }
        Mode::Classic => {
            let mut eph = [0u8; X25519_LEN];
            if epk.len() != X25519_LEN {
                return Err(EnvelopeError::Malformed("epk"));
            }
            eph.copy_from_slice(&epk);
            let shared = recipient.x25519.diffie_hellman(&X25519PublicKey::from(eph));
            shared.as_bytes().to_vec()
        }
    };

    let key = derive_key(&kek, &envelope.context(mode));
    let aad = envelope.aad_bytes()?;
    let ciphertext = decode(&envelope.ct, "ct")?;
    let cipher = XChaCha20Poly1305::new(key.as_slice().into());
    cipher
        .decrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| EnvelopeError::OpenFailed)
}

/// Sliding replay window per (chat, sender device).
///
/// Envelopes carry a per-device `seq`. The receiver remembers the highest one
/// and a 64-bit bitmap below it; a repeated or too-old sequence number is
/// refused. State is small enough to persist in secure storage.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReplayWindow {
    highest: u64,
    bitmap: u64,
    seen_any: bool,
}

impl ReplayWindow {
    pub const WINDOW: u64 = 64;

    pub fn check_and_mark(&mut self, seq: u64) -> bool {
        if !self.seen_any {
            self.seen_any = true;
            self.highest = seq;
            self.bitmap = 1;
            return true;
        }
        if seq > self.highest {
            let shift = seq - self.highest;
            self.bitmap = if shift >= Self::WINDOW {
                1
            } else {
                (self.bitmap << shift) | 1
            };
            self.highest = seq;
            return true;
        }
        let behind = self.highest - seq;
        if behind >= Self::WINDOW {
            return false;
        }
        let bit = 1u64 << behind;
        if self.bitmap & bit != 0 {
            return false;
        }
        self.bitmap |= bit;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sender() -> SenderIdentity {
        SenderIdentity {
            user_id: "user-a".into(),
            key_id: "device-a".into(),
            signing: SigningKey::from_bytes(&random_bytes::<32>()),
        }
    }

    fn classic_recipient() -> (RecipientPublic, RecipientSecret) {
        let secret = StaticSecret::from(random_bytes::<32>());
        let public = X25519PublicKey::from(&secret);
        (
            RecipientPublic::classic(public.to_bytes()),
            RecipientSecret {
                x25519: secret,
                pq: None,
            },
        )
    }

    fn hybrid_recipient() -> (RecipientPublic, RecipientSecret) {
        let pair = PqKeyPair::generate();
        let public_bytes = pair.public().to_bytes();
        let mut pq = [0u8; PQ_PUBLIC_KEY_LEN];
        pq.copy_from_slice(&public_bytes);
        let (_, secret) = classic_recipient();
        (
            RecipientPublic::hybrid(secret.x25519.to_bytes(), pq),
            RecipientSecret {
                x25519: StaticSecret::from(secret.x25519.to_bytes()),
                pq: Some(pair),
            },
        )
    }

    #[test]
    fn classic_round_trip() {
        let s = sender();
        let (public, secret) = classic_recipient();
        let envelope = seal(&s, "device-b", &public, "chat-1", 1, Mode::Classic, b"hi").unwrap();
        let plain = open(&envelope, &secret, &s.signing.verifying_key(), OpenOptions::default())
            .unwrap();
        assert_eq!(plain, b"hi");
        assert_eq!(envelope.v, 3);
        assert!(envelope.pqct.is_none());
    }

    #[test]
    fn hybrid_round_trip_uses_one_derived_key() {
        let s = sender();
        let (public, secret) = hybrid_recipient();
        let envelope =
            seal(&s, "device-b", &public, "chat-1", 7, Mode::Hybrid, b"secret").unwrap();
        assert!(envelope.pqct.is_some());
        let plain = open(&envelope, &secret, &s.signing.verifying_key(), OpenOptions::default())
            .unwrap();
        assert_eq!(plain, b"secret");
    }

    #[test]
    fn hybrid_without_registered_key_is_an_error_not_a_fallback() {
        let s = sender();
        let (public, _) = classic_recipient();
        let err = seal(&s, "device-b", &public, "chat-1", 1, Mode::Hybrid, b"x").unwrap_err();
        assert_eq!(err, EnvelopeError::Kem);
    }

    #[test]
    fn classic_envelope_for_pq_recipient_is_rejected_as_downgrade() {
        let s = sender();
        let (public, secret) = hybrid_recipient();
        let classic_target = RecipientPublic::classic(public.x25519);
        let envelope =
            seal(&s, "device-b", &classic_target, "chat-1", 1, Mode::Classic, b"x").unwrap();
        let err = open(&envelope, &secret, &s.signing.verifying_key(), OpenOptions::default())
            .unwrap_err();
        assert_eq!(err, EnvelopeError::DowngradeRejected);
    }

    #[test]
    fn require_hybrid_rejects_classic_even_without_pq_key() {
        let s = sender();
        let (public, secret) = classic_recipient();
        let envelope = seal(&s, "device-b", &public, "chat-1", 1, Mode::Classic, b"x").unwrap();
        let err = open(
            &envelope,
            &secret,
            &s.signing.verifying_key(),
            OpenOptions {
                require_hybrid: true,
            },
        )
        .unwrap_err();
        assert_eq!(err, EnvelopeError::DowngradeRejected);
    }

    #[test]
    fn moving_a_ciphertext_to_another_chat_fails_authentication() {
        let s = sender();
        let (public, secret) = classic_recipient();
        let envelope = seal(&s, "device-b", &public, "chat-1", 1, Mode::Classic, b"x").unwrap();
        let mut moved = envelope.clone();
        moved.chat = "chat-2".into();
        assert_eq!(
            open(&moved, &secret, &s.signing.verifying_key(), OpenOptions::default()).unwrap_err(),
            EnvelopeError::BadSignature
        );
    }

    #[test]
    fn tampered_ciphertext_fails_authentication() {
        let s = sender();
        let (public, secret) = classic_recipient();
        let mut envelope = seal(&s, "device-b", &public, "chat-1", 1, Mode::Classic, b"x").unwrap();
        let mut ct = decode(&envelope.ct, "ct").unwrap();
        ct[0] ^= 1;
        envelope.ct = B64.encode(ct);
        // Signature covers the ciphertext, so this is caught before AEAD.
        assert_eq!(
            open(&envelope, &secret, &s.signing.verifying_key(), OpenOptions::default()).unwrap_err(),
            EnvelopeError::BadSignature
        );
    }

    #[test]
    fn forged_sender_signature_is_rejected() {
        let s = sender();
        let attacker = sender();
        let (public, secret) = classic_recipient();
        let envelope = seal(&s, "device-b", &public, "chat-1", 1, Mode::Classic, b"x").unwrap();
        assert_eq!(
            open(
                &envelope,
                &secret,
                &attacker.signing.verifying_key(),
                OpenOptions::default()
            )
            .unwrap_err(),
            EnvelopeError::BadSignature
        );
    }

    #[test]
    fn unknown_alg_and_version_are_refused() {
        let s = sender();
        let (public, secret) = classic_recipient();
        let mut envelope = seal(&s, "device-b", &public, "chat-1", 1, Mode::Classic, b"x").unwrap();
        envelope.alg = "x25519-xsalsa20".into();
        assert!(matches!(
            open(&envelope, &secret, &s.signing.verifying_key(), OpenOptions::default()),
            Err(EnvelopeError::UnknownMode(_))
        ));
        envelope.alg = Mode::Classic.alg().into();
        envelope.v = 2;
        assert_eq!(
            open(&envelope, &secret, &s.signing.verifying_key(), OpenOptions::default()).unwrap_err(),
            EnvelopeError::UnsupportedVersion(2)
        );
    }

    #[test]
    fn declared_hybrid_without_pqct_is_mode_mismatch() {
        let s = sender();
        let (public, secret) = classic_recipient();
        let mut envelope = seal(&s, "device-b", &public, "chat-1", 1, Mode::Classic, b"x").unwrap();
        envelope.alg = Mode::Hybrid.alg().into();
        assert_eq!(
            open(&envelope, &secret, &s.signing.verifying_key(), OpenOptions::default()).unwrap_err(),
            EnvelopeError::ModeMismatch
        );
    }

    /// The other direction of the cross-language contract: a hybrid envelope
    /// produced by the JavaScript client must open here. The fixture is written
    /// by `mobile/modules/medcore-crypto/scripts/gen-js-vectors.mjs`.
    #[test]
    fn opens_a_js_produced_hybrid_envelope() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("test-vectors/js_hybrid_envelope.json");
        let raw = match std::fs::read_to_string(&path) {
            Ok(value) => value,
            Err(_) => panic!("missing fixture {path:?}: run the JS vector generator"),
        };
        let fixture: serde_json::Value = serde_json::from_str(&raw).expect("fixture json");

        let hex = |value: &str| -> Vec<u8> {
            (0..value.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&value[i..i + 2], 16).expect("hex"))
                .collect()
        };

        let mut x25519_secret = [0u8; X25519_LEN];
        x25519_secret.copy_from_slice(&hex(fixture["recipientX25519SecretHex"].as_str().unwrap()));
        let pq_pair = crate::pq::PqKeyPair::from_secret_bytes(
            x25519_secret,
            &hex(fixture["recipientMlKemDkHex"].as_str().unwrap()),
        )
        .expect("pq secret");

        let mut signing_public = [0u8; 32];
        signing_public
            .copy_from_slice(&hex(fixture["senderSigningPublicKeyHex"].as_str().unwrap()));
        let sender_key = VerifyingKey::from_bytes(&signing_public).expect("sender key");

        let envelope: EnvelopeV3 =
            serde_json::from_value(fixture["envelope"].clone()).expect("envelope");
        let recipient = RecipientSecret {
            x25519: StaticSecret::from(x25519_secret),
            pq: Some(pq_pair),
        };
        let plaintext = open(&envelope, &recipient, &sender_key, OpenOptions::default())
            .expect("JS hybrid envelope must open");
        assert_eq!(
            String::from_utf8(plaintext).unwrap(),
            fixture["plaintext"].as_str().unwrap()
        );
    }

    #[test]
    fn replay_window_drops_repeats_and_old_sequences() {
        let mut window = ReplayWindow::default();
        assert!(window.check_and_mark(0));
        assert!(!window.check_and_mark(0));
        assert!(window.check_and_mark(1));
        assert!(window.check_and_mark(5));
        assert!(!window.check_and_mark(3) == false); // first sight of 3 is fine
        assert!(!window.check_and_mark(5));
        assert!(!window.check_and_mark(3));
        // Far behind the window: refused even though it was never seen.
        assert!(!window.check_and_mark(0));
        assert!(window.check_and_mark(1000));
        assert!(!window.check_and_mark(900));
    }
}
