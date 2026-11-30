// Протокол olm-v1 для desktop: чистая логика без tauri и без keyring.
//
// Wire-формат и поведение повторяют web/src/services/olmCrypto.js
// (docs/E2E_PROTOCOL.md): конверт
//   { v:1, alg:"olm-v1", from:<keyId отправителя>,
//     boxes:{ <userId>: <base64> }, types:{ <userId>: 0|1 } }.
// Бокс отправителя самому себе: nacl.secretbox ключом истории устройства,
// base64(nonce[24] || secretbox). Остальные боксы — Olm (medchat-core, feature
// olm, vodozemac), type 0 = pre-key, 1 = обычное сообщение.
//
// Хранилище абстрагировано трейтом RawKv: в приложении это системный keyring
// (main.rs), в тестах — память. Секреты (ключи pickle/истории/кеша) лежат
// в ОТДЕЛЬНОМ хранилище от pickle'ов. Длинные blob'ы режутся на части
// (ChunkedKv): аккаунт с 50 one-time ключами не помещается в одну запись
// Windows Credential Manager (лимит blob 2560 байт).
//
// Секреты не логируются: ни один тип здесь не реализует Debug, тексты ошибок
// не содержат ключей и открытого текста.

use std::collections::BTreeMap;
use std::path::Path;

use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    Engine as _,
};
use crypto_secretbox::{
    aead::{Aead, KeyInit},
    Key, Nonce, XSalsa20Poly1305,
};
use medchat_core::olm::{Encrypted, OlmAccount, OlmSession};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};

pub const ALG: &str = "olm-v1";
/// Размер пачки one-time ключей и порог пополнения — как в web-клиенте.
pub const OTK_BATCH: usize = 50;
pub const OTK_LOW_WATERMARK: u32 = 20;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;

// ----- байты / base64 / случайность -----

fn rand_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    OsRng.fill_bytes(&mut b);
    b
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn b64e(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Декодирует base64 с паддингом и без (как остальной desktop-код).
fn b64d(text: &str) -> Result<Vec<u8>, String> {
    STANDARD
        .decode(text)
        .or_else(|_| STANDARD_NO_PAD.decode(text))
        .map_err(|_| "olm: invalid base64".to_string())
}

fn b64_32(text: &str, what: &str) -> Result<[u8; 32], String> {
    b64d(text)?
        .try_into()
        .map_err(|_| format!("olm: {what} must be 32 bytes"))
}

// ----- nacl.secretbox (бокс себе и кеш) -----

/// base64-совместимый с web формат: nonce[24] || secretbox(tag || ciphertext).
pub fn secretbox_seal(key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let nonce: [u8; NONCE_LEN] = rand_bytes();
    let cipher = XSalsa20Poly1305::new(Key::from_slice(key));
    let ct = cipher
        .encrypt(Nonce::from_slice(&nonce), plaintext)
        .map_err(|_| "olm: secretbox seal failed".to_string())?;
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

pub fn secretbox_open(key: &[u8; 32], bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < NONCE_LEN + TAG_LEN {
        return Err("olm: self-box too short".into());
    }
    let cipher = XSalsa20Poly1305::new(Key::from_slice(key));
    cipher
        .decrypt(Nonce::from_slice(&bytes[..NONCE_LEN]), &bytes[NONCE_LEN..])
        .map_err(|_| "olm: self-box authentication failed".to_string())
}

// ----- хранилище -----

/// Минимальный key-value поверх keyring (или памяти в тестах). get отсутствующей
/// записи — Ok(None), delete отсутствующей — Ok(()).
pub trait RawKv {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String>;
    fn put(&self, key: &str, value: &[u8]) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

/// Режет значение на части ≤ chunk байт. Заголовок `v1:<gen>:<count>` пишется
/// последним: пока он не переключён, читатель видит прежнее значение целиком
/// (части нового поколения лежат под другими именами).
pub struct ChunkedKv<S: RawKv> {
    inner: S,
    chunk: usize,
}

impl<S: RawKv> ChunkedKv<S> {
    pub fn new(inner: S, chunk: usize) -> Self {
        assert!(chunk > 0);
        Self { inner, chunk }
    }

    fn parse_header(raw: &[u8]) -> Result<(String, usize), String> {
        let text = std::str::from_utf8(raw).map_err(|_| "olm: bad chunk header".to_string())?;
        let mut it = text.split(':');
        match (it.next(), it.next(), it.next(), it.next()) {
            (Some("v1"), Some(gen), Some(count), None) if !gen.is_empty() => {
                let n = count
                    .parse::<usize>()
                    .map_err(|_| "olm: bad chunk header".to_string())?;
                Ok((gen.to_string(), n))
            }
            _ => Err("olm: bad chunk header".into()),
        }
    }

    fn part(key: &str, gen: &str, i: usize) -> String {
        format!("{key}#{gen}#{i}")
    }
}

impl<S: RawKv> RawKv for ChunkedKv<S> {
    fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        let Some(h) = self.inner.get(key)? else {
            return Ok(None);
        };
        let (gen, count) = Self::parse_header(&h)?;
        let mut out = Vec::new();
        for i in 0..count {
            let p = self
                .inner
                .get(&Self::part(key, &gen, i))?
                .ok_or_else(|| "olm: storage chunk missing".to_string())?;
            out.extend_from_slice(&p);
        }
        Ok(Some(out))
    }

    fn put(&self, key: &str, value: &[u8]) -> Result<(), String> {
        let old = match self.inner.get(key)? {
            Some(h) => Self::parse_header(&h).ok(),
            None => None,
        };
        let gen = hex(&rand_bytes::<8>());
        let parts: Vec<&[u8]> = value.chunks(self.chunk).collect();
        for (i, p) in parts.iter().enumerate() {
            self.inner.put(&Self::part(key, &gen, i), p)?;
        }
        self.inner
            .put(key, format!("v1:{gen}:{}", parts.len()).as_bytes())?;
        if let Some((og, oc)) = old {
            // прежнее поколение больше не нужно; сбой удаления не критичен
            for i in 0..oc {
                let _ = self.inner.delete(&Self::part(key, &og, i));
            }
        }
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        if let Some(h) = self.inner.get(key)? {
            if let Ok((gen, count)) = Self::parse_header(&h) {
                for i in 0..count {
                    self.inner.delete(&Self::part(key, &gen, i))?;
                }
            }
        }
        self.inner.delete(key)
    }
}

// ----- кеш открытого текста входящих -----

/// Olm не расшифровывает одно сообщение дважды (ratchet двигается), поэтому
/// открытый текст чужих сообщений кешируется по id сообщения. Значения
/// запечатаны ключом кеша (secretbox), сам кеш — JSON-файл в каталоге данных
/// приложения (в keyring по записи на сообщение было бы слишком тяжело).
#[derive(Default, Serialize, Deserialize)]
pub struct MessageCache {
    #[serde(default)]
    v: u32,
    #[serde(default)]
    entries: BTreeMap<String, String>,
}

impl MessageCache {
    pub fn get(&self, key: &[u8; 32], message_id: &str) -> Result<Option<String>, String> {
        let Some(b) = self.entries.get(message_id) else {
            return Ok(None);
        };
        let plain = secretbox_open(key, &b64d(b)?)?;
        String::from_utf8(plain)
            .map(Some)
            .map_err(|_| "olm: cached plaintext is not UTF-8".to_string())
    }

    pub fn put(&mut self, key: &[u8; 32], message_id: &str, plaintext: &str) -> Result<(), String> {
        let sealed = secretbox_seal(key, plaintext.as_bytes())?;
        self.v = 1;
        self.entries.insert(message_id.to_string(), b64e(&sealed));
        Ok(())
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Нет файла — пустой кеш; битый файл — ошибка (молча не затираем).
    pub fn load_file(path: &Path) -> Result<Self, String> {
        match std::fs::read(path) {
            Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("olm cache parse: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(format!("olm cache read: {e}")),
        }
    }

    /// Запись через временный файл + rename: оборванная запись не портит кеш.
    pub fn save_file(&self, path: &Path) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("olm cache dir: {e}"))?;
        }
        let tmp = path.with_extension("tmp");
        let bytes = serde_json::to_vec(self).map_err(|e| format!("olm cache encode: {e}"))?;
        std::fs::write(&tmp, bytes).map_err(|e| format!("olm cache write: {e}"))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("olm cache rename: {e}"))
    }
}

// ----- типы -----

/// Запись устройства (в blob-хранилище). Секретов нет: pickle зашифрован
/// ключом, который лежит в отдельном хранилище.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceRecord {
    key_id: String,
    identity_key: String,
    pending: Vec<String>,
    available: u32,
    account_pickle: String,
}

impl DeviceRecord {
    fn info(&self) -> DeviceInfo {
        DeviceInfo {
            key_id: self.key_id.clone(),
            identity_key: self.identity_key.clone(),
            pending_one_time_keys: self.pending.clone(),
            available_one_time_keys: self.available,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionRecord {
    pickle: String,
    peer_identity_key: String,
}

/// Публичное состояние устройства. pending_one_time_keys — ещё не принятые
/// сервером ключи (их надо отправить в POST /api/keys/olm, затем olm_publish_ack).
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub key_id: String,
    pub identity_key: String,
    pub pending_one_time_keys: Vec<String>,
    pub available_one_time_keys: u32,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Participant {
    pub user_id: String,
    pub key_id: String,
    pub identity_key: String,
}

/// Для какого участника нужно получить one-time ключ (POST /api/chats/:id/olm-claim).
#[derive(Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClaimRequest {
    pub user_id: String,
    pub key_id: String,
}

/// Ответ olm-claim по участнику.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub user_id: String,
    pub claim_id: String,
    pub identity_key: String,
    pub one_time_key: String,
}

/// claimId выдаёт сервер: см. `PATCH /api/keys` в validators/key.js —
/// `^[0-9a-f]{32}$` (128-битный идентификатор в нижнем hex).
fn is_valid_claim_id(claim_id: &str) -> bool {
    claim_id.len() == 32 && claim_id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Serialize, Deserialize)]
pub struct Envelope {
    pub v: u64,
    pub alg: String,
    pub from: String,
    pub boxes: BTreeMap<String, String>,
    pub types: BTreeMap<String, u64>,
}

/// Запись реестра ключей чата (GET /api/chats/:id/keys), нужные поля.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatKey {
    pub user_id: String,
    pub algorithm: Option<String>,
    pub is_active: Option<bool>,
}

/// 'olm-v1' только если у КАЖДОГО участника есть активный ключ olm-v1
/// (как chooseAlg в web).
pub fn choose_alg(keys: &[ChatKey], participants: &[String]) -> &'static str {
    const FALLBACK: &str = "x25519-box";
    if keys.is_empty() {
        return FALLBACK;
    }
    let mut users: BTreeMap<&str, bool> = BTreeMap::new();
    for k in keys {
        if k.user_id.is_empty() {
            continue;
        }
        let ok = k.algorithm.as_deref() == Some(ALG) && k.is_active != Some(false);
        let e = users.entry(k.user_id.as_str()).or_insert(false);
        *e = *e || ok;
    }
    if participants.iter().any(|p| !users.contains_key(p.as_str())) {
        return FALLBACK;
    }
    if users.is_empty() || users.values().any(|ok| !ok) {
        return FALLBACK;
    }
    ALG
}

fn normalize_peers(
    me: &str,
    participants: &[Participant],
) -> Result<BTreeMap<String, Participant>, String> {
    let mut peers: BTreeMap<String, Participant> = BTreeMap::new();
    for p in participants {
        if p.user_id.is_empty() || p.user_id == me {
            continue;
        }
        if p.key_id.is_empty() || p.identity_key.is_empty() {
            return Err(format!(
                "olm: participant {} needs keyId and identityKey",
                p.user_id
            ));
        }
        if let Some(prev) = peers.get(&p.user_id) {
            if prev.key_id != p.key_id {
                return Err(format!(
                    "olm: olm-v1 supports one device per user, got several for {}",
                    p.user_id
                ));
            }
        }
        peers.insert(p.user_id.clone(), p.clone());
    }
    Ok(peers)
}

// ----- движок -----

/// blobs — pickle'ы и записи устройства/сессий; keys — ключи pickle/истории/
/// кеша (отдельное хранилище, отдельный service keyring).
pub struct Olm<'a, B: RawKv, K: RawKv> {
    blobs: &'a B,
    keys: &'a K,
}

fn dev_key(user: &str) -> String {
    format!("device.{user}")
}

fn sess_key(me: &str, peer: &str, peer_key: &str) -> String {
    format!("session.{me}.{peer}.{peer_key}")
}

fn secret_name(kind: &str, user: &str) -> String {
    format!("{kind}.{user}")
}

impl<'a, B: RawKv, K: RawKv> Olm<'a, B, K> {
    pub fn new(blobs: &'a B, keys: &'a K) -> Self {
        Self { blobs, keys }
    }

    fn load_record(&self, user: &str) -> Result<Option<DeviceRecord>, String> {
        match self.blobs.get(&dev_key(user))? {
            None => Ok(None),
            Some(b) => serde_json::from_slice(&b)
                .map(Some)
                .map_err(|e| format!("olm device record parse: {e}")),
        }
    }

    fn save_record(&self, user: &str, rec: &DeviceRecord) -> Result<(), String> {
        let b = serde_json::to_vec(rec).map_err(|e| format!("olm device record encode: {e}"))?;
        self.blobs.put(&dev_key(user), &b)
    }

    /// Существующий секрет; отсутствие — ошибка (не пересоздаём молча: pickle
    /// стал бы нечитаемым).
    fn secret(&self, kind: &str, user: &str) -> Result<[u8; 32], String> {
        let raw = self
            .keys
            .get(&secret_name(kind, user))?
            .ok_or_else(|| format!("olm: {kind} key is missing in secure storage"))?;
        raw.try_into()
            .map_err(|_| format!("olm: {kind} key in secure storage is corrupted"))
    }

    fn secret_or_create(&self, kind: &str, user: &str) -> Result<[u8; 32], String> {
        let name = secret_name(kind, user);
        if let Some(raw) = self.keys.get(&name)? {
            return raw
                .try_into()
                .map_err(|_| format!("olm: {kind} key in secure storage is corrupted"));
        }
        let k: [u8; 32] = rand_bytes();
        self.keys.put(&name, &k)?;
        Ok(k)
    }

    fn load_session(
        &self,
        me: &str,
        peer: &str,
        peer_key: &str,
    ) -> Result<Option<SessionRecord>, String> {
        match self.blobs.get(&sess_key(me, peer, peer_key))? {
            None => Ok(None),
            Some(b) => serde_json::from_slice(&b)
                .map(Some)
                .map_err(|e| format!("olm session record parse: {e}")),
        }
    }

    fn save_session(
        &self,
        me: &str,
        peer: &str,
        peer_key: &str,
        session: &OlmSession,
        pickle_key: &[u8; 32],
        peer_identity_key: &str,
    ) -> Result<(), String> {
        let rec = SessionRecord {
            pickle: session.pickle(pickle_key),
            peer_identity_key: peer_identity_key.to_string(),
        };
        let b = serde_json::to_vec(&rec).map_err(|e| format!("olm session encode: {e}"))?;
        self.blobs.put(&sess_key(me, peer, peer_key), &b)
    }

    fn fresh_otks(acc: &mut OlmAccount) -> Vec<String> {
        acc.publish_bundle(OTK_BATCH)
            .one_time_keys
            .iter()
            .map(|k| b64e(k))
            .collect()
    }

    fn create_account(&self, user: &str) -> Result<DeviceInfo, String> {
        let pickle_name = secret_name("pickle", user);
        let history_name = secret_name("history", user);
        if self.keys.get(&pickle_name)?.is_some() || self.keys.get(&history_name)?.is_some() {
            return Err("olm: device record is missing while secure secrets remain; refusing to create a replacement identity".into());
        }
        let pickle_key = rand_bytes::<32>();
        let history_key = rand_bytes::<32>();
        self.keys.put(&pickle_name, &pickle_key)?;
        self.keys.put(&history_name, &history_key)?;
        let mut acc = OlmAccount::new();
        let pending = Self::fresh_otks(&mut acc);
        let rec = DeviceRecord {
            key_id: format!("olm-{}", hex(&rand_bytes::<12>())),
            identity_key: b64e(&acc.identity_key()),
            pending,
            available: 0,
            account_pickle: acc.pickle(&pickle_key),
        };
        self.save_record(user, &rec)?;
        Ok(rec.info())
    }

    /// Создаёт аккаунт устройства при первом вызове. server_available — свежий
    /// остаток с сервера (GET /api/keys/olm/:keyId/otk-count): учитывается,
    /// когда нет неотправленных ключей; ниже порога генерируется новая пачка.
    pub fn ensure_account(
        &self,
        user_id: &str,
        server_available: Option<u32>,
    ) -> Result<DeviceInfo, String> {
        if user_id.is_empty() {
            return Err("olm: userId is required".into());
        }
        let Some(mut rec) = self.load_record(user_id)? else {
            return self.create_account(user_id);
        };
        let mut changed = false;
        if rec.pending.is_empty() {
            if let Some(n) = server_available {
                if rec.available != n {
                    rec.available = n;
                    changed = true;
                }
            }
            if rec.available < OTK_LOW_WATERMARK {
                let pk = self.secret("pickle", user_id)?;
                let mut acc = OlmAccount::from_pickle(&rec.account_pickle, &pk)?;
                // pending сохраняется до отправки: после сбоя сети ключи не теряются
                rec.pending = Self::fresh_otks(&mut acc);
                rec.account_pickle = acc.pickle(&pk);
                changed = true;
            }
        }
        if changed {
            self.save_record(user_id, &rec)?;
        }
        Ok(rec.info())
    }

    /// Сервер принял pending-ключи: сбросить их. available — число из ответа
    /// сервера, иначе локальная оценка (старый остаток + отправленные).
    pub fn publish_ack(&self, user_id: &str, available: Option<u32>) -> Result<DeviceInfo, String> {
        let mut rec = self
            .load_record(user_id)?
            .ok_or_else(|| "olm: account is missing, call olm_ensure_account".to_string())?;
        rec.available = available.unwrap_or(rec.available + rec.pending.len() as u32);
        rec.pending.clear();
        self.save_record(user_id, &rec)?;
        Ok(rec.info())
    }

    /// Шаг 1 отправки: каким участникам нужен olm-claim (нет сессии).
    pub fn prepare_seal(
        &self,
        user_id: &str,
        participants: &[Participant],
    ) -> Result<Vec<ClaimRequest>, String> {
        if self.load_record(user_id)?.is_none() {
            return Err("olm: account is missing, call olm_ensure_account".into());
        }
        let mut need = Vec::new();
        for (uid, p) in normalize_peers(user_id, participants)? {
            match self.load_session(user_id, &uid, &p.key_id)? {
                Some(s) if s.peer_identity_key != p.identity_key => {
                    return Err(format!("olm: identity key of {uid}/{} changed", p.key_id));
                }
                Some(_) => {}
                None => need.push(ClaimRequest {
                    user_id: uid,
                    key_id: p.key_id.clone(),
                }),
            }
        }
        Ok(need)
    }

    /// Шаг 2 отправки: собрать конверт. claims — результаты olm-claim для
    /// участников из prepare_seal. Состояние сессий сохраняется только после
    /// того, как зашифровано для ВСЕХ получателей.
    pub fn seal(
        &self,
        user_id: &str,
        plaintext: &str,
        participants: &[Participant],
        claims: &[Claim],
    ) -> Result<Envelope, String> {
        if plaintext.is_empty() {
            return Err("olm: empty plaintext".into());
        }
        let rec = self
            .load_record(user_id)?
            .ok_or_else(|| "olm: account is missing, call olm_ensure_account".to_string())?;
        let pk = self.secret("pickle", user_id)?;
        let history = self.secret("history", user_id)?;
        let peers = normalize_peers(user_id, participants)?;

        let mut boxes = BTreeMap::new();
        let mut types = BTreeMap::new();
        boxes.insert(
            user_id.to_string(),
            b64e(&secretbox_seal(&history, plaintext.as_bytes())?),
        );
        types.insert(user_id.to_string(), 1u64);

        let mut to_save: Vec<(String, OlmSession, String, String)> = Vec::new();
        for (uid, p) in &peers {
            let mut session = match self.load_session(user_id, uid, &p.key_id)? {
                Some(saved) => {
                    if saved.peer_identity_key != p.identity_key {
                        return Err(format!("olm: identity key of {uid}/{} changed", p.key_id));
                    }
                    OlmSession::from_pickle(&saved.pickle, &pk)?
                }
                None => {
                    let c = claims
                        .iter()
                        .find(|c| &c.user_id == uid)
                        .ok_or_else(|| format!("olm: claim for {uid} is missing"))?;
                    if !is_valid_claim_id(&c.claim_id) {
                        return Err(format!("olm: invalid claimId for {uid}"));
                    }
                    if c.identity_key != p.identity_key {
                        return Err(format!(
                            "olm: claimed identity key of {uid} does not match the key list"
                        ));
                    }
                    let acc = OlmAccount::from_pickle(&rec.account_pickle, &pk)?;
                    acc.open_outbound(
                        b64_32(&c.identity_key, "identityKey")?,
                        b64_32(&c.one_time_key, "oneTimeKey")?,
                    )?
                }
            };
            let msg = session.encrypt(plaintext.as_bytes())?;
            boxes.insert(uid.clone(), b64e(&msg.bytes));
            types.insert(uid.clone(), msg.message_type as u64);
            to_save.push((uid.clone(), session, p.key_id.clone(), p.identity_key.clone()));
        }
        for (uid, session, key_id, identity) in &to_save {
            self.save_session(user_id, uid, key_id, session, &pk, identity)?;
        }
        Ok(Envelope {
            v: 1,
            alg: ALG.to_string(),
            from: rec.key_id,
            boxes,
            types,
        })
    }

    fn accept_prekey(
        rec: &DeviceRecord,
        pk: &[u8; 32],
        sender_identity_key: &str,
        enc: &Encrypted,
    ) -> Result<(OlmSession, Vec<u8>, String), String> {
        let ident = b64_32(sender_identity_key, "senderIdentityKey")?;
        let mut acc = OlmAccount::from_pickle(&rec.account_pickle, pk)?;
        let (session, plain) = acc.accept_inbound(ident, enc)?;
        Ok((session, plain, acc.pickle(pk)))
    }

    /// Открывает конверт. Ok(None) — не для нас / не olm / бокс другого
    /// устройства / нет сессии для обычного сообщения (как null в web).
    /// Для чужих сообщений с message_id открытый текст кешируется; flush
    /// вызывается ПОСЛЕ записи в кеш и ДО сохранения сессии (если запись кеша
    /// не удалась, состояние ratchet не двигается).
    pub fn open(
        &self,
        user_id: &str,
        envelope: &serde_json::Value,
        sender_user_id: &str,
        sender_identity_key: Option<&str>,
        message_id: Option<&str>,
        cache: &mut MessageCache,
        flush: &mut dyn FnMut(&MessageCache) -> Result<(), String>,
    ) -> Result<Option<String>, String> {
        if user_id.is_empty() || sender_user_id.is_empty() {
            return Err("olm: userId and senderUserId are required".into());
        }
        let env: Envelope = match serde_json::from_value(envelope.clone()) {
            Ok(e) => e,
            Err(_) => return Ok(None),
        };
        if env.v != 1 || env.alg != ALG {
            return Ok(None);
        }
        let Some(box_b64) = env.boxes.get(user_id) else {
            return Ok(None);
        };
        let Some(mut rec) = self.load_record(user_id)? else {
            return Ok(None);
        };
        let bytes = b64d(box_b64)?;
        let mine = sender_user_id == user_id;
        let message_id = message_id.filter(|s| !s.is_empty());

        let cache_key = match (mine, message_id) {
            (false, Some(_)) => Some(self.secret_or_create("cache", user_id)?),
            _ => None,
        };
        if let (Some(ck), Some(mid)) = (&cache_key, message_id) {
            // нечитаемая запись кеша (например, ключ пересоздан) — как промах
            if let Some(t) = cache.get(ck, mid).ok().flatten() {
                return Ok(Some(t));
            }
        }

        if mine {
            if env.from != rec.key_id {
                return Ok(None); // бокс другого устройства этого пользователя
            }
            let history = self.secret("history", user_id)?;
            let plain = secretbox_open(&history, &bytes)?;
            return String::from_utf8(plain)
                .map(Some)
                .map_err(|_| "olm: plaintext is not UTF-8".to_string());
        }

        let ty = match env.types.get(user_id) {
            Some(0) => 0usize,
            Some(1) => 1usize,
            _ => return Ok(None),
        };
        let pk = self.secret("pickle", user_id)?;
        let saved = self.load_session(user_id, sender_user_id, &env.from)?;
        if let (Some(s), Some(ik)) = (&saved, sender_identity_key) {
            if s.peer_identity_key != ik {
                return Err("olm: identity key of sender changed".into());
            }
        }
        if saved.is_none() && ty != 0 {
            return Ok(None); // нет сессии для обычного сообщения
        }
        let enc = Encrypted {
            message_type: ty,
            bytes,
        };

        let (plain, session, identity, new_account_pickle) = match saved {
            Some(s) => {
                let mut sess = OlmSession::from_pickle(&s.pickle, &pk)?;
                match sess.decrypt(&enc) {
                    Ok(plain) => {
                        let identity = sender_identity_key
                            .map(str::to_string)
                            .unwrap_or(s.peer_identity_key);
                        (plain, sess, identity, None)
                    }
                    Err(err) => {
                        // type 0 при существующей сессии: отправитель мог начать новую
                        let ik = match sender_identity_key {
                            Some(ik) if ty == 0 => ik,
                            _ => return Err(err),
                        };
                        match Self::accept_prekey(&rec, &pk, ik, &enc) {
                            Ok((session, plain, ap)) => (plain, session, ik.to_string(), Some(ap)),
                            Err(_) => return Err(err),
                        }
                    }
                }
            }
            None => {
                let ik = sender_identity_key.ok_or_else(|| {
                    "olm: senderIdentityKey is required to accept a pre-key message".to_string()
                })?;
                let (session, plain, ap) = Self::accept_prekey(&rec, &pk, ik, &enc)?;
                (plain, session, ik.to_string(), Some(ap))
            }
        };

        let text = String::from_utf8(plain).ok();
        if let (Some(ck), Some(mid), Some(t)) = (&cache_key, message_id, &text) {
            cache.put(ck, mid, t)?;
            flush(cache)?;
        }
        self.save_session(user_id, sender_user_id, &env.from, &session, &pk, &identity)?;
        if let Some(ap) = new_account_pickle {
            // аккаунт потерял использованный OTK: сохраняем до выдачи текста
            rec.account_pickle = ap;
            rec.available = rec.available.saturating_sub(1);
            self.save_record(user_id, &rec)?;
        }
        text.map(Some)
            .ok_or_else(|| "olm: plaintext is not UTF-8".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    /// Память с лимитом размера значения (имитация Windows Credential Manager).
    struct MemKv {
        map: RefCell<HashMap<String, Vec<u8>>>,
        max: usize,
    }

    impl MemKv {
        fn new() -> Self {
            Self::with_limit(usize::MAX)
        }
        fn with_limit(max: usize) -> Self {
            Self {
                map: RefCell::new(HashMap::new()),
                max,
            }
        }
        fn len(&self) -> usize {
            self.map.borrow().len()
        }
        fn contains_bytes(&self, needle: &[u8]) -> bool {
            self.map
                .borrow()
                .values()
                .any(|v| v.windows(needle.len()).any(|w| w == needle))
        }
    }

    impl RawKv for MemKv {
        fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
            Ok(self.map.borrow().get(key).cloned())
        }
        fn put(&self, key: &str, value: &[u8]) -> Result<(), String> {
            if value.len() > self.max {
                return Err(format!("too long: {}", value.len()));
            }
            self.map.borrow_mut().insert(key.into(), value.to_vec());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<(), String> {
            self.map.borrow_mut().remove(key);
            Ok(())
        }
    }

    /// Устройство пользователя: хранилище pickle'ов (с лимитом, как в Windows)
    /// и отдельное хранилище ключей.
    struct Dev {
        blobs: ChunkedKv<MemKv>,
        keys: MemKv,
    }

    impl Dev {
        fn new() -> Self {
            Self {
                blobs: ChunkedKv::new(MemKv::with_limit(2000), 1500),
                keys: MemKv::new(),
            }
        }
        fn olm(&self) -> Olm<'_, ChunkedKv<MemKv>, MemKv> {
            Olm::new(&self.blobs, &self.keys)
        }
    }

    fn noflush(_: &MessageCache) -> Result<(), String> {
        Ok(())
    }

    fn open(
        d: &Dev,
        me: &str,
        env: &Envelope,
        from: &str,
        ik: Option<&str>,
        mid: Option<&str>,
        cache: &mut MessageCache,
    ) -> Result<Option<String>, String> {
        let v = serde_json::to_value(env).unwrap();
        d.olm().open(me, &v, from, ik, mid, cache, &mut noflush)
    }

    fn part(user: &str, info: &DeviceInfo) -> Participant {
        Participant {
            user_id: user.into(),
            key_id: info.key_id.clone(),
            identity_key: info.identity_key.clone(),
        }
    }

    /// Alice и Bob с опубликованными ключами.
    fn pair() -> (Dev, Dev, DeviceInfo, DeviceInfo) {
        let (a, b) = (Dev::new(), Dev::new());
        let ai = a.olm().ensure_account("alice", None).unwrap();
        let bi = b.olm().ensure_account("bob", None).unwrap();
        (a, b, ai, bi)
    }

    fn claim_for(user: &str, info: &DeviceInfo, n: usize) -> Claim {
        Claim {
            user_id: user.into(),
            claim_id: format!("{:032x}", n + 1),
            identity_key: info.identity_key.clone(),
            one_time_key: info.pending_one_time_keys[n].clone(),
        }
    }

    #[test]
    fn secretbox_matches_tweetnacl_vector() {
        // сгенерировано tweetnacl: key = 1..=32, nonce = 100..=123
        let key: [u8; 32] = std::array::from_fn(|i| i as u8 + 1);
        let sealed = b64d("ZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXp7vPS4Moj5Cltz4Q5XS4tJzoTp5AQDe4y47j/zyVhLTcQ=")
            .unwrap();
        assert_eq!(secretbox_open(&key, &sealed).unwrap(), "привет olm".as_bytes());
        let again = secretbox_seal(&key, b"x").unwrap();
        assert_eq!(secretbox_open(&key, &again).unwrap(), b"x");
        let mut bad = sealed.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(secretbox_open(&key, &bad).is_err());
        assert!(secretbox_open(&key, &sealed[..30]).is_err());
        assert!(secretbox_open(&[9u8; 32], &sealed).is_err());
    }

    #[test]
    fn chunked_roundtrip_overwrite_delete() {
        let kv = ChunkedKv::new(MemKv::with_limit(100), 100);
        let big: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
        kv.put("k", &big).unwrap();
        assert_eq!(kv.get("k").unwrap().unwrap(), big);
        kv.put("k", b"short").unwrap();
        assert_eq!(kv.get("k").unwrap().unwrap(), b"short");
        // старое поколение частей удалено: заголовок + одна часть
        assert_eq!(kv.inner.len(), 2);
        kv.put("empty", b"").unwrap();
        assert_eq!(kv.get("empty").unwrap().unwrap(), b"");
        kv.delete("k").unwrap();
        kv.delete("empty").unwrap();
        assert_eq!(kv.get("k").unwrap(), None);
        assert_eq!(kv.inner.len(), 0);
        kv.delete("missing").unwrap();
    }

    #[test]
    fn chunked_detects_missing_chunk() {
        let kv = ChunkedKv::new(MemKv::new(), 4);
        kv.put("k", b"0123456789").unwrap();
        let victim = kv
            .inner
            .map
            .borrow()
            .keys()
            .find(|k| k.ends_with("#1"))
            .cloned()
            .unwrap();
        kv.inner.delete(&victim).unwrap();
        assert!(kv.get("k").is_err());
    }

    #[test]
    fn ensure_account_publish_and_watermark() {
        let d = Dev::new();
        let i1 = d.olm().ensure_account("u1", None).unwrap();
        assert!(i1.key_id.starts_with("olm-") && i1.key_id.len() == 4 + 24);
        assert_eq!(i1.pending_one_time_keys.len(), OTK_BATCH);
        assert_eq!(i1.available_one_time_keys, 0);
        assert_eq!(b64d(&i1.identity_key).unwrap().len(), 32);
        for k in &i1.pending_one_time_keys {
            assert_eq!(b64d(k).unwrap().len(), 32);
        }
        // повторный вызов до ack: тот же аккаунт и те же неотправленные ключи
        let i2 = d.olm().ensure_account("u1", None).unwrap();
        assert_eq!(i1, i2);
        let acked = d.olm().publish_ack("u1", Some(50)).unwrap();
        assert!(acked.pending_one_time_keys.is_empty());
        assert_eq!(acked.available_one_time_keys, 50);
        let i3 = d.olm().ensure_account("u1", Some(50)).unwrap();
        assert!(i3.pending_one_time_keys.is_empty());
        // остаток на сервере упал ниже порога: новая пачка
        let i4 = d.olm().ensure_account("u1", Some(5)).unwrap();
        assert_eq!(i4.key_id, i1.key_id);
        assert_eq!(i4.pending_one_time_keys.len(), OTK_BATCH);
        assert!(i4
            .pending_one_time_keys
            .iter()
            .all(|k| !i1.pending_one_time_keys.contains(k)));
        // без ответа сервера оценка = старый остаток + отправленные
        let a = d.olm().publish_ack("u1", None).unwrap();
        assert_eq!(a.available_one_time_keys, 5 + OTK_BATCH as u32);
        assert!(d.olm().publish_ack("nobody", None).is_err());
        assert!(d.olm().ensure_account("", None).is_err());
    }

    #[test]
    fn secrets_are_stored_apart_from_pickles() {
        let d = Dev::new();
        d.olm().ensure_account("u1", None).unwrap();
        let pk = d.keys.get("pickle.u1").unwrap().unwrap();
        let hist = d.keys.get("history.u1").unwrap().unwrap();
        assert_eq!(pk.len(), 32);
        assert_eq!(hist.len(), 32);
        assert_ne!(pk, hist);
        // ни в записях pickle'ов, ни в их частях нет ни сырых ключей, ни base64
        for k in [&pk, &hist] {
            assert!(!d.blobs.inner.contains_bytes(k));
            assert!(!d.blobs.inner.contains_bytes(b64e(k).as_bytes()));
        }
        // в хранилище ключей нет pickle'ов
        assert_eq!(d.keys.len(), 2);
        // два аккаунта получают разные ключи
        let d2 = Dev::new();
        d2.olm().ensure_account("u1", None).unwrap();
        assert_ne!(d2.keys.get("pickle.u1").unwrap().unwrap(), pk);
    }

    #[test]
    fn missing_pickle_key_is_an_error_not_a_reset() {
        let d = Dev::new();
        let i = d.olm().ensure_account("u1", None).unwrap();
        d.olm().publish_ack("u1", Some(10)).unwrap();
        d.keys.delete("pickle.u1").unwrap();
        assert!(d.olm().ensure_account("u1", Some(10)).is_err());
        assert!(d.keys.get("pickle.u1").unwrap().is_none());
        assert_eq!(d.olm().load_record("u1").unwrap().unwrap().key_id, i.key_id);
    }

    #[test]
    fn missing_device_record_with_orphaned_secret_fails_closed() {
        let d = Dev::new();
        d.keys.put("pickle.alice", &[7u8; 32]).unwrap();
        assert!(d.olm().ensure_account("alice", None).is_err());
        assert!(d.blobs.get("device.alice").unwrap().is_none());
    }

    #[test]
    fn full_conversation_alice_bob() {
        let (a, b, ai, bi) = pair();
        let parts = vec![part("alice", &ai), part("bob", &bi)];
        let mut ac = MessageCache::default();
        let mut bc = MessageCache::default();

        // первое сообщение: нужен claim, bob получает pre-key (0)
        let need = a.olm().prepare_seal("alice", &parts).unwrap();
        assert_eq!(
            need,
            vec![ClaimRequest { user_id: "bob".into(), key_id: bi.key_id.clone() }]
        );
        assert!(a.olm().seal("alice", "hello", &parts, &[]).is_err()); // нет claim
        let e1 = a
            .olm()
            .seal("alice", "привет, bob", &parts, &[claim_for("bob", &bi, 0)])
            .unwrap();
        assert_eq!((e1.v, e1.alg.as_str(), e1.from.as_str()), (1, "olm-v1", ai.key_id.as_str()));
        assert_eq!(e1.types["alice"], 1);
        assert_eq!(e1.types["bob"], 0);
        assert_eq!(e1.boxes.len(), 2);
        // конверт — ровно то, что ждёт сервер
        let json = serde_json::to_value(&e1).unwrap();
        assert_eq!(json["boxes"].as_object().unwrap().len(), 2);
        assert_eq!(json["types"]["bob"], 0);

        // alice читает свой бокс, bob — свой
        let own = open(&a, "alice", &e1, "alice", None, Some("m1"), &mut ac).unwrap();
        assert_eq!(own.as_deref(), Some("привет, bob"));
        let got = open(&b, "bob", &e1, "alice", Some(&ai.identity_key), Some("m1"), &mut bc).unwrap();
        assert_eq!(got.as_deref(), Some("привет, bob"));
        // повтор того же сообщения — из кеша, а не второй расшифровкой
        let again = open(&b, "bob", &e1, "alice", Some(&ai.identity_key), Some("m1"), &mut bc).unwrap();
        assert_eq!(again.as_deref(), Some("привет, bob"));
        assert_eq!(bc.len(), 1);
        // второе сообщение alice: сессия есть, claim не нужен; пока alice не
        // получила ответ, Olm продолжает слать pre-key (type 0), как и web
        assert!(a.olm().prepare_seal("alice", &parts).unwrap().is_empty());
        let e2 = a.olm().seal("alice", "второе", &parts, &[]).unwrap();
        assert_eq!(e2.types["bob"], 0);
        let got2 = open(&b, "bob", &e2, "alice", Some(&ai.identity_key), Some("m2"), &mut bc).unwrap();
        assert_eq!(got2.as_deref(), Some("второе"));
        // без message_id и без кеша второй раз открыть нельзя
        assert!(open(&b, "bob", &e2, "alice", Some(&ai.identity_key), None, &mut bc).is_err());

        // ответ bob -> alice: у bob уже есть сессия (принята как inbound)
        let bparts = vec![part("alice", &ai), part("bob", &bi)];
        assert!(b.olm().prepare_seal("bob", &bparts).unwrap().is_empty());
        let r = b.olm().seal("bob", "ответ", &bparts, &[]).unwrap();
        assert_eq!(r.types["alice"], 1);
        let back = open(&a, "alice", &r, "bob", Some(&bi.identity_key), Some("m3"), &mut ac).unwrap();
        assert_eq!(back.as_deref(), Some("ответ"));
        // bob читает свой бокс
        let own_b = open(&b, "bob", &r, "bob", None, None, &mut bc).unwrap();
        assert_eq!(own_b.as_deref(), Some("ответ"));

        // после ответа bob сообщения alice идут обычным типом 1
        let e3 = a.olm().seal("alice", "третье", &parts, &[]).unwrap();
        assert_eq!(e3.types["bob"], 1);
        let got3 = open(&b, "bob", &e3, "alice", Some(&ai.identity_key), Some("m4"), &mut bc).unwrap();
        assert_eq!(got3.as_deref(), Some("третье"));

        // OTK bob потрачен: остаток уменьшился
        assert_eq!(b.olm().load_record("bob").unwrap().unwrap().available, 0);
    }

    #[test]
    fn state_survives_restart_via_stores_only() {
        // Olm не держит состояния между вызовами: «перезапуск» = новый Olm над теми же хранилищами
        let (a, b, ai, bi) = pair();
        let parts = vec![part("alice", &ai), part("bob", &bi)];
        let e1 = a
            .olm()
            .seal("alice", "one", &parts, &[claim_for("bob", &bi, 3)])
            .unwrap();
        let mut c = MessageCache::default();
        assert_eq!(
            open(&b, "bob", &e1, "alice", Some(&ai.identity_key), Some("a"), &mut c).unwrap().as_deref(),
            Some("one")
        );
        let e2 = a.olm().seal("alice", "two", &parts, &[]).unwrap();
        let mut c2 = MessageCache::default(); // кеш в памяти «перезапущен» пустым
        assert_eq!(
            open(&b, "bob", &e2, "alice", Some(&ai.identity_key), Some("b"), &mut c2).unwrap().as_deref(),
            Some("two")
        );
    }

    #[test]
    fn open_returns_none_when_not_for_us() {
        let (a, b, ai, bi) = pair();
        let parts = vec![part("alice", &ai), part("bob", &bi)];
        let e = a
            .olm()
            .seal("alice", "x", &parts, &[claim_for("bob", &bi, 0)])
            .unwrap();
        let mut c = MessageCache::default();
        // нет бокса для этого пользователя
        assert_eq!(open(&b, "carol", &e, "alice", Some(&ai.identity_key), None, &mut c).unwrap(), None);
        // не olm-конверт и мусор
        let x = serde_json::json!({"v":1,"alg":"x25519-box","epk":"","nonce":"","boxes":{}});
        assert_eq!(b.olm().open("bob", &x, "alice", None, None, &mut c, &mut noflush).unwrap(), None);
        let junk = serde_json::json!({"hello": 1});
        assert_eq!(b.olm().open("bob", &junk, "alice", None, None, &mut c, &mut noflush).unwrap(), None);
        // свой бокс от другого устройства (from != keyId этого устройства)
        let mut foreign = Envelope { v: 1, alg: ALG.into(), from: "olm-other".into(), boxes: e.boxes.clone(), types: e.types.clone() };
        assert_eq!(open(&a, "alice", &foreign, "alice", None, None, &mut c).unwrap(), None);
        foreign.from = ai.key_id.clone();
        assert_eq!(open(&a, "alice", &foreign, "alice", None, None, &mut c).unwrap().as_deref(), Some("x"));
        // обычное (type 1) сообщение без сессии
        let mut t1 = Envelope { v: 1, alg: ALG.into(), from: ai.key_id.clone(), boxes: e.boxes.clone(), types: e.types.clone() };
        t1.types.insert("bob".into(), 1);
        assert_eq!(open(&b, "bob", &t1, "alice", Some(&ai.identity_key), None, &mut c).unwrap(), None);
        // неизвестный тип
        t1.types.insert("bob".into(), 7);
        assert_eq!(open(&b, "bob", &t1, "alice", Some(&ai.identity_key), None, &mut c).unwrap(), None);
    }

    #[test]
    fn open_rejects_bad_input() {
        let (a, b, ai, bi) = pair();
        let parts = vec![part("alice", &ai), part("bob", &bi)];
        let e = a
            .olm()
            .seal("alice", "secret", &parts, &[claim_for("bob", &bi, 0)])
            .unwrap();
        let mut c = MessageCache::default();
        // pre-key без identity ключа отправителя
        assert!(open(&b, "bob", &e, "alice", None, None, &mut c).is_err());
        // identity ключ отправителя другой
        let other = Dev::new().olm().ensure_account("x", None).unwrap();
        assert!(open(&b, "bob", &e, "alice", Some(&other.identity_key), None, &mut c).is_err());
        // повреждённый бокс
        let mut bad = Envelope { v: 1, alg: ALG.into(), from: e.from.clone(), boxes: e.boxes.clone(), types: e.types.clone() };
        let mut raw = b64d(&bad.boxes["bob"]).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 1;
        bad.boxes.insert("bob".into(), b64e(&raw));
        assert!(open(&b, "bob", &bad, "alice", Some(&ai.identity_key), None, &mut c).is_err());
        // повреждённый бокс-себе
        let mut bad_self = Envelope { v: 1, alg: ALG.into(), from: e.from.clone(), boxes: e.boxes.clone(), types: e.types.clone() };
        let mut raw = b64d(&bad_self.boxes["alice"]).unwrap();
        raw[30] ^= 1;
        bad_self.boxes.insert("alice".into(), b64e(&raw));
        assert!(open(&a, "alice", &bad_self, "alice", None, None, &mut c).is_err());
        // невалидный base64
        bad.boxes.insert("bob".into(), "***".into());
        assert!(open(&b, "bob", &bad, "alice", Some(&ai.identity_key), None, &mut c).is_err());
        // после всех неудач настоящее сообщение всё ещё открывается
        assert_eq!(
            open(&b, "bob", &e, "alice", Some(&ai.identity_key), None, &mut c).unwrap().as_deref(),
            Some("secret")
        );
    }

    #[test]
    fn seal_validates_participants_and_claims() {
        let (a, _b, ai, bi) = pair();
        let parts = vec![part("alice", &ai), part("bob", &bi)];
        assert!(a.olm().seal("alice", "", &parts, &[]).is_err());
        // несколько устройств одного пользователя не поддерживаются
        let mut two = parts.clone();
        two.push(Participant { user_id: "bob".into(), key_id: "olm-zzz".into(), identity_key: bi.identity_key.clone() });
        assert!(a.olm().prepare_seal("alice", &two).is_err());
        assert!(a.olm().seal("alice", "x", &two, &[claim_for("bob", &bi, 0)]).is_err());
        // участник без keyId/identityKey
        let mut empty = parts.clone();
        empty[1].identity_key.clear();
        assert!(a.olm().prepare_seal("alice", &empty).is_err());
        // claim с чужим identity ключом
        let other = Dev::new().olm().ensure_account("x", None).unwrap();
        let bad = Claim { user_id: "bob".into(), claim_id: "00000000000000000000000000000001".into(), identity_key: other.identity_key.clone(), one_time_key: other.pending_one_time_keys[0].clone() };
        assert!(a.olm().seal("alice", "x", &parts, &[bad]).is_err());
        // claim с кривым one-time ключом
        let broken = Claim { user_id: "bob".into(), claim_id: "00000000000000000000000000000002".into(), identity_key: bi.identity_key.clone(), one_time_key: "AAAA".into() };
        assert!(a.olm().seal("alice", "x", &parts, &[broken]).is_err());
        // без аккаунта
        assert!(Dev::new().olm().seal("alice", "x", &parts, &[]).is_err());
        // неудачный seal не оставил сессий
        assert_eq!(a.olm().prepare_seal("alice", &parts).unwrap().len(), 1);
        // чат только из себя: есть бокс себе, claim не нужен
        let solo = a.olm().seal("alice", "note", &[part("alice", &ai)], &[]).unwrap();
        assert_eq!(solo.boxes.len(), 1);
    }

    #[test]
    fn changed_identity_key_of_known_peer_is_rejected() {
        let (a, _b, ai, bi) = pair();
        let parts = vec![part("alice", &ai), part("bob", &bi)];
        a.olm().seal("alice", "one", &parts, &[claim_for("bob", &bi, 0)]).unwrap();
        let other = Dev::new().olm().ensure_account("x", None).unwrap();
        let mut swapped = parts.clone();
        swapped[1].identity_key = other.identity_key.clone();
        assert!(a.olm().prepare_seal("alice", &swapped).is_err());
        assert!(a.olm().seal("alice", "two", &swapped, &[]).is_err());
    }

    #[test]
    fn pickle_fits_windows_limit_only_when_chunked() {
        let d = Dev::new();
        d.olm().ensure_account("u1", None).unwrap();
        let rec = d.olm().load_record("u1").unwrap().unwrap();
        let raw = serde_json::to_vec(&rec).unwrap();
        // запись устройства с 50 OTK не помещается в одну запись лимита 2000
        assert!(raw.len() > 2000, "record is {} bytes", raw.len());
        assert!(MemKv::with_limit(2000).put("x", &raw).is_err());
        assert_eq!(d.blobs.get("device.u1").unwrap().unwrap(), raw);
    }

    #[test]
    fn message_cache_file_roundtrip_and_wrong_key() {
        let key = [5u8; 32];
        let mut c = MessageCache::default();
        c.put(&key, "m1", "текст").unwrap();
        let dir = std::env::temp_dir().join(format!("medchat-olm-test-{}", hex(&rand_bytes::<6>())));
        let path = dir.join("sub").join("cache.json");
        c.save_file(&path).unwrap();
        let loaded = MessageCache::load_file(&path).unwrap();
        assert_eq!(loaded.get(&key, "m1").unwrap().as_deref(), Some("текст"));
        assert!(loaded.get(&[6u8; 32], "m1").is_err());
        assert_eq!(loaded.get(&key, "nope").unwrap(), None);
        // в файле нет открытого текста
        let on_disk = std::fs::read(&path).unwrap();
        assert!(!on_disk.windows("текст".len()).any(|w| w == "текст".as_bytes()));
        // нет файла — пусто; битый файл — ошибка
        assert_eq!(MessageCache::load_file(&dir.join("none.json")).unwrap().len(), 0);
        std::fs::write(&path, b"{not json").unwrap();
        assert!(MessageCache::load_file(&path).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flush_failure_keeps_ratchet_state() {
        let (a, b, ai, bi) = pair();
        let parts = vec![part("alice", &ai), part("bob", &bi)];
        let e = a.olm().seal("alice", "x", &parts, &[claim_for("bob", &bi, 0)]).unwrap();
        let v = serde_json::to_value(&e).unwrap();
        let mut c = MessageCache::default();
        let r = b.olm().open("bob", &v, "alice", Some(&ai.identity_key), Some("m"), &mut c, &mut |_| Err("disk full".into()));
        assert!(r.is_err());
        // состояние не сдвинулось: повтор с рабочим flush успешен
        let ok = b.olm().open("bob", &v, "alice", Some(&ai.identity_key), Some("m"), &mut MessageCache::default(), &mut noflush).unwrap();
        assert_eq!(ok.as_deref(), Some("x"));
    }

    fn key(user: &str, alg: Option<&str>, active: Option<bool>) -> ChatKey {
        ChatKey { user_id: user.into(), algorithm: alg.map(String::from), is_active: active }
    }

    #[test]
    fn choose_alg_matches_web() {
        let p = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let olm = Some("olm-v1");
        assert_eq!(choose_alg(&[], &p(&["a"])), "x25519-box");
        assert_eq!(choose_alg(&[key("a", olm, None), key("b", olm, None)], &p(&["a", "b"])), "olm-v1");
        // у одного участника только x25519-box
        assert_eq!(choose_alg(&[key("a", olm, None), key("b", Some("x25519-box"), None)], &p(&["a", "b"])), "x25519-box");
        assert_eq!(choose_alg(&[key("a", olm, None), key("b", None, None)], &p(&["a", "b"])), "x25519-box");
        // у участника есть и olm, и x25519: olm достаточно
        assert_eq!(choose_alg(&[key("a", olm, None), key("b", Some("x25519-box"), None), key("b", olm, None)], &p(&["a", "b"])), "olm-v1");
        // неактивный ключ не считается
        assert_eq!(choose_alg(&[key("a", olm, None), key("b", olm, Some(false))], &p(&["a", "b"])), "x25519-box");
        // участник вообще без ключей
        assert_eq!(choose_alg(&[key("a", olm, None)], &p(&["a", "b"])), "x25519-box");
        assert_eq!(choose_alg(&[key("a", olm, None)], &p(&["a"])), "olm-v1");
    }
}
