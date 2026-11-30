//! Double Ratchet (forward secrecy) — этап 7 ROADMAP_NATIVE.md.
//!
//! Прототип протокола поверх X25519 + XSalsa20-Poly1305-конвертов:
//! - KDF_RK: root key перемешивается DH-выходом при каждой смене
//!   ratchet-ключа собеседника (break-in recovery);
//! - KDF_CK: цепочка сообщений продвигается однонаправленно, ключи
//!   сообщений одноразовые и не хранятся (forward secrecy);
//! - шифрование каждого сообщения AES-256-GCM на одноразовом message key.
//!
//! Честные ограничения прототипа (задокументированы намеренно):
//! - skipped-message-keys store реализован (как в Signal): сообщения
//!   расшифровываются вне порядка; лимиты против DoS — MAX_SKIP ключей
//!   за один шаг и MAX_SKIPPED_KEYS одноразовых ключей в хранилище;
//! - заголовок (dh_pub, pn, n) передаётся открытым текстом — как в Signal;
//! - НЕ интегрирован в клиенты: мобильный клиент работает на конвертах
//!   x25519-box, сервер видит только конверты. Wire-формат сообщения
//!   определён (to_wire/from_wire: header || nonce || ciphertext,
//!   pn/n в little-endian); интеграция — после napi-rs/UniFFI-биндингов.
//! - состояние сериализуется через feature serde (postcard, varint):
//!   персистентность сессии между запусками; сериализованный blob содержит
//!   СЕКРЕТЫ (dh_self.secret_key, цепочки, skip-store) — хранить только
//!   в secure storage устройства (Keychain/Keystore/Keyring).

use std::collections::HashMap;

use crate::{CoreError, KeyPair, KEY_SIZE};
// RustCrypto 0.11-поколение (aes-gcm 0.11 / aead 0.6): nonce типизирован
// по шифру (Nonce<Aes256Gcm>), encrypt/decrypt принимают nonce по ссылке;
// aead::OsRng и AeadCore::generate_nonce удалены — энтропию даёт OsRng
// crypto_box-линии (rand_core 0.6, см. Cargo.toml).
use aes_gcm::aead::{Aead, Nonce};
use aes_gcm::{Aes256Gcm, KeyInit};
use hmac::{Hmac, Mac};
use rand_core::RngCore;
use sha2::Sha256;

/// Размер nonce AES-256-GCM (12 байт).
pub const AEAD_NONCE_SIZE: usize = 12;
/// dh_pub (32) + pn (4) + n (4). Публичная: нужна биндингам и вызывающим
/// для проверки минимальной длины wire-сообщения.
pub const HEADER_SIZE: usize = KEY_SIZE + 4 + 4;
/// Максимум message-ключей, выводимых в skip-store за один шаг (анти-DoS).
pub const MAX_SKIP: u32 = 2000;
/// Максимум одноразовых ключей в skip-store одновременно.
pub const MAX_SKIPPED_KEYS: usize = 500;

type HmacSha256 = Hmac<Sha256>;

fn hmac256(key: &[u8], data: &[u8]) -> [u8; 32] {
    // hmac 0.13: new_from_slice — из KeyInit (crypto-common 0.2, общий с
    // aes-gcm 0.11), а не из Mac, как в 0.12.
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(data);
    let out = mac.finalize().into_bytes();
    let mut res = [0u8; 32];
    res.copy_from_slice(&out);
    res
}

/// KDF_RK: перемешать root key новым DH-выходом. Возвращает (root, chain).
fn kdf_rk(root: &[u8; 32], dh_out: &[u8; KEY_SIZE]) -> ([u8; 32], [u8; 32]) {
    let mut data1 = dh_out.to_vec();
    data1.push(0x01);
    let mut data2 = dh_out.to_vec();
    data2.push(0x02);
    (hmac256(root, &data1), hmac256(root, &data2))
}

/// KDF_CK: продвинуть цепочку. Однонаправленно: из next нельзя вернуть current.
fn kdf_ck(chain: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    (hmac256(chain, &[0x01]), hmac256(chain, &[0x02]))
}

/// Raw X25519 (DH-выход для KDF_RK). Симметричен:
/// x25519(a_priv, b_pub) == x25519(b_priv, a_pub).
fn x25519(secret: &[u8; KEY_SIZE], remote_public: &[u8; KEY_SIZE]) -> [u8; KEY_SIZE] {
    let s = x25519_dalek::StaticSecret::from(*secret);
    let pk = x25519_dalek::PublicKey::from(*remote_public);
    let shared = s.diffie_hellman(&pk);
    let mut out = [0u8; KEY_SIZE];
    out.copy_from_slice(shared.as_bytes());
    out
}

fn serialize_header(dh_pub: &[u8; KEY_SIZE], pn: u32, n: u32) -> Vec<u8> {
    let mut h = Vec::with_capacity(HEADER_SIZE);
    h.extend_from_slice(dh_pub);
    h.extend_from_slice(&pn.to_le_bytes());
    h.extend_from_slice(&n.to_le_bytes());
    h
}

fn parse_header(bytes: &[u8]) -> Result<([u8; KEY_SIZE], u32, u32), CoreError> {
    if bytes.len() != HEADER_SIZE {
        return Err(CoreError::BadHeader);
    }
    let mut dh_pub = [0u8; KEY_SIZE];
    dh_pub.copy_from_slice(&bytes[..KEY_SIZE]);
    let pn = u32::from_le_bytes(bytes[KEY_SIZE..KEY_SIZE + 4].try_into().unwrap());
    let n = u32::from_le_bytes(bytes[KEY_SIZE + 4..HEADER_SIZE].try_into().unwrap());
    Ok((dh_pub, pn, n))
}

/// AEAD-расшифровка одноразовым message key (AES-256-GCM).
fn aead_decrypt(message_key: &[u8; 32], nonce: &[u8; AEAD_NONCE_SIZE], ciphertext: &[u8]) -> Result<Vec<u8>, CoreError> {
    let cipher = Aes256Gcm::new_from_slice(message_key).map_err(|_| CoreError::Aead)?;
    cipher
        .decrypt(<&Nonce<Aes256Gcm>>::from(nonce), ciphertext)
        .map_err(|_| CoreError::Aead)
}

/// Сообщение Double Ratchet: открытый заголовок + AEAD-шифротекст.
/// Заголовок = dh_pub (текущий ratchet-ключ отправителя) || pn || n.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RatchetMessage {
    pub header: Vec<u8>,
    pub nonce: [u8; AEAD_NONCE_SIZE],
    pub ciphertext: Vec<u8>,
}

impl RatchetMessage {
    /// Wire-формат сообщения для транспорта и биндингов:
    /// header (HEADER_SIZE = dh_pub || pn LE || n LE) || nonce (12) || ciphertext.
    /// Раскладка фиксированная, без length-prefix: длины всех частей известны
    /// из констант, шифротекст — всё, что осталось.
    pub fn to_wire(&self) -> Vec<u8> {
        let mut out =
            Vec::with_capacity(self.header.len() + AEAD_NONCE_SIZE + self.ciphertext.len());
        out.extend_from_slice(&self.header);
        out.extend_from_slice(&self.nonce);
        out.extend_from_slice(&self.ciphertext);
        out
    }

    /// Обратное преобразование. Валидирует минимальную длину
    /// (HEADER_SIZE + AEAD_NONCE_SIZE) и структуру заголовка сразу,
    /// а не лениво на decrypt: битые байты отклоняются на границе формата.
    pub fn from_wire(bytes: &[u8]) -> Result<Self, CoreError> {
        if bytes.len() < HEADER_SIZE + AEAD_NONCE_SIZE {
            return Err(CoreError::BadHeader);
        }
        let header = bytes[..HEADER_SIZE].to_vec();
        // немедленная проверка структуры заголовка (длина уже верна —
        // parse_header проверит ровно HEADER_SIZE байт)
        let _ = parse_header(&header)?;
        let mut nonce = [0u8; AEAD_NONCE_SIZE];
        nonce.copy_from_slice(&bytes[HEADER_SIZE..HEADER_SIZE + AEAD_NONCE_SIZE]);
        let ciphertext = bytes[HEADER_SIZE + AEAD_NONCE_SIZE..].to_vec();
        Ok(RatchetMessage {
            header,
            nonce,
            ciphertext,
        })
    }
}

/// Состояние Double Ratchet одной стороны диалога.
///
/// Секретные поля (root_key, цепочки, dh_self.secret_key) НИКОГДА не
/// сериализуются наружу целиком в проде — хранить только в secure storage
/// устройства; состояние serializable только для персистентности сессии.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct RatchetState {
    root_key: [u8; 32],
    dh_self: KeyPair,
    dh_remote: Option<[u8; KEY_SIZE]>,
    chain_send: Option<[u8; 32]>,
    chain_recv: Option<[u8; 32]>,
    send_count: u32,
    recv_count: u32,
    prev_send_count: u32,
    /// Одноразовые ключи пропущенных сообщений: (dh_pub, n) -> message_key.
    skipped: HashMap<([u8; KEY_SIZE], u32), [u8; 32]>,
}

impl RatchetState {
    /// Инициирующая сторона (пишет первой). shared_secret — предварительный
    /// DH (например, X25519 от identity-ключей из реестра UserKey),
    /// remote_ratchet_public — ratchet-ключ собеседника.
    pub fn init_initiator(
        shared_secret: &[u8; 32],
        remote_ratchet_public: &[u8; KEY_SIZE],
    ) -> Self {
        let dh_self = crate::generate_keypair();
        let dh_out = x25519(&dh_self.secret_key, remote_ratchet_public);
        let (root, chain_send) = kdf_rk(shared_secret, &dh_out);
        RatchetState {
            root_key: root,
            dh_self,
            dh_remote: Some(*remote_ratchet_public),
            chain_send: Some(chain_send),
            chain_recv: None,
            skipped: HashMap::new(),
            send_count: 0,
            recv_count: 0,
            prev_send_count: 0,
        }
    }

    /// Отвечающая сторона: отправка невозможна до первого полученного
    /// сообщения (нужен ratchet-ключ собеседника — как PreKey в Signal).
    pub fn init_responder(shared_secret: &[u8; 32], my_ratchet_keypair: KeyPair) -> Self {
        RatchetState {
            root_key: *shared_secret,
            dh_self: my_ratchet_keypair,
            dh_remote: None,
            chain_send: None,
            chain_recv: None,
            skipped: HashMap::new(),
            send_count: 0,
            recv_count: 0,
            prev_send_count: 0,
        }
    }

    /// Зашифровать сообщение: продвинуть цепочку отправки, одноразовый
    /// message key -> AES-256-GCM. DH-ratchet здесь НЕ выполняется (только
    /// на decrypt при смене ключа собеседника) — как в Signal.
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<RatchetMessage, CoreError> {
        let chain = self
            .chain_send
            .as_mut()
            .ok_or(CoreError::NotInitialized)?;
        let (next_chain, message_key) = kdf_ck(chain);
        *chain = next_chain;

        let n = self.send_count;
        self.send_count += 1;

        let header = serialize_header(&self.dh_self.public_key, self.prev_send_count, n);

        let cipher = Aes256Gcm::new_from_slice(&message_key).map_err(|_| CoreError::Aead)?;
        // aead 0.6 не генерирует nonce сам: 12 случайных байт из OsRng
        // (crypto_box-линия rand_core 0.6 — тот же источник, что lib.rs).
        let mut nonce_arr = [0u8; AEAD_NONCE_SIZE];
        crypto_box::aead::OsRng.fill_bytes(&mut nonce_arr);

        let ciphertext = cipher
            .encrypt(<&Nonce<Aes256Gcm>>::from(&nonce_arr), plaintext)
            .map_err(|_| CoreError::Aead)?;

        Ok(RatchetMessage {
            header,
            nonce: nonce_arr,
            ciphertext,
        })
    }

    /// Расшифровать сообщение. Если dh_pub из заголовка отличается от
    /// текущего ключа собеседника — выполняется DH-ratchet: оба root и
    /// цепочки перевыводятся, счётчики сбрасываются.
    pub fn decrypt(&mut self, msg: &RatchetMessage) -> Result<Vec<u8>, CoreError> {
        // A malformed/forged ciphertext must not consume a skipped message key
        // or advance DH/chain counters. Apply all mutations to a candidate and
        // commit only after AEAD authentication succeeds.
        let mut candidate = self.clone();
        let plaintext = candidate.decrypt_inner(msg)?;
        *self = candidate;
        Ok(plaintext)
    }

    fn decrypt_inner(&mut self, msg: &RatchetMessage) -> Result<Vec<u8>, CoreError> {
        let (dh_pub, pn, n) = parse_header(&msg.header)?;

        // 1. Ключ пропущенного сообщения (skip-store): одноразовый,
        //    изымается из хранилища при использовании.
        if let Some(message_key) = self.skipped.remove(&(dh_pub, n)) {
            return aead_decrypt(&message_key, &msg.nonce, &msg.ciphertext);
        }

        // 2. DH-ratchet при смене ключа собеседника: сначала сохраняем
        //    ключи пропущенных сообщений ЕГО старой цепочки (до pn).
        if self.dh_remote.map_or(true, |r| r != dh_pub) {
            self.skip_message_keys(pn)?;

            let dh_out = x25519(&self.dh_self.secret_key, &dh_pub);
            let (root, chain_recv) = kdf_rk(&self.root_key, &dh_out);
            self.root_key = root;
            self.chain_recv = Some(chain_recv);
            self.recv_count = 0;
            self.dh_remote = Some(dh_pub);

            // свой новый ratchet-ключ + исходящая цепочка под него
            self.dh_self = crate::generate_keypair();
            let dh_out2 = x25519(&self.dh_self.secret_key, &dh_pub);
            let (root2, chain_send) = kdf_rk(&self.root_key, &dh_out2);
            self.root_key = root2;
            self.chain_send = Some(chain_send);
            self.prev_send_count = self.send_count;
            self.send_count = 0;
        }

        // 3. Пропустить ключи до n в текущей входящей цепочке
        if n > self.recv_count {
            self.skip_message_keys(n)?;
        }
        if n < self.recv_count {
            // ключ для n уже выведен и использован — повтор = replay
            return Err(CoreError::OutOfOrder);
        }

        let chain = self
            .chain_recv
            .as_mut()
            .ok_or(CoreError::NotInitialized)?;
        let (next_chain, message_key) = kdf_ck(chain);
        *chain = next_chain;
        self.recv_count += 1;

        aead_decrypt(&message_key, &msg.nonce, &msg.ciphertext)
    }

    /// Вывести и сохранить одноразовые ключи сообщений [recv_count, until)
    /// текущей входящей цепочки (skip-store, как в Signal). Лимиты: не более
    /// MAX_SKIP ключей за один шаг и MAX_SKIPPED_KEYS в хранилище (анти-DoS).
    fn skip_message_keys(&mut self, until: u32) -> Result<(), CoreError> {
        if self.chain_recv.is_none() {
            // входящей цепочки ещё нет (первое сообщение) — нечего пропускать
            return Ok(());
        }
        if until.saturating_sub(self.recv_count) > MAX_SKIP {
            return Err(CoreError::OutOfOrder);
        }
        while self.recv_count < until {
            if self.skipped.len() >= MAX_SKIPPED_KEYS {
                return Err(CoreError::OutOfOrder);
            }
            let chain = self
                .chain_recv
                .as_mut()
                .ok_or(CoreError::NotInitialized)?;
            let (next_chain, message_key) = kdf_ck(chain);
            *chain = next_chain;
            let dh = self.dh_remote.ok_or(CoreError::NotInitialized)?;
            self.skipped.insert((dh, self.recv_count), message_key);
            self.recv_count += 1;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generate_keypair;

    /// Живая сессия: identity-ключи обоих, одинаковый shared secret
    /// (как из реестра публичных ключей UserKey), ratchet-ключ Боба.
    fn session() -> (RatchetState, RatchetState) {
        let alice_identity = generate_keypair();
        let bob_identity = generate_keypair();
        let sk_a = x25519(&alice_identity.secret_key, &bob_identity.public_key);
        let sk_b = x25519(&bob_identity.secret_key, &alice_identity.public_key);
        assert_eq!(sk_a, sk_b);

        let bob_ratchet = generate_keypair();
        let alice = RatchetState::init_initiator(&sk_a, &bob_ratchet.public_key);
        let bob = RatchetState::init_responder(&sk_b, bob_ratchet);
        (alice, bob)
    }

    #[test]
    fn bidirectional_roundtrip_multiple_ratchets() {
        let (mut alice, mut bob) = session();

        // Alice -> Bob (первое сообщение инициирует ratchet у Боба)
        let m1 = alice.encrypt(b"Hello doctor").unwrap();
        assert_eq!(bob.decrypt(&m1).unwrap(), b"Hello doctor".to_vec());

        // Bob -> Alice (Bob отвечает: Alice делает ratchet на его новом ключе)
        let m2 = bob.encrypt(b"Hello patient").unwrap();
        assert_eq!(alice.decrypt(&m2).unwrap(), b"Hello patient".to_vec());

        // несколько сообщений в одну сторону без ratchet
        for i in 0..5u8 {
            let m = alice.encrypt(&[b'a', i]).unwrap();
            assert_eq!(bob.decrypt(&m).unwrap(), vec![b'a', i]);
        }

        // и обратно
        for i in 0..5u8 {
            let m = bob.encrypt(&[b'b', i]).unwrap();
            assert_eq!(alice.decrypt(&m).unwrap(), vec![b'b', i]);
        }
    }

    #[test]
    fn forward_secrecy_old_message_keys_gone() {
        let (mut alice, mut bob) = session();
        let m1 = alice.encrypt(b"first").unwrap();
        assert_eq!(bob.decrypt(&m1).unwrap(), b"first".to_vec());

        // тот же n повторно = ключ цепочки уже продвинут — сообщение
        // старым ключом не расшифровывается (forward secrecy)
        let replay = RatchetMessage {
            header: m1.header.clone(),
            nonce: m1.nonce,
            ciphertext: m1.ciphertext.clone(),
        };
        assert_eq!(bob.decrypt(&replay), Err(CoreError::OutOfOrder));

        // второе сообщение ок
        let m2 = alice.encrypt(b"second").unwrap();
        assert_eq!(bob.decrypt(&m2).unwrap(), b"second".to_vec());
    }

    #[test]
    fn out_of_order_decoded_via_skip_store() {
        let (mut alice, mut bob) = session();
        let m1 = alice.encrypt(b"one").unwrap();
        let m2 = alice.encrypt(b"two").unwrap();

        // m2 приходит раньше m1: skip-store выводит ключ n=1 и расшифровывает
        assert_eq!(bob.decrypt(&m2).unwrap(), b"two".to_vec());
        // m1 доходит позже и расшифровывается из skip-store
        assert_eq!(bob.decrypt(&m1).unwrap(), b"one".to_vec());
        // повтор m2: ключ уже израсходован (одноразовость), replay отклонён
        let replay = RatchetMessage {
            header: m2.header.clone(),
            nonce: m2.nonce,
            ciphertext: m2.ciphertext.clone(),
        };
        assert_eq!(bob.decrypt(&replay), Err(CoreError::OutOfOrder));
    }

    #[test]
    fn too_many_skipped_rejected() {
        let (mut alice, mut bob) = session();
        let m1 = alice.encrypt(b"x").unwrap();
        // подделанный заголовок с далёким n: skip-store отказывает (анти-DoS)
        let mut m = RatchetMessage {
            header: m1.header.clone(),
            nonce: m1.nonce,
            ciphertext: m1.ciphertext.clone(),
        };
        let n = MAX_SKIP + 5;
        m.header[KEY_SIZE + 4..HEADER_SIZE].copy_from_slice(&n.to_le_bytes());
        assert_eq!(bob.decrypt(&m), Err(CoreError::OutOfOrder));
    }

    #[test]
    fn responder_cannot_send_before_first_receive() {
        let (_alice, mut bob) = session();
        assert_eq!(bob.encrypt(b"early"), Err(CoreError::NotInitialized));
    }

    #[test]
    fn tampered_ciphertext_rejected_without_advancing_state() {
        let (mut alice, mut bob) = session();
        let valid = alice.encrypt(b"integrity").unwrap();
        let mut tampered = valid.clone();
        tampered.ciphertext[0] ^= 0xFF;
        assert_eq!(bob.decrypt(&tampered), Err(CoreError::Aead));
        assert_eq!(bob.decrypt(&valid).unwrap(), b"integrity".to_vec());
    }

    #[test]
    fn tampered_skipped_message_does_not_consume_skip_key() {
        let (mut alice, mut bob) = session();
        let first = alice.encrypt(b"first").unwrap();
        let second = alice.encrypt(b"second").unwrap();
        assert_eq!(bob.decrypt(&second).unwrap(), b"second".to_vec());

        let mut tampered = first.clone();
        tampered.ciphertext[0] ^= 0x80;
        assert_eq!(bob.decrypt(&tampered), Err(CoreError::Aead));
        assert_eq!(bob.decrypt(&first).unwrap(), b"first".to_vec());
    }

    #[test]
    fn bad_header_rejected() {
        let (mut alice, mut bob) = session();
        let mut m = alice.encrypt(b"x").unwrap();
        m.header.truncate(10);
        assert_eq!(bob.decrypt(&m), Err(CoreError::BadHeader));
    }

    #[test]
    fn headers_advance_counter() {
        let (mut alice, mut _bob) = session();
        let h1 = alice.encrypt(b"1").unwrap().header;
        let h2 = alice.encrypt(b"2").unwrap().header;
        // одинаковый dh_pub (ratchet не менялся), разные n
        assert_eq!(h1[..KEY_SIZE], h2[..KEY_SIZE]);
        assert_ne!(h1[KEY_SIZE..], h2[KEY_SIZE..]);
    }

    #[test]
    fn wire_roundtrip_and_decrypt() {
        let (mut alice, mut bob) = session();
        let m = alice.encrypt(b"over the wire").unwrap();
        let wire = m.to_wire();
        // фиксированная раскладка: header 40 + nonce 12 + шифротекст
        assert_eq!(wire.len(), HEADER_SIZE + AEAD_NONCE_SIZE + m.ciphertext.len());
        let restored = RatchetMessage::from_wire(&wire).unwrap();
        assert_eq!(restored, m);
        assert_eq!(bob.decrypt(&restored).unwrap(), b"over the wire".to_vec());
    }

    #[test]
    fn wire_too_short_rejected() {
        let (mut alice, mut _bob) = session();
        let wire = alice.encrypt(b"x").unwrap().to_wire();
        // обрезка до 51 байта < header(40) + nonce(12)
        let truncated = &wire[..HEADER_SIZE + AEAD_NONCE_SIZE - 1];
        assert_eq!(RatchetMessage::from_wire(truncated), Err(CoreError::BadHeader));
    }

    #[test]
    fn wire_tampered_ciphertext_rejected_by_aead() {
        let (mut alice, mut bob) = session();
        let wire = alice.encrypt(b"integrity").unwrap().to_wire();
        let mut bad = wire.clone();
        let last = bad.len() - 1;
        bad[last] ^= 0xFF;
        let m = RatchetMessage::from_wire(&bad).unwrap();
        assert_eq!(bob.decrypt(&m), Err(CoreError::Aead));
    }

    #[cfg(feature = "serde")]
    mod serde_persistence {
        use super::*;

        // «Перезапуск приложения»: обе стороны переживают
        // serialize -> deserialize и продолжают диалог без потери ключей.
        #[test]
        fn session_survives_serialization_roundtrip() {
            let (mut alice, mut bob) = session();
            let m1 = alice.encrypt(b"hello").unwrap();
            assert_eq!(bob.decrypt(&m1).unwrap(), b"hello".to_vec());

            // postcard: to_allocvec/from_bytes (serde, varint-формат).
            let alice_blob = postcard::to_allocvec(&alice).unwrap();
            let bob_blob = postcard::to_allocvec(&bob).unwrap();
            let mut alice2: RatchetState = postcard::from_bytes(&alice_blob).unwrap();
            let mut bob2: RatchetState = postcard::from_bytes(&bob_blob).unwrap();

            let m2 = alice2.encrypt(b"after restart").unwrap();
            assert_eq!(bob2.decrypt(&m2).unwrap(), b"after restart".to_vec());
            let m3 = bob2.encrypt(b"reply after restart").unwrap();
            assert_eq!(alice2.decrypt(&m3).unwrap(), b"reply after restart".to_vec());
        }

        // skip-store — часть состояния: отложенное внеочередное сообщение
        // расшифровывается и после «перезапуска»; replay по-прежнему отклонён.
        #[test]
        fn skip_store_survives_serialization() {
            let (mut alice, mut bob) = session();
            let m1 = alice.encrypt(b"first").unwrap();
            let m2 = alice.encrypt(b"second").unwrap();
            assert_eq!(bob.decrypt(&m2).unwrap(), b"second".to_vec());

            let blob = postcard::to_allocvec(&bob).unwrap();
            let mut bob2: RatchetState = postcard::from_bytes(&blob).unwrap();
            assert_eq!(bob2.decrypt(&m1).unwrap(), b"first".to_vec());

            let replay = RatchetMessage {
                header: m1.header.clone(),
                nonce: m1.nonce,
                ciphertext: m1.ciphertext.clone(),
            };
            assert_eq!(bob2.decrypt(&replay), Err(CoreError::OutOfOrder));
        }

        // Сериализованный blob содержит секреты (dh_self.secret_key) —
        // честная пометка: персистентность ТОЛЬКО в secure storage.
        #[test]
        fn serialized_blob_contains_secrets() {
            let (mut alice, _bob) = session();
            let _ = alice.encrypt(b"x").unwrap();
            let blob = postcard::to_allocvec(&alice).unwrap();
            let secret = alice.dh_self.secret_key;
            assert!(blob.windows(32).any(|w| w == secret.as_slice()));
        }
    }
}
