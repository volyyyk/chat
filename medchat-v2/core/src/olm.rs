//! Olm-сессии поверх vodozemac (feature `olm`): обмен ключами (one-time keys)
//! и Double Ratchet реализованы крейтом, а не самописным кодом ratchet.rs.
//!
//! Статус: прототип. Wire-формат и протокол обмена ключами с сервером не
//! интегрированы в клиенты; аудита нет, заявлять его нельзя.

use vodozemac::olm::{Account, OlmMessage, Session, SessionConfig};
use vodozemac::Curve25519PublicKey;

/// Опубликованные ключи аккаунта для регистрации на сервере.
pub struct PublicBundle {
    pub identity_key: [u8; 32],
    pub one_time_keys: Vec<[u8; 32]>,
}

pub struct OlmAccount(Account);

/// Результат шифрования: тип (0 = pre-key, 1 = обычное) и байты.
pub struct Encrypted {
    pub message_type: usize,
    pub bytes: Vec<u8>,
}

impl OlmAccount {
    pub fn new() -> Self {
        Self(Account::new())
    }

    /// Генерирует `n` one-time ключей и отдаёт их как опубликованные.
    pub fn publish_bundle(&mut self, n: usize) -> PublicBundle {
        self.0.generate_one_time_keys(n);
        let one_time_keys = self
            .0
            .one_time_keys()
            .values()
            .map(|k| k.to_bytes())
            .collect();
        self.0.mark_keys_as_published();
        PublicBundle {
            identity_key: self.0.curve25519_key().to_bytes(),
            one_time_keys,
        }
    }

    pub fn identity_key(&self) -> [u8; 32] {
        self.0.curve25519_key().to_bytes()
    }

    /// Создаёт исходящую сессию к собеседнику по его identity и одному OTK.
    pub fn open_outbound(
        &self,
        their_identity: [u8; 32],
        their_otk: [u8; 32],
    ) -> Result<OlmSession, String> {
        let s = self
            .0
            .create_outbound_session(
                SessionConfig::version_1(),
                Curve25519PublicKey::from_bytes(their_identity),
                Curve25519PublicKey::from_bytes(their_otk),
            )
            .map_err(|e| e.to_string())?;
        Ok(OlmSession(s))
    }

    /// Принимает первое (pre-key) сообщение, возвращает сессию и открытый текст.
    pub fn accept_inbound(
        &mut self,
        their_identity: [u8; 32],
        msg: &Encrypted,
    ) -> Result<(OlmSession, Vec<u8>), String> {
        let m = OlmMessage::from_parts(msg.message_type, &msg.bytes).map_err(|e| e.to_string())?;
        let OlmMessage::PreKey(pk) = m else {
            return Err("expected pre-key message".into());
        };
        let r = self
            .0
            .create_inbound_session(
                SessionConfig::version_1(),
                Curve25519PublicKey::from_bytes(their_identity),
                &pk,
            )
            .map_err(|e| e.to_string())?;
        Ok((OlmSession(r.session), r.plaintext))
    }

    /// Зашифрованный pickle аккаунта (ключ 32 байта, хранить в secure storage).
    pub fn pickle(&self, key: &[u8; 32]) -> String {
        self.0.pickle().encrypt(key)
    }

    pub fn from_pickle(p: &str, key: &[u8; 32]) -> Result<Self, String> {
        let pk = vodozemac::olm::AccountPickle::from_encrypted(p, key).map_err(|e| e.to_string())?;
        Ok(Self(Account::from_pickle(pk)))
    }
}

impl Default for OlmAccount {
    fn default() -> Self {
        Self::new()
    }
}

pub struct OlmSession(Session);

impl OlmSession {
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Encrypted, String> {
        let (message_type, bytes) = self
            .0
            .encrypt(plaintext)
            .map_err(|e| e.to_string())?
            .to_parts();
        Ok(Encrypted { message_type, bytes })
    }

    pub fn decrypt(&mut self, msg: &Encrypted) -> Result<Vec<u8>, String> {
        let m = OlmMessage::from_parts(msg.message_type, &msg.bytes).map_err(|e| e.to_string())?;
        self.0.decrypt(&m).map_err(|e| e.to_string())
    }

    pub fn pickle(&self, key: &[u8; 32]) -> String {
        self.0.pickle().encrypt(key)
    }

    pub fn from_pickle(p: &str, key: &[u8; 32]) -> Result<Self, String> {
        let pk = vodozemac::olm::SessionPickle::from_encrypted(p, key).map_err(|e| e.to_string())?;
        Ok(Self(Session::from_pickle(pk)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (OlmAccount, OlmAccount, OlmSession, Encrypted) {
        let mut alice = OlmAccount::new();
        let mut bob = OlmAccount::new();
        let bundle = bob.publish_bundle(2);
        let mut sa = alice
            .open_outbound(bundle.identity_key, bundle.one_time_keys[0])
            .unwrap();
        let first = sa.encrypt(b"hello bob").unwrap();
        let _ = &mut alice;
        (alice, bob, sa, first)
    }

    #[test]
    fn full_conversation_both_directions() {
        let (alice, mut bob, mut sa, first) = pair();
        assert_eq!(first.message_type, 0);
        let (mut sb, pt) = bob.accept_inbound(alice.identity_key(), &first).unwrap();
        assert_eq!(pt, b"hello bob");
        let r = sb.encrypt(b"hi alice").unwrap();
        assert_eq!(sa.decrypt(&r).unwrap(), b"hi alice");
        let m2 = sa.encrypt(b"second").unwrap();
        assert_eq!(m2.message_type, 1);
        assert_eq!(sb.decrypt(&m2).unwrap(), b"second");
    }

    #[test]
    fn account_restore_preserves_unconsumed_one_time_keys() {
        let alice = OlmAccount::new();
        let mut bob = OlmAccount::new();
        let bundle = bob.publish_bundle(1);
        let key = [19u8; 32];

        // Simulate app restart after publishing the bundle but before the
        // first inbound pre-key message arrives.
        let mut restored_bob = OlmAccount::from_pickle(&bob.pickle(&key), &key).unwrap();
        let mut alice_session = alice
            .open_outbound(bundle.identity_key, bundle.one_time_keys[0])
            .unwrap();
        let first = alice_session.encrypt(b"after bob restart").unwrap();

        let (mut bob_session, plaintext) = restored_bob
            .accept_inbound(alice.identity_key(), &first)
            .unwrap();
        assert_eq!(plaintext, b"after bob restart");

        // The restored account must still enforce single-use semantics.
        assert!(restored_bob
            .accept_inbound(alice.identity_key(), &first)
            .is_err());

        let reply = bob_session.encrypt(b"session survived").unwrap();
        assert_eq!(alice_session.decrypt(&reply).unwrap(), b"session survived");
    }

    #[test]
    fn tampered_message_rejected() {
        let (alice, mut bob, mut sa, first) = pair();
        let (mut sb, _) = bob.accept_inbound(alice.identity_key(), &first).unwrap();
        let mut m = sa.encrypt(b"x").unwrap();
        let last = m.bytes.len() - 1;
        m.bytes[last] ^= 1;
        assert!(sb.decrypt(&m).is_err());
    }

    #[test]
    fn otk_is_single_use() {
        let (alice, mut bob, _sa, first) = pair();
        bob.accept_inbound(alice.identity_key(), &first).unwrap();
        assert!(bob.accept_inbound(alice.identity_key(), &first).is_err());
    }

    #[test]
    fn pickle_roundtrip_keeps_session() {
        let (alice, mut bob, mut sa, first) = pair();
        let (sb, _) = bob.accept_inbound(alice.identity_key(), &first).unwrap();
        let key = [7u8; 32];
        let mut sb2 = OlmSession::from_pickle(&sb.pickle(&key), &key).unwrap();
        let m = sa.encrypt(b"after restore").unwrap();
        assert_eq!(sb2.decrypt(&m).unwrap(), b"after restore");
        assert!(OlmSession::from_pickle(&sb.pickle(&key), &[8u8; 32]).is_err());
        let acc = OlmAccount::from_pickle(&bob.pickle(&key), &key).unwrap();
        assert_eq!(acc.identity_key(), bob.identity_key());
    }
}
