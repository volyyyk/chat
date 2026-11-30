//! UniFFI-обёртка над `olm.rs` (features `olm` + `uniffi-bind`): Olm-сессии
//! (vodozemac) для нативных клиентов Swift/Kotlin. Прототип, аудита нет.
//!
//! Объекты иммутабельны снаружи (&self), состояние мутируется под Mutex, как
//! в MedRatchetState. Pickle-строки и ключ pickle (32 байта) содержат секреты:
//! хранить только в Keychain / Android Keystore, не в логах и не на сервере.

use std::sync::{Arc, Mutex, MutexGuard};

use crate::olm::{Encrypted, OlmAccount, OlmSession};

/// Ошибки Olm-обёртки. Поле называется detail (не message): в Kotlin
/// `message` конфликтует с Throwable.message (см. MedCryptoError).
#[derive(Debug, uniffi::Error)]
pub enum MedOlmError {
    /// Ошибка vodozemac (неверное сообщение, повторный OTK, неверный ключ pickle).
    Failed { detail: String },
    /// Неверная длина или значение аргумента на границе обёртки.
    InvalidArgument { detail: String },
}

impl std::fmt::Display for MedOlmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MedOlmError::Failed { detail } => write!(f, "olm: {detail}"),
            MedOlmError::InvalidArgument { detail } => write!(f, "invalid argument: {detail}"),
        }
    }
}

impl std::error::Error for MedOlmError {}

fn failed(e: impl std::fmt::Display) -> MedOlmError {
    MedOlmError::Failed { detail: e.to_string() }
}

fn key32(b: &[u8], name: &str) -> Result<[u8; 32], MedOlmError> {
    <[u8; 32]>::try_from(b).map_err(|_| MedOlmError::InvalidArgument {
        detail: format!("{name} must be 32 bytes, got {}", b.len()),
    })
}

fn to_enc(message_type: u32, bytes: Vec<u8>) -> Encrypted {
    Encrypted { message_type: message_type as usize, bytes }
}

// Poisoned lock значит панику в критической секции; vodozemac не оставляет
// состояние наполовину изменённым при ошибке, продолжаем с тем же состоянием.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Сообщение Olm: тип (0 = pre-key, 1 = обычное) и байты.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MedOlmMessage {
    pub message_type: u32,
    pub bytes: Vec<u8>,
}

/// Результат приёма первого (pre-key) сообщения.
#[derive(uniffi::Record)]
pub struct MedOlmInbound {
    pub session: Arc<MedOlmSession>,
    pub plaintext: Vec<u8>,
}

#[derive(uniffi::Object)]
pub struct MedOlmAccount {
    inner: Mutex<OlmAccount>,
}

#[uniffi::export]
impl MedOlmAccount {
    #[uniffi::constructor]
    pub fn new() -> Self {
        Self { inner: Mutex::new(OlmAccount::new()) }
    }

    /// Публичный ключ идентичности Curve25519 (32 байта).
    pub fn identity_key(&self) -> Vec<u8> {
        lock(&self.inner).identity_key().to_vec()
    }

    /// Генерирует n one-time ключей и возвращает их подряд (n * 32 байта).
    pub fn publish_one_time_keys(&self, n: u32) -> Vec<u8> {
        lock(&self.inner).publish_bundle(n as usize).one_time_keys.concat()
    }

    /// Исходящая сессия к собеседнику по его identity-ключу и одному OTK.
    pub fn open_outbound(
        &self,
        their_identity: Vec<u8>,
        their_otk: Vec<u8>,
    ) -> Result<Arc<MedOlmSession>, MedOlmError> {
        let s = lock(&self.inner)
            .open_outbound(key32(&their_identity, "their_identity")?, key32(&their_otk, "their_otk")?)
            .map_err(failed)?;
        Ok(Arc::new(MedOlmSession { inner: Mutex::new(s) }))
    }

    /// Принимает первое (pre-key) сообщение. OTK при этом расходуется.
    pub fn accept_inbound(
        &self,
        their_identity: Vec<u8>,
        message_type: u32,
        bytes: Vec<u8>,
    ) -> Result<MedOlmInbound, MedOlmError> {
        let (s, plaintext) = lock(&self.inner)
            .accept_inbound(key32(&their_identity, "their_identity")?, &to_enc(message_type, bytes))
            .map_err(failed)?;
        Ok(MedOlmInbound { session: Arc::new(MedOlmSession { inner: Mutex::new(s) }), plaintext })
    }

    /// Зашифрованный pickle аккаунта; key — 32 байта из secure storage.
    pub fn pickle(&self, key: Vec<u8>) -> Result<String, MedOlmError> {
        Ok(lock(&self.inner).pickle(&key32(&key, "key")?))
    }

    #[uniffi::constructor]
    pub fn from_pickle(pickle: String, key: Vec<u8>) -> Result<Self, MedOlmError> {
        let a = OlmAccount::from_pickle(&pickle, &key32(&key, "key")?).map_err(failed)?;
        Ok(Self { inner: Mutex::new(a) })
    }
}

impl Default for MedOlmAccount {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(uniffi::Object)]
pub struct MedOlmSession {
    inner: Mutex<OlmSession>,
}

#[uniffi::export]
impl MedOlmSession {
    pub fn encrypt(&self, plaintext: Vec<u8>) -> Result<MedOlmMessage, MedOlmError> {
        let e = lock(&self.inner).encrypt(&plaintext).map_err(failed)?;
        Ok(MedOlmMessage { message_type: e.message_type as u32, bytes: e.bytes })
    }

    pub fn decrypt(&self, message_type: u32, bytes: Vec<u8>) -> Result<Vec<u8>, MedOlmError> {
        lock(&self.inner).decrypt(&to_enc(message_type, bytes)).map_err(failed)
    }

    pub fn pickle(&self, key: Vec<u8>) -> Result<String, MedOlmError> {
        Ok(lock(&self.inner).pickle(&key32(&key, "key")?))
    }

    #[uniffi::constructor]
    pub fn from_pickle(pickle: String, key: Vec<u8>) -> Result<Self, MedOlmError> {
        let s = OlmSession::from_pickle(&pickle, &key32(&key, "key")?).map_err(failed)?;
        Ok(Self { inner: Mutex::new(s) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversation_and_pickle_through_wrappers() {
        let alice = MedOlmAccount::new();
        let bob = MedOlmAccount::new();
        let otks = bob.publish_one_time_keys(2);
        assert_eq!(otks.len(), 64);

        let sa = alice.open_outbound(bob.identity_key(), otks[..32].to_vec()).unwrap();
        let m1 = sa.encrypt(b"hello bob".to_vec()).unwrap();
        assert_eq!(m1.message_type, 0);

        let inb = bob.accept_inbound(alice.identity_key(), m1.message_type, m1.bytes.clone()).unwrap();
        assert_eq!(inb.plaintext, b"hello bob");
        let m2 = inb.session.encrypt(b"hi alice".to_vec()).unwrap();
        assert_eq!(sa.decrypt(m2.message_type, m2.bytes).unwrap(), b"hi alice");

        // повторный приём того же pre-key сообщения: OTK уже израсходован
        assert!(bob.accept_inbound(alice.identity_key(), m1.message_type, m1.bytes).is_err());

        let key = vec![7u8; 32];
        let sb2 = MedOlmSession::from_pickle(inb.session.pickle(key.clone()).unwrap(), key.clone()).unwrap();
        let m3 = sa.encrypt(b"after pickle".to_vec()).unwrap();
        assert_eq!(sb2.decrypt(m3.message_type, m3.bytes).unwrap(), b"after pickle");
        let acc = MedOlmAccount::from_pickle(bob.pickle(key.clone()).unwrap(), key).unwrap();
        assert_eq!(acc.identity_key(), bob.identity_key());
    }

    #[test]
    fn account_restore_preserves_pending_otk_through_uniffi_api() {
        let alice = MedOlmAccount::new();
        let bob = MedOlmAccount::new();
        let otks = bob.publish_one_time_keys(1);
        let pickle_key = vec![23u8; 32];

        // Restore before the first pre-key message is received.
        let restored_bob = MedOlmAccount::from_pickle(
            bob.pickle(pickle_key.clone()).unwrap(),
            pickle_key,
        )
        .unwrap();
        let alice_session = alice
            .open_outbound(bob.identity_key(), otks[..32].to_vec())
            .unwrap();
        let first = alice_session.encrypt(b"pending OTK survived".to_vec()).unwrap();

        let inbound = restored_bob
            .accept_inbound(alice.identity_key(), first.message_type, first.bytes.clone())
            .unwrap();
        assert_eq!(inbound.plaintext, b"pending OTK survived");
        assert!(restored_bob
            .accept_inbound(alice.identity_key(), first.message_type, first.bytes)
            .is_err());

        let reply = inbound.session.encrypt(b"restored session works".to_vec()).unwrap();
        assert_eq!(
            alice_session.decrypt(reply.message_type, reply.bytes).unwrap(),
            b"restored session works"
        );
    }

    #[test]
    fn bad_arguments_are_rejected() {
        let a = MedOlmAccount::new();
        assert!(matches!(
            a.open_outbound(vec![1; 5], vec![0; 32]),
            Err(MedOlmError::InvalidArgument { .. })
        ));
        assert!(matches!(a.pickle(vec![0; 31]), Err(MedOlmError::InvalidArgument { .. })));
        let p = a.pickle(vec![1; 32]).unwrap();
        assert!(matches!(MedOlmAccount::from_pickle(p, vec![2; 32]), Err(MedOlmError::Failed { .. })));
    }
}
