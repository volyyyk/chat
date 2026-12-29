//! PQ-1 prototype: hybrid X25519 + ML-KEM-768 key encapsulation (FIPS 203).
//!
//! Status: PROTOTYPE behind the `pq` feature. It is deliberately NOT wired into
//! the message envelopes yet: the working protocol stays X25519/NaCl until
//! this path has cross-platform tests (iOS, Android, WASM) and a security
//! review. Only after that it may be called post-quantum protected.
//!
//! Design (one shared secret derived from BOTH KEMs):
//!   ss = HKDF-SHA256(salt = "medchat/pq-hybrid/v1",
//!                    ikm  = ss_x25519 || ss_mlkem768,
//!                    info = "X25519-MLKEM768 shared secret", 32 bytes)
//! Because both secrets are concatenated into HKDF input, an attacker must
//! break both X25519 and ML-KEM-768 to recover the session key.
//!
//! Wire format (explicit version, no downgrade): one version byte, the
//! X25519 ephemeral public key (32 bytes), the ML-KEM-768 ciphertext (1088
//! bytes). Parsing anything but version 1 is an error — there is no fallback
//! to a classical-only secret.

use hkdf::Hkdf;
use ml_kem::kem::{Decapsulate, Encapsulate, Kem, Key, KeyExport};
#[allow(deprecated)]
use ml_kem::ExpandedKeyEncoding;
use ml_kem::ml_kem_768::{Ciphertext as MlKemCiphertext, DecapsulationKey, EncapsulationKey};
use ml_kem::{ExpandedDecapsulationKey, MlKem768};
use sha2::Sha256;
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret};

use crypto_box::aead::OsRng;

/// Wire version of the hybrid encapsulation. Bump on any layout change.
pub const PQ_WIRE_VERSION: u8 = 1;
pub const X25519_KEY_LEN: usize = 32;
pub const MLKEM768_EK_LEN: usize = 1184;
pub const MLKEM768_CT_LEN: usize = 1088;
/// FIPS 203 ML-KEM-768 decapsulation key encoding.
pub const MLKEM768_DK_LEN: usize = 2400;
/// x25519 public key || ML-KEM-768 encapsulation key.
pub const PQ_PUBLIC_KEY_LEN: usize = X25519_KEY_LEN + MLKEM768_EK_LEN;
/// version || x25519 ephemeral public key || ML-KEM-768 ciphertext.
pub const PQ_CIPHERTEXT_LEN: usize = 1 + X25519_KEY_LEN + MLKEM768_CT_LEN;
pub const PQ_SHARED_SECRET_LEN: usize = 32;

const HKDF_SALT: &[u8] = b"medchat/pq-hybrid/v1";
const HKDF_INFO: &[u8] = b"X25519-MLKEM768 shared secret";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PqError {
    /// Wrong number of bytes for a public key, ciphertext or secret.
    InvalidLength,
    /// Wire version this build does not implement (downgrade attempt).
    UnsupportedVersion(u8),
    /// Encapsulation against an invalid ML-KEM key.
    EncapsulationFailed,
}

/// Recipient long-term PQ key: X25519 static key + ML-KEM-768 decapsulation key.
/// Both private halves stay on the device; only `public()` is published.
pub struct PqKeyPair {
    x25519_secret: StaticSecret,
    mlkem_dk: DecapsulationKey,
    public: PqPublicKey,
}

/// Public half of [`PqKeyPair`]: what the key directory serves for a device.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct PqPublicKey {
    x25519: [u8; X25519_KEY_LEN],
    mlkem: [u8; MLKEM768_EK_LEN],
}

/// One encapsulation: ephemeral X25519 public key + ML-KEM-768 ciphertext.
pub struct PqCiphertext {
    ephemeral_x25519: [u8; X25519_KEY_LEN],
    mlkem_ct: [u8; MLKEM768_CT_LEN],
}

impl PqKeyPair {
    /// Generate a fresh hybrid key pair from the OS RNG.
    pub fn generate() -> Self {
        let mut x25519_bytes = [0u8; X25519_KEY_LEN];
        rand_fill(&mut x25519_bytes);
        let x25519_secret = StaticSecret::from(x25519_bytes);
        let x25519_public = X25519PublicKey::from(&x25519_secret);

        let (mlkem_dk, mlkem_ek) = MlKem768::generate_keypair();
        let encoded_ek = mlkem_ek.to_bytes();
        let mut mlkem = [0u8; MLKEM768_EK_LEN];
        mlkem.copy_from_slice(encoded_ek.as_slice());

        Self {
            x25519_secret,
            mlkem_dk,
            public: PqPublicKey {
                x25519: x25519_public.to_bytes(),
                mlkem,
            },
        }
    }

    pub fn public(&self) -> &PqPublicKey {
        &self.public
    }

    /// Export the secret half (X25519 scalar, ML-KEM-768 decapsulation key).
    ///
    /// Only for local persistence behind the device key store and for the
    /// cross-language vector generator — it never crosses the wire.
    pub fn to_secret_bytes(&self) -> ([u8; X25519_KEY_LEN], Vec<u8>) {
        // Expanded (FIPS 203, 2400 bytes) format keeps persisted keys and the
        // JS @noble/ml-kem vectors byte-compatible; from_secret_bytes reads it back.
        #[allow(deprecated)]
        let mlkem_dk = self.mlkem_dk.to_expanded_bytes();
        (self.x25519_secret.to_bytes(), mlkem_dk.as_slice().to_vec())
    }

    /// Rebuild a key pair from [`PqKeyPair::to_secret_bytes`].
    pub fn from_secret_bytes(
        x25519_secret: [u8; X25519_KEY_LEN],
        mlkem_dk: &[u8],
    ) -> Result<Self, PqError> {
        let dk_array = ExpandedDecapsulationKey::<MlKem768>::try_from(mlkem_dk)
            .map_err(|_| PqError::InvalidLength)?;
        #[allow(deprecated)]
        let mlkem_dk =
            DecapsulationKey::from_expanded(&dk_array).map_err(|_| PqError::InvalidLength)?;
        let x25519_secret = StaticSecret::from(x25519_secret);
        let x25519_public = X25519PublicKey::from(&x25519_secret);
        let encoded_ek = mlkem_dk.encapsulation_key().to_bytes();
        let mut mlkem = [0u8; MLKEM768_EK_LEN];
        mlkem.copy_from_slice(encoded_ek.as_slice());
        Ok(Self {
            x25519_secret,
            mlkem_dk,
            public: PqPublicKey {
                x25519: x25519_public.to_bytes(),
                mlkem,
            },
        })
    }

    /// Recover the shared secret from a wire-format ciphertext.
    ///
    /// ML-KEM-768 decapsulation is implicitly rejecting (FIPS 203): a tampered
    /// ciphertext of valid length yields a *different* secret rather than an
    /// error, so the caller must authenticate the message with AEAD; a tampered
    /// X25519 ephemeral key likewise yields a different secret.
    pub fn decapsulate(&self, wire: &[u8]) -> Result<[u8; PQ_SHARED_SECRET_LEN], PqError> {
        let ct = PqCiphertext::from_bytes(wire)?;
        let ephemeral = X25519PublicKey::from(ct.ephemeral_x25519);
        let ss_x25519 = self.x25519_secret.diffie_hellman(&ephemeral);

        let mlkem_ct = MlKemCiphertext::try_from(ct.mlkem_ct.as_slice())
            .map_err(|_| PqError::InvalidLength)?;
        let ss_mlkem = self.mlkem_dk.decapsulate(&mlkem_ct);

        Ok(derive_shared_secret(ss_x25519.as_bytes(), ss_mlkem.as_slice()))
    }
}

impl PqPublicKey {
    pub fn to_bytes(&self) -> [u8; PQ_PUBLIC_KEY_LEN] {
        let mut out = [0u8; PQ_PUBLIC_KEY_LEN];
        out[..X25519_KEY_LEN].copy_from_slice(&self.x25519);
        out[X25519_KEY_LEN..].copy_from_slice(&self.mlkem);
        out
    }

    /// Parse a published public key. Rejects any length other than 1216 bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, PqError> {
        if bytes.len() != PQ_PUBLIC_KEY_LEN {
            return Err(PqError::InvalidLength);
        }
        let mut x25519 = [0u8; X25519_KEY_LEN];
        x25519.copy_from_slice(&bytes[..X25519_KEY_LEN]);
        let mut mlkem = [0u8; MLKEM768_EK_LEN];
        mlkem.copy_from_slice(&bytes[X25519_KEY_LEN..]);
        Ok(Self { x25519, mlkem })
    }

    /// Encapsulate a fresh shared secret to this public key.
    /// Returns (wire bytes, shared secret); only the recipient can recover it.
    pub fn encapsulate(&self) -> Result<([u8; PQ_CIPHERTEXT_LEN], [u8; PQ_SHARED_SECRET_LEN]), PqError> {
        let mut ephemeral_bytes = [0u8; X25519_KEY_LEN];
        rand_fill(&mut ephemeral_bytes);
        let ephemeral_secret = StaticSecret::from(ephemeral_bytes);
        let ephemeral_public = X25519PublicKey::from(&ephemeral_secret);
        let x25519_peer = X25519PublicKey::from(self.x25519);
        let ss_x25519 = ephemeral_secret.diffie_hellman(&x25519_peer);

        let encoded_ek = Key::<EncapsulationKey>::try_from(self.mlkem.as_slice())
            .map_err(|_| PqError::InvalidLength)?;
        let mlkem_ek = EncapsulationKey::new(&encoded_ek)
            .map_err(|_| PqError::EncapsulationFailed)?;
        let (mlkem_ct, ss_mlkem) = mlkem_ek.encapsulate();

        let ct = PqCiphertext {
            ephemeral_x25519: ephemeral_public.to_bytes(),
            mlkem_ct: {
                let mut buf = [0u8; MLKEM768_CT_LEN];
                buf.copy_from_slice(mlkem_ct.as_slice());
                buf
            },
        };
        let secret = derive_shared_secret(ss_x25519.as_bytes(), ss_mlkem.as_slice());
        Ok((ct.to_bytes(), secret))
    }
}

impl PqCiphertext {
    pub fn to_bytes(&self) -> [u8; PQ_CIPHERTEXT_LEN] {
        let mut out = [0u8; PQ_CIPHERTEXT_LEN];
        out[0] = PQ_WIRE_VERSION;
        out[1..1 + X25519_KEY_LEN].copy_from_slice(&self.ephemeral_x25519);
        out[1 + X25519_KEY_LEN..].copy_from_slice(&self.mlkem_ct);
        out
    }

    /// Parse wire bytes. Version 1 only: anything else is a downgrade attempt.
    pub fn from_bytes(wire: &[u8]) -> Result<Self, PqError> {
        if wire.is_empty() {
            return Err(PqError::InvalidLength);
        }
        if wire[0] != PQ_WIRE_VERSION {
            return Err(PqError::UnsupportedVersion(wire[0]));
        }
        if wire.len() != PQ_CIPHERTEXT_LEN {
            return Err(PqError::InvalidLength);
        }
        let mut ephemeral_x25519 = [0u8; X25519_KEY_LEN];
        ephemeral_x25519.copy_from_slice(&wire[1..1 + X25519_KEY_LEN]);
        let mut mlkem_ct = [0u8; MLKEM768_CT_LEN];
        mlkem_ct.copy_from_slice(&wire[1 + X25519_KEY_LEN..]);
        Ok(Self {
            ephemeral_x25519,
            mlkem_ct,
        })
    }
}

fn derive_shared_secret(ss_x25519: &[u8], ss_mlkem: &[u8]) -> [u8; PQ_SHARED_SECRET_LEN] {
    let mut ikm = Vec::with_capacity(ss_x25519.len() + ss_mlkem.len());
    ikm.extend_from_slice(ss_x25519);
    ikm.extend_from_slice(ss_mlkem);
    let hkdf = Hkdf::<Sha256>::new(Some(HKDF_SALT), &ikm);
    let mut okm = [0u8; PQ_SHARED_SECRET_LEN];
    hkdf.expand(HKDF_INFO, &mut okm)
        .expect("32 bytes is a valid HKDF-SHA256 output length");
    okm
}

fn rand_fill(buf: &mut [u8]) {
    use rand_core::RngCore;
    OsRng.fill_bytes(buf);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roundtrip() -> (PqKeyPair, [u8; PQ_CIPHERTEXT_LEN], [u8; PQ_SHARED_SECRET_LEN]) {
        let recipient = PqKeyPair::generate();
        let (wire, sent) = recipient.public().encapsulate().expect("encapsulate");
        (recipient, wire, sent)
    }

    #[test]
    fn hybrid_roundtrip_agrees_on_a_32_byte_secret() {
        let (recipient, wire, sent) = roundtrip();
        let received = recipient.decapsulate(&wire).expect("decapsulate");
        assert_eq!(sent, received);
        assert_eq!(received.len(), PQ_SHARED_SECRET_LEN);
    }

    #[test]
    fn public_key_roundtrips_through_its_wire_encoding() {
        let kp = PqKeyPair::generate();
        let bytes = kp.public().to_bytes();
        assert_eq!(bytes.len(), PQ_PUBLIC_KEY_LEN);
        let parsed = PqPublicKey::from_bytes(&bytes).expect("parse");
        assert_eq!(&parsed, kp.public());
    }

    #[test]
    fn tampered_mlkem_ciphertext_yields_a_different_secret() {
        let (recipient, wire, sent) = roundtrip();
        let mut tampered = wire;
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        let received = recipient
            .decapsulate(&tampered)
            .expect("implicit rejection is not an error");
        assert_ne!(sent, received);
    }

    #[test]
    fn tampered_ephemeral_key_yields_a_different_secret() {
        let (recipient, wire, sent) = roundtrip();
        let mut tampered = wire;
        tampered[1] ^= 0x01;
        let received = recipient.decapsulate(&tampered).expect("decapsulate");
        assert_ne!(sent, received);
    }

    #[test]
    fn a_different_recipient_derives_a_different_secret() {
        let (recipient, wire, _) = roundtrip();
        let other = PqKeyPair::generate();
        let received = other.decapsulate(&wire).expect("decapsulate");
        let received_expected = recipient.decapsulate(&wire).expect("decapsulate");
        assert_ne!(received, received_expected);
    }

    #[test]
    fn wrong_wire_version_is_rejected_instead_of_downgrading() {
        let (_, wire, _) = roundtrip();
        for version in [0u8, 2, 255] {
            let mut downgraded = wire;
            downgraded[0] = version;
            assert_eq!(
                PqCiphertext::from_bytes(&downgraded).err(),
                Some(PqError::UnsupportedVersion(version))
            );
        }
    }

    #[test]
    fn truncated_or_padded_ciphertext_is_rejected() {
        let (recipient, wire, _) = roundtrip();
        assert_eq!(
            recipient.decapsulate(&wire[..wire.len() - 1]).err(),
            Some(PqError::InvalidLength)
        );
        let mut padded = wire.to_vec();
        padded.push(0);
        assert_eq!(
            recipient.decapsulate(&padded).err(),
            Some(PqError::InvalidLength)
        );
        assert_eq!(
            recipient.decapsulate(&[]).err(),
            Some(PqError::InvalidLength)
        );
    }

    #[test]
    fn malformed_public_key_length_is_rejected() {
        assert_eq!(
            PqPublicKey::from_bytes(&[0u8; 32]).err(),
            Some(PqError::InvalidLength)
        );
    }

    #[test]
    fn each_encapsulation_is_fresh() {
        let kp = PqKeyPair::generate();
        let (wire_a, secret_a) = kp.public().encapsulate().expect("encapsulate");
        let (wire_b, secret_b) = kp.public().encapsulate().expect("encapsulate");
        assert_ne!(secret_a, secret_b);
        assert_ne!(wire_a[1..33], wire_b[1..33]);
        assert_eq!(
            kp.decapsulate(&wire_a).expect("decapsulate"),
            secret_a
        );
        assert_eq!(
            kp.decapsulate(&wire_b).expect("decapsulate"),
            secret_b
        );
    }

    #[test]
    fn derived_secret_is_stable_across_runs_for_the_same_input() {
        assert_eq!(
            derive_shared_secret(&[7u8; 32], &[9u8; 32]),
            derive_shared_secret(&[7u8; 32], &[9u8; 32])
        );
        assert_ne!(
            derive_shared_secret(&[7u8; 32], &[9u8; 32]),
            derive_shared_secret(&[8u8; 32], &[9u8; 32])
        );
        assert_ne!(
            derive_shared_secret(&[7u8; 32], &[9u8; 32]),
            derive_shared_secret(&[7u8; 32], &[10u8; 32])
        );
    }
}
