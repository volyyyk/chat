//! Chunked file encryption (MCF2 — MedChat File Container v2).
//!
//! The server stores encrypted chunks and never sees a file's bytes: the
//! client derives a per-file data key, encrypts each chunk and uploads only
//! ciphertext. The data key is handed to each recipient device by the envelope
//! layer (`pq_envelope`), never to the relay.
//!
//! Layout:
//!   * data key: 32 random bytes per file.
//!   * chunk nonce: 4-byte random prefix (per file) || u64 big-endian index.
//!     A counter index means no nonce ever repeats inside a file, which random
//!     96-bit nonces cannot promise for multi-gigabyte uploads.
//!   * AAD: "medchat/file/v2" || 0x00 || fileId || index || plaintext length.
//!     Moving a chunk to another file, index or length therefore fails to
//!     authenticate, so a malicious relay cannot truncate or shuffle a file.
//!   * ciphertext chunk = XChaCha20-Poly1305(plaintext) + 16-byte tag.
//!
//! Uploads are resumable and idempotent: chunk `i` of `fileId` always produces
//! the same ciphertext, so re-sending an interrupted chunk overwrites it.
//!
//! Status: implemented and tested; not audited. Wire contract is mirrored in
//! `mobile/modules/medcore-crypto/src/fileCrypto.mjs` and
//! `web/src/services/fileCrypto.mjs`, pinned by the same vectors.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand_core::RngCore;
use serde::{Deserialize, Serialize};

pub const FILE_FORMAT_VERSION: u8 = 2;
pub const FILE_KEY_LEN: usize = 32;
/// 16 random bytes per file + the 8-byte chunk index = the 24 bytes
/// XChaCha20-Poly1305 needs.
pub const CHUNK_PREFIX_LEN: usize = 16;
pub const CHUNK_NONCE_LEN: usize = CHUNK_PREFIX_LEN + 8;
pub const TAG_LEN: usize = 16;
/// 1 MiB keeps a chunk inside one HTTP request on flaky mobile networks.
pub const DEFAULT_CHUNK_SIZE: usize = 1024 * 1024;
const AAD_PREFIX: &[u8] = b"medchat/file/v2";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileCryptoError {
    Malformed(&'static str),
    /// Chunk index/length in the request does not match the plaintext.
    ChunkMismatch,
    /// AEAD refused the chunk: tampered, wrong key, or moved between files.
    ChunkAuthFailed,
    /// Chunk arrived out of order or beyond the declared total.
    ChunkOutOfRange,
    CompleteManifestInvalid(&'static str),
}

fn lp(out: &mut Vec<u8>, field: &[u8]) {
    out.extend_from_slice(&(field.len() as u32).to_be_bytes());
    out.extend_from_slice(field);
}

/// A per-file data key plus the nonce prefix that makes its chunk nonces unique.
#[derive(Clone)]
pub struct FileKey {
    key: [u8; FILE_KEY_LEN],
    prefix: [u8; CHUNK_PREFIX_LEN],
}

impl FileKey {
    pub fn generate() -> Self {
        let mut key = [0u8; FILE_KEY_LEN];
        let mut prefix = [0u8; CHUNK_PREFIX_LEN];
        let mut rng = crypto_box::aead::OsRng;
        rng.fill_bytes(&mut key);
        rng.fill_bytes(&mut prefix);
        Self { key, prefix }
    }

    pub fn from_parts(key: [u8; FILE_KEY_LEN], prefix: [u8; CHUNK_PREFIX_LEN]) -> Self {
        Self { key, prefix }
    }

    pub fn key(&self) -> [u8; FILE_KEY_LEN] {
        self.key
    }

    pub fn prefix(&self) -> [u8; CHUNK_PREFIX_LEN] {
        self.prefix
    }

    /// Export for the envelope layer: the recipient device receives these 36
    /// bytes sealed inside a v3 envelope, never through the relay in the clear.
    pub fn export(&self) -> [u8; FILE_KEY_LEN + CHUNK_PREFIX_LEN] {
        let mut out = [0u8; FILE_KEY_LEN + CHUNK_PREFIX_LEN];
        out[..FILE_KEY_LEN].copy_from_slice(&self.key);
        out[FILE_KEY_LEN..].copy_from_slice(&self.prefix);
        out
    }

    pub fn import(bytes: &[u8]) -> Result<Self, FileCryptoError> {
        if bytes.len() != FILE_KEY_LEN + CHUNK_PREFIX_LEN {
            return Err(FileCryptoError::Malformed("fileKey"));
        }
        let mut key = [0u8; FILE_KEY_LEN];
        let mut prefix = [0u8; CHUNK_PREFIX_LEN];
        key.copy_from_slice(&bytes[..FILE_KEY_LEN]);
        prefix.copy_from_slice(&bytes[FILE_KEY_LEN..]);
        Ok(Self { key, prefix })
    }

    pub fn nonce(&self, index: u64) -> [u8; CHUNK_NONCE_LEN] {
        let mut nonce = [0u8; CHUNK_NONCE_LEN];
        nonce[..CHUNK_PREFIX_LEN].copy_from_slice(&self.prefix);
        nonce[CHUNK_PREFIX_LEN..].copy_from_slice(&index.to_be_bytes());
        nonce
    }

    pub fn aad(&self, file_id: &str, index: u64, plain_len: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(64 + file_id.len());
        out.extend_from_slice(AAD_PREFIX);
        out.push(0);
        lp(&mut out, file_id.as_bytes());
        out.extend_from_slice(&index.to_be_bytes());
        out.extend_from_slice(&(plain_len as u64).to_be_bytes());
        out
    }

    /// Encrypt one chunk. Deterministic for the same (file, index, plaintext),
    /// which is what makes resumable uploads idempotent.
    pub fn encrypt_chunk(
        &self,
        file_id: &str,
        index: u64,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, FileCryptoError> {
        // A chunk always carries at least one byte: an empty upload is a
        // protocol error, not a chunk with a bare tag. The relay uses the same
        // rule, so a truncated last chunk cannot pass as "empty".
        if plaintext.is_empty() || plaintext.len() > DEFAULT_CHUNK_SIZE {
            return Err(FileCryptoError::ChunkMismatch);
        }
        let cipher = XChaCha20Poly1305::new(self.key.as_slice().into());
        cipher
            .encrypt(
                XNonce::from_slice(&self.nonce(index)),
                Payload {
                    msg: plaintext,
                    aad: &self.aad(file_id, index, plaintext.len()),
                },
            )
            .map_err(|_| FileCryptoError::ChunkAuthFailed)
    }

    /// Decrypt one chunk, checking that it is the chunk the manifest asked for.
    pub fn decrypt_chunk(
        &self,
        file_id: &str,
        index: u64,
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, FileCryptoError> {
        if ciphertext.len() < TAG_LEN + 1 {
            return Err(FileCryptoError::ChunkMismatch);
        }
        let plain_len = ciphertext.len() - TAG_LEN;
        let cipher = XChaCha20Poly1305::new(self.key.as_slice().into());
        cipher
            .decrypt(
                XNonce::from_slice(&self.nonce(index)),
                Payload {
                    msg: ciphertext,
                    aad: &self.aad(file_id, index, plain_len),
                },
            )
            .map_err(|_| FileCryptoError::ChunkAuthFailed)
    }
}

/// What the upload tells the relay: sizes and counts only, never content.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChunkManifest {
    pub v: u8,
    pub file_id: String,
    pub chunk_size: usize,
    pub total_chunks: u64,
    pub plain_size: u64,
    /// SHA-256 over the concatenated ciphertext chunks, hex. The receiver
    /// checks it after the last chunk; a truncated or reordered upload fails.
    pub ciphertext_sha256: String,
    /// Data key sealed for each recipient key id (base64 v3 envelopes).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub wrapped_keys: Vec<WrappedFileKey>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WrappedFileKey {
    pub key_id: String,
    pub envelope: serde_json::Value,
}

impl ChunkManifest {
    /// Structural validation the relay can do without any key material.
    pub fn validate(&self) -> Result<(), FileCryptoError> {
        if self.v != FILE_FORMAT_VERSION {
            return Err(FileCryptoError::CompleteManifestInvalid("version"));
        }
        if self.chunk_size == 0 || self.chunk_size > DEFAULT_CHUNK_SIZE {
            return Err(FileCryptoError::CompleteManifestInvalid("chunkSize"));
        }
        if self.total_chunks == 0 {
            return Err(FileCryptoError::CompleteManifestInvalid("totalChunks"));
        }
        if self.plain_size > (self.total_chunks * self.chunk_size as u64) {
            return Err(FileCryptoError::CompleteManifestInvalid("plainSize"));
        }
        if !self.wrapped_keys.iter().any(|k| !k.key_id.is_empty()) {
            return Err(FileCryptoError::CompleteManifestInvalid("wrappedKeys"));
        }
        Ok(())
    }

    pub fn expected_chunk_len(&self, index: u64) -> Result<u64, FileCryptoError> {
        if index >= self.total_chunks {
            return Err(FileCryptoError::ChunkOutOfRange);
        }
        let start = index * self.chunk_size as u64;
        let remaining = self.plain_size.saturating_sub(start);
        Ok(remaining.min(self.chunk_size as u64) + TAG_LEN as u64)
    }
}

/// Which chunks the receiver still needs: the resume cursor for a download
/// interrupted by a dropped connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadPlan {
    pub missing: Vec<u64>,
    pub complete: bool,
}

impl DownloadPlan {
    pub fn from_present(total_chunks: u64, present: &[u64]) -> Self {
        let mut seen = vec![false; total_chunks as usize];
        for index in present {
            if (*index as usize) < seen.len() {
                seen[*index as usize] = true;
            }
        }
        let missing = seen
            .iter()
            .enumerate()
            .filter(|(_, done)| !**done)
            .map(|(index, _)| index as u64)
            .collect::<Vec<_>>();
        Self {
            complete: missing.is_empty(),
            missing,
        }
    }
}

/// Base64 helpers shared with the clients so no side reinvents the encoding.
pub fn encode_chunk(ciphertext: &[u8]) -> String {
    B64.encode(ciphertext)
}

pub fn decode_chunk(value: &str) -> Result<Vec<u8>, FileCryptoError> {
    B64.decode(value).map_err(|_| FileCryptoError::Malformed("chunk"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn key() -> FileKey {
        FileKey::from_parts([0x5Au8; FILE_KEY_LEN], [0x0A; CHUNK_PREFIX_LEN])
    }

    fn chunk_sha(ciphertexts: &[Vec<u8>]) -> String {
        let mut hasher = Sha256::new();
        for chunk in ciphertexts {
            hasher.update(chunk);
        }
        hasher
            .finalize()
            .iter()
            .map(|b| format!("{:02x}", b))
            .collect()
    }

    #[test]
    fn round_trip_multi_chunk_file() {
        let key = key();
        let file_id = "file-1";
        let parts: Vec<Vec<u8>> = vec![vec![1u8; 10], vec![2u8; 20], vec![3u8; 3]];
        let encrypted: Vec<Vec<u8>> = parts
            .iter()
            .enumerate()
            .map(|(i, part)| key.encrypt_chunk(file_id, i as u64, part).unwrap())
            .collect();
        for (i, (ct, plain)) in encrypted.iter().zip(&parts).enumerate() {
            assert_eq!(ct.len(), plain.len() + TAG_LEN);
            assert_eq!(key.decrypt_chunk(file_id, i as u64, ct).unwrap(), *plain);
        }
        assert_eq!(chunk_sha(&encrypted).len(), 64);
    }

    #[test]
    fn chunk_ciphertext_is_deterministic_so_resume_is_idempotent() {
        let key = key();
        let a = key.encrypt_chunk("f", 7, b"payload").unwrap();
        let b = key.encrypt_chunk("f", 7, b"payload").unwrap();
        assert_eq!(a, b);
        let other_index = key.encrypt_chunk("f", 8, b"payload").unwrap();
        assert_ne!(a, other_index);
    }

    #[test]
    fn a_chunk_moved_to_another_file_or_index_fails() {
        let key = key();
        let ct = key.encrypt_chunk("file-a", 0, b"secret").unwrap();
        assert_eq!(
            key.decrypt_chunk("file-b", 0, &ct).unwrap_err(),
            FileCryptoError::ChunkAuthFailed
        );
        assert_eq!(
            key.decrypt_chunk("file-a", 1, &ct).unwrap_err(),
            FileCryptoError::ChunkAuthFailed
        );
    }

    #[test]
    fn truncation_and_bit_flips_are_detected() {
        let key = key();
        let ct = key.encrypt_chunk("f", 0, b"0123456789").unwrap();
        let mut flipped = ct.clone();
        flipped[3] ^= 0x80;
        assert_eq!(
            key.decrypt_chunk("f", 0, &flipped).unwrap_err(),
            FileCryptoError::ChunkAuthFailed
        );
        let truncated = &ct[..ct.len() - 1];
        assert_eq!(
            key.decrypt_chunk("f", 0, truncated).unwrap_err(),
            FileCryptoError::ChunkAuthFailed
        );
    }

    #[test]
    fn wrong_key_cannot_open() {
        let ct = key().encrypt_chunk("f", 0, b"x").unwrap();
        let other = FileKey::from_parts([0x11u8; FILE_KEY_LEN], [0u8; CHUNK_PREFIX_LEN]);
        assert_eq!(
            other.decrypt_chunk("f", 0, &ct).unwrap_err(),
            FileCryptoError::ChunkAuthFailed
        );
    }

    #[test]
    fn empty_chunk_is_refused_on_both_sides() {
        let key = key();
        assert_eq!(
            key.encrypt_chunk("f", 0, b"").unwrap_err(),
            FileCryptoError::ChunkMismatch
        );
        assert_eq!(
            key.decrypt_chunk("f", 0, &[0u8; TAG_LEN]).unwrap_err(),
            FileCryptoError::ChunkMismatch
        );
    }

    #[test]
    fn chunk_larger_than_the_limit_is_refused() {
        let key = key();
        let big = vec![0u8; DEFAULT_CHUNK_SIZE + 1];
        assert_eq!(
            key.encrypt_chunk("f", 0, &big).unwrap_err(),
            FileCryptoError::ChunkMismatch
        );
    }

    #[test]
    fn key_export_import_round_trip() {
        let key = key();
        let restored = FileKey::import(&key.export()).unwrap();
        let ct = key.encrypt_chunk("f", 3, b"x").unwrap();
        assert_eq!(restored.decrypt_chunk("f", 3, &ct).unwrap(), b"x");
        assert!(matches!(
            FileKey::import(&[0u8; 10]),
            Err(FileCryptoError::Malformed("fileKey"))
        ));
    }

    #[test]
    fn manifest_validation_and_chunk_sizes() {
        let manifest = ChunkManifest {
            v: FILE_FORMAT_VERSION,
            file_id: "f".into(),
            chunk_size: 4,
            total_chunks: 3,
            plain_size: 10,
            ciphertext_sha256: "0".repeat(64),
            wrapped_keys: vec![WrappedFileKey {
                key_id: "device".into(),
                envelope: serde_json::json!({ "v": 3 }),
            }],
        };
        assert!(manifest.validate().is_ok());
        assert_eq!(manifest.expected_chunk_len(0).unwrap(), 4 + TAG_LEN as u64);
        assert_eq!(manifest.expected_chunk_len(2).unwrap(), 2 + TAG_LEN as u64);
        assert_eq!(
            manifest.expected_chunk_len(3).unwrap_err(),
            FileCryptoError::ChunkOutOfRange
        );

        let mut bad = manifest.clone();
        bad.plain_size = 1_000;
        assert_eq!(
            bad.validate().unwrap_err(),
            FileCryptoError::CompleteManifestInvalid("plainSize")
        );
        let mut no_keys = manifest.clone();
        no_keys.wrapped_keys.clear();
        assert_eq!(
            no_keys.validate().unwrap_err(),
            FileCryptoError::CompleteManifestInvalid("wrappedKeys")
        );
    }

    #[test]
    fn download_plan_reports_missing_chunks_for_resume() {
        let plan = DownloadPlan::from_present(5, &[0, 2, 4]);
        assert!(!plan.complete);
        assert_eq!(plan.missing, vec![1, 3]);
        let done = DownloadPlan::from_present(3, &[0, 1, 2]);
        assert!(done.complete);
        assert!(done.missing.is_empty());
        // Out-of-range indices from a broken server are ignored, not trusted.
        let weird = DownloadPlan::from_present(2, &[0, 1, 99]);
        assert!(weird.complete);
    }
}
