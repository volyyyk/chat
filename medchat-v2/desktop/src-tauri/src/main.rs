// MedChat Desktop — каркас этапа 5 ROADMAP_NATIVE.md (Tauri 2).
//
// UI — системный webview (wry) поверх статической обвязки ../ui
// (app.withGlobalTauri — window.__TAURI__ без npm-сборки фронтенда).
// Крипто-ядро medchat-core подключено напрямую path-депом (Rust -> Rust):
// desktop — единственный клиент MedChat без биндингов (napi — Node,
// UniFFI — Swift/Kotlin).
//
// Команды-пробы гейтят крипто-путь в контексте приложения: core_probe —
// roundtrip конверта x25519-box; ratchet_probe — Double Ratchet с
// wire-циклом; ratchet_storage_probe — полный цикл персистентности
// сессии: encrypt -> save (secure storage) -> restore -> продолжение
// диалога. Secure storage (этап 5): секреты Double Ratchet — ТОЛЬКО
// системные хранилища (Windows Credential Manager / libsecret = GNOME
// Keyring) через keyring-core и выбранные платформенные store crates (см. Cargo.toml). UI — рабочий клиент (ui/index.html): подключение к серверу
// (адрес + GET /health), логин, чаты, чтение и отправка сообщений — REST;
// пробы ядра — панель «Ядро» в сайдбаре. E2E-конверты (этап 7) — полный
// клиентский путь: пара X25519 устройства в secure storage (сервис
// medchat.e2e), публичный ключ регистрируется на сервере (POST /api/keys),
// шифрование/расшифровка конвертов x25519-box (e2e_seal/e2e_open) —
// байт-в-байт совместимы с мобильным клиентом (tweetnacl).
// Double Ratchet поверх конверта (этап 7, склейка с UI): ratchet_encrypt/
// ratchet_decrypt — ленивая сессия с устройством собеседника (ss из
// identity-ключей реестра UserKey, роль детерминирована сравнением keyId),
// wire едет внутри plaintext конверта как {"t":"r1","k":keyId,"w":wire},
// состояние сессии — postcard в secure storage (medchat.ratchet); старые bincode-сессии читаются для миграции.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use medchat_core::{generate_keypair, open_sealed, seal_for_recipients, SealedMessage};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

// olm-v1: логика без tauri/keyring (и её юнит-тесты) — в olm_proto.rs.
mod olm_proto;

/// Smoke-команда: roundtrip конверта x25519-box через ядро
/// (та же схема, что в юнит-тестах lib.rs).
#[tauri::command]
fn core_probe() -> Result<String, String> {
    let kp = generate_keypair();
    let sealed = seal_for_recipients(b"desktop-probe", &[kp.public_key])
        .map_err(|e| format!("seal: {e}"))?;
    let opened = open_sealed(&sealed, &kp.public_key, &kp.secret_key)
        .map_err(|e| format!("open: {e}"))?;
    if opened == b"desktop-probe".to_vec() {
        Ok(format!("ok: envelope roundtrip, {} box(es)", sealed.boxes.len()))
    } else {
        Err("roundtrip mismatch".into())
    }
}

/// Smoke-команда: Double Ratchet (ядро этапа 7) — encrypt -> to_wire ->
/// from_wire -> decrypt. Пара Боба согласована по построению
/// (generate_keypair): фиктивные константы — баг #104/#105/#111-класса.
#[tauri::command]
fn ratchet_probe() -> Result<String, String> {
    use medchat_core::{RatchetMessage, RatchetState};

    let bob_kp = generate_keypair();
    let mut alice = RatchetState::init_initiator(&[7u8; 32], &bob_kp.public_key);
    let mut bob = RatchetState::init_responder(&[7u8; 32], bob_kp);

    let msg = alice
        .encrypt(b"desktop-ratchet")
        .map_err(|e| format!("encrypt: {e}"))?;
    let wire = msg.to_wire();
    let parsed = RatchetMessage::from_wire(&wire)
        .map_err(|e| format!("from_wire: {e}"))?;
    let plaintext = bob
        .decrypt(&parsed)
        .map_err(|e| format!("decrypt: {e}"))?;
    if plaintext == b"desktop-ratchet".to_vec() {
        Ok(format!("ok: ratchet wire roundtrip, {} bytes", wire.len()))
    } else {
        Err("ratchet roundtrip mismatch".into())
    }
}

// Initialize the platform credential store lazily. The Linux Secret Service
// may be unavailable while the desktop UI starts (for example, before a
// keyring daemon is unlocked); that must not prevent the app from opening.
// Failed initialization is not cached, so a later secret operation can retry.
#[cfg(any(target_os = "linux", target_os = "windows"))]
fn ensure_secure_store() -> Result<(), String> {
    static READY: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    static INIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    if READY.get().is_some() {
        return Ok(());
    }

    let _guard = INIT_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if READY.get().is_some() {
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        let store = zbus_secret_service_keyring_store::Store::new()
            .map_err(|error| format!("initialize Linux Secret Service store: {error}"))?;
        keyring_core::set_default_store(store);
    }

    #[cfg(target_os = "windows")]
    {
        let store = windows_native_keyring_store::Store::new()
            .map_err(|error| format!("initialize Windows Credential Manager: {error}"))?;
        keyring_core::set_default_store(store);
    }

    let _ = READY.set(());
    Ok(())
}

// ----- Secure storage (этап 5): Credential Manager / libsecret -----

/// Обёртка над системным secure storage (keyring-core). Сервис фиксированный,
/// аккаунт — идентификатор сессии/собеседника. Blob состояния Double
/// Ratchet содержит СЕКРЕТЫ — хранить можно ТОЛЬКО здесь, никогда
/// в файлах, логах или на сервере. На платформах вне windows/linux
/// (целевые ОС desktop — их две) команды возвращают явную ошибку.
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod secure_store {
    use keyring_core::Entry;

    const SERVICE: &str = "medchat.ratchet";

    pub fn save(account: &str, blob: &[u8]) -> Result<(), String> {
        crate::ensure_secure_store()?;
        let entry = Entry::new(SERVICE, account).map_err(|e| format!("keyring entry: {e}"))?;
        entry.set_secret(blob).map_err(|e| format!("keyring set: {e}"))
    }

    pub fn load(account: &str) -> Result<Vec<u8>, String> {
        crate::ensure_secure_store()?;
        let entry = Entry::new(SERVICE, account).map_err(|e| format!("keyring entry: {e}"))?;
        entry.get_secret().map_err(|e| format!("keyring get: {e}"))
    }

    pub fn load_optional(account: &str) -> Result<Option<Vec<u8>>, String> {
        crate::ensure_secure_store()?;
        let entry = Entry::new(SERVICE, account).map_err(|e| format!("keyring entry: {e}"))?;
        match entry.get_secret() {
            Ok(blob) => Ok(Some(blob)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!("keyring get: {error}")),
        }
    }

    pub fn delete(account: &str) -> Result<(), String> {
        crate::ensure_secure_store()?;
        let entry = Entry::new(SERVICE, account).map_err(|e| format!("keyring entry: {e}"))?;
        entry.delete_credential().map_err(|e| format!("keyring delete: {e}"))
    }
}

/// Сохранить blob состояния Double Ratchet (postcard, feature serde ядра)
/// в системное secure storage. Blob содержит секреты сессии.

/// Serialize new Double Ratchet state using the same postcard format as medchat-core.
fn encode_ratchet_state(state: &medchat_core::RatchetState) -> Result<Vec<u8>, String> {
    postcard::to_allocvec(state).map_err(|e| format!("serialize: {e}"))
}

/// Read postcard snapshots first; fall back to bincode 1 for existing desktop sessions.
fn decode_ratchet_state(blob: &[u8]) -> Result<medchat_core::RatchetState, String> {
    if let Ok(state) = postcard::from_bytes(blob) {
        return Ok(state);
    }
    bincode::deserialize(blob).map_err(|e| format!("session parse: {e}"))
}

#[tauri::command]
fn ratchet_save(account: String, blob: Vec<u8>) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        secure_store::save(&account, &blob)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (account, blob);
        Err("secure storage недоступен на этой платформе".into())
    }
}

/// Загрузить blob состояния Double Ratchet из secure storage.
#[tauri::command]
fn ratchet_load(account: String) -> Result<Vec<u8>, String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        secure_store::load(&account)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = account;
        Err("secure storage недоступен на этой платформе".into())
    }
}

/// Удалить сохранённое состояние сессии (выход, ротация устройства).
#[tauri::command]
fn ratchet_delete(account: String) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        secure_store::delete(&account)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = account;
        Err("secure storage недоступен на этой платформе".into())
    }
}

/// Smoke: полный цикл персистентности ratchet-сессии через системное
/// secure storage: init -> encrypt -> save -> drop -> load -> restore ->
/// продолжение диалога. Гейтит связку medchat-core(serde) + keyring
/// в контексте приложения (кнопка в ui/index.html).
#[tauri::command]
fn ratchet_storage_probe() -> Result<String, String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        use medchat_core::RatchetState;

        let bob_kp = generate_keypair();
        let mut alice = RatchetState::init_initiator(&[8u8; 32], &bob_kp.public_key);
        let mut bob = RatchetState::init_responder(&[8u8; 32], bob_kp);

        // сообщение до сохранения — состояние уже «живое»
        let m1 = alice
            .encrypt(b"before-save")
            .map_err(|e| format!("encrypt: {e}"))?;
        bob.decrypt(&m1).map_err(|e| format!("decrypt: {e}"))?;

        // «выключение приложения»: состояние -> postcard -> secure storage
        let blob = encode_ratchet_state(&alice)?;
        secure_store::save("probe", &blob)?;

        // «включение»: secure storage -> postcard -> состояние; ключ чистим
        let restored = secure_store::load("probe")?;
        secure_store::delete("probe")?;
        let mut alice2: RatchetState = decode_ratchet_state(&restored)?;

        // диалог продолжается с восстановленного состояния
        let m2 = alice2
            .encrypt(b"after-restore")
            .map_err(|e| format!("encrypt2: {e}"))?;
        let pt = bob.decrypt(&m2).map_err(|e| format!("decrypt2: {e}"))?;
        if pt == b"after-restore".to_vec() {
            Ok(format!("ok: ratchet-сессия пережила save->secure storage->restore ({} байт blob)", blob.len()))
        } else {
            Err("ratchet roundtrip after restore mismatch".into())
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Err("secure storage недоступен на этой платформе".into())
    }
}

// ----- E2E-конверты x25519-box (этап 7): полный клиентский путь -----

/// Публичный ключ устройства для реестра сервера (POST /api/keys):
/// наружу — только keyId и publicKey (base64), секрет не покидает secure storage.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct E2eKeyInfo {
    key_id: String,
    public_key: String,
}

/// Получатель конверта: userId + publicKey (base64) из реестра
/// GET /api/chats/:id/keys (JS передаёт camelCase-поля, tauri конвертирует).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eRecipient {
    user_id: String,
    public_key: String,
}

/// Компоненты конверта наружу UI: порядок boxes = порядок recipients —
/// JS собирает объект boxes: { [userId]: base64 } (wire-формат сервера
/// и мобильного клиента).
#[derive(serde::Serialize)]
struct E2eEnvelopeParts {
    epk: String,
    nonce: String,
    boxes: Vec<String>,
}

/// Запись пары ключей устройства в secure storage (JSON): keyId — стабильный
/// идентификатор логического устройства (desktop- + hex-отпечаток публичного
/// ключа: ротация пары меняет keyId, старый деактивируется на сервере);
/// secretKey покидает keyring только в память процесса при расшифровке.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eKeyRecord {
    key_id: String,
    public_key: String,
    secret_key: String,
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn decode_e2e_key_record(blob: &[u8]) -> Result<(E2eKeyRecord, medchat_core::KeyPair), String> {
    let record = serde_json::from_slice::<E2eKeyRecord>(blob)
        .map_err(|e| format!("key record parse: {e}"))?;
    let public: [u8; 32] = b64_decode(&record.public_key)?
        .try_into()
        .map_err(|_| "public key must be 32 bytes".to_string())?;
    let secret: [u8; 32] = b64_decode(&record.secret_key)?
        .try_into()
        .map_err(|_| "secret key must be 32 bytes".to_string())?;
    let expected_id = format!("desktop-{}", hex_prefix(&public, 8));
    if record.key_id != expected_id {
        return Err("device key id does not match its public key".into());
    }
    let mut basepoint = [0u8; 32];
    basepoint[0] = 9;
    if medchat_core::x25519_dh(&secret, &basepoint) != public {
        return Err("stored X25519 public/private keys do not match".into());
    }
    Ok((record, medchat_core::KeyPair { public_key: public, secret_key: secret }))
}

/// Secure storage E2E-ключей устройства: отдельный сервис medchat.e2e
/// (не пересекается с ratchet-сессиями medchat.ratchet), аккаунт — e2e.<userId>.
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod e2e_store {
    use keyring_core::Entry;

    const SERVICE: &str = "medchat.e2e";

    pub fn save(account: &str, blob: &[u8]) -> Result<(), String> {
        crate::ensure_secure_store()?;
        let entry = Entry::new(SERVICE, account).map_err(|e| format!("keyring entry: {e}"))?;
        entry.set_secret(blob).map_err(|e| format!("keyring set: {e}"))
    }

    pub fn load(account: &str) -> Result<Vec<u8>, String> {
        crate::ensure_secure_store()?;
        let entry = Entry::new(SERVICE, account).map_err(|e| format!("keyring entry: {e}"))?;
        entry.get_secret().map_err(|e| format!("keyring get: {e}"))
    }

    pub fn load_optional(account: &str) -> Result<Option<Vec<u8>>, String> {
        crate::ensure_secure_store()?;
        let entry = Entry::new(SERVICE, account).map_err(|e| format!("keyring entry: {e}"))?;
        match entry.get_secret() {
            Ok(blob) => Ok(Some(blob)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!("keyring get: {error}")),
        }
    }
}

fn b64_encode(bytes: &[u8]) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    STANDARD.encode(bytes)
}

/// Декодирует base64 и с паддингом, и без (мобильный клиент может слать
/// unpadded) — wire-совместимость важнее строгости одного варианта.
fn b64_decode(text: &str) -> Result<Vec<u8>, String> {
    use base64::{
        engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
        Engine as _,
    };
    STANDARD
        .decode(text)
        .or_else(|_| STANDARD_NO_PAD.decode(text))
        .map_err(|e| format!("base64: {e}"))
}

fn hex_prefix(bytes: &[u8], len: usize) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02x}"))
        .take(len)
        .collect()
}

/// Получить (или при первом запуске создать и сохранить в secure storage)
/// пару ключей устройства X25519. Приватный ключ никогда не покидает устройство.
#[tauri::command]
fn e2e_get_or_create_key(user_id: String) -> Result<E2eKeyInfo, String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        let account = format!("e2e.{user_id}");
        let record = match e2e_store::load_optional(&account)? {
            Some(blob) => decode_e2e_key_record(&blob)?.0,
            None => {
                let kp = generate_keypair();
                let record = E2eKeyRecord {
                    key_id: format!("desktop-{}", hex_prefix(&kp.public_key, 8)),
                    public_key: b64_encode(&kp.public_key),
                    secret_key: b64_encode(&kp.secret_key),
                };
                let blob = serde_json::to_vec(&record)
                    .map_err(|e| format!("key record encode: {e}"))?;
                e2e_store::save(&account, &blob)?;
                record
            }
        };
        Ok(E2eKeyInfo { key_id: record.key_id, public_key: record.public_key })
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = user_id;
        Err("secure storage недоступен на этой платформе".into())
    }
}

/// Зашифровать plaintext в конверт x25519-box для списка получателей
/// (публичные ключи base64 из реестра). Порядок boxes = порядок recipients.
#[tauri::command]
fn e2e_seal(plaintext: String, recipients: Vec<E2eRecipient>) -> Result<E2eEnvelopeParts, String> {
    let mut pks: Vec<[u8; 32]> = Vec::with_capacity(recipients.len());
    for r in &recipients {
        let raw = b64_decode(&r.public_key)?;
        let pk: [u8; 32] = raw
            .try_into()
            .map_err(|_| "publicKey must be a 32-byte X25519 key".to_string())?;
        pks.push(pk);
    }
    let sealed = seal_for_recipients(plaintext.as_bytes(), &pks)
        .map_err(|e| format!("seal: {e}"))?;
    Ok(E2eEnvelopeParts {
        epk: b64_encode(&sealed.epk),
        nonce: b64_encode(&sealed.nonce),
        boxes: sealed.boxes.iter().map(|b| b64_encode(b)).collect(),
    })
}

/// Расшифровать конверт приватным ключом устройства (из secure storage):
/// open_sealed честно перебирает боксы — берётся первый, который наш ключ
/// открывает. plaintext текстовых боксов обязан быть UTF-8 (клиентский
/// контракт); файловые конверты — честная ошибка, а не тихий мусор.
#[tauri::command]
fn e2e_open(
    user_id: String,
    epk: String,
    nonce: String,
    boxes: Vec<String>,
) -> Result<String, String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        let account = format!("e2e.{user_id}");
        let blob = e2e_store::load(&account)?;
        let record = serde_json::from_slice::<E2eKeyRecord>(&blob)
            .map_err(|e| format!("key record parse: {e}"))?;
        let secret_raw = b64_decode(&record.secret_key)?;
        let secret: [u8; 32] = secret_raw
            .try_into()
            .map_err(|_| "secret key must be 32 bytes".to_string())?;
        let epk_raw = b64_decode(&epk)?;
        let nonce_raw = b64_decode(&nonce)?;
        let sealed = SealedMessage {
            epk: epk_raw
                .try_into()
                .map_err(|_| "epk must be a 32-byte X25519 key".to_string())?,
            nonce: nonce_raw
                .try_into()
                .map_err(|_| "nonce must be 24 bytes".to_string())?,
            boxes: boxes
                .iter()
                .map(|b| b64_decode(b))
                .collect::<Result<Vec<_>, _>>()?,
        };
        let plain = open_sealed(&sealed, &[0u8; 32], &secret)
            .map_err(|e| format!("open: {e}"))?;
        String::from_utf8(plain).map_err(|_| "plaintext не является UTF-8".to_string())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (user_id, epk, nonce, boxes);
        Err("secure storage недоступен на этой платформе".into())
    }
}

/// Элемент батч-расшифровки окна истории (длинные чаты): e2e_open_batch
/// расшифровывает страницу конвертов одним IPC-вызовом — UI больше не
/// дёргает ядро на каждое сообщение. Чужой ключ/битый конверт — ok=false
/// и честная плашка в text; батч не падает целиком.
#[derive(serde::Deserialize)]
struct E2eOpenItem {
    epk: String,
    nonce: String,
    boxes: Vec<String>,
}

#[derive(serde::Serialize)]
struct E2eOpenResult {
    ok: bool,
    text: String,
}

#[tauri::command]
fn e2e_open_batch(user_id: String, envelopes: Vec<E2eOpenItem>) -> Vec<E2eOpenResult> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        // Ключ устройства грузится из secure storage один раз на страницу;
        // конверты расшифровываются ядром батчем (open_sealed_batch).
        let account = format!("e2e.{user_id}");
        let setup: Result<[u8; 32], String> = (|| {
            let blob = e2e_store::load(&account)?;
            let record = serde_json::from_slice::<E2eKeyRecord>(&blob)
                .map_err(|e| format!("key record parse: {e}"))?;
            let secret_raw = b64_decode(&record.secret_key)?;
            let secret: [u8; 32] = secret_raw
                .try_into()
                .map_err(|_| "secret key must be 32 bytes".to_string())?;
            Ok(secret)
        })();
        let secret = match setup {
            Ok(s) => s,
            Err(e) => {
                return envelopes
                    .iter()
                    .map(|_| E2eOpenResult {
                        ok: false,
                        text: format!("🔒 Не расшифровано: {e}"),
                    })
                    .collect();
            }
        };
        let sealeds: Result<Vec<SealedMessage>, String> = envelopes
            .iter()
            .map(|e| {
                Ok(SealedMessage {
                    epk: b64_decode(&e.epk)?
                        .try_into()
                        .map_err(|_| "epk must be a 32-byte X25519 key".to_string())?,
                    nonce: b64_decode(&e.nonce)?
                        .try_into()
                        .map_err(|_| "nonce must be 24 bytes".to_string())?,
                    boxes: e
                        .boxes
                        .iter()
                        .map(|b| b64_decode(b))
                        .collect::<Result<Vec<_>, _>>()?,
                })
            })
            .collect();
        match sealeds {
            Ok(list) => medchat_core::open_sealed_batch(&list, &[0u8; 32], &secret)
                .into_iter()
                .map(|r| match r {
                    Ok(pt) => match String::from_utf8(pt) {
                        Ok(text) => E2eOpenResult { ok: true, text },
                        Err(_) => E2eOpenResult {
                            ok: false,
                            text: "🔒 Plaintext не является UTF-8".to_string(),
                        },
                    },
                    Err(e) => E2eOpenResult {
                        ok: false,
                        text: format!("🔒 Не расшифровано: {e}"),
                    },
                })
                .collect(),
            Err(e) => envelopes
                .iter()
                .map(|_| E2eOpenResult {
                    ok: false,
                    text: format!("🔒 Не расшифровано: {e}"),
                })
                .collect(),
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (user_id, envelopes);
        Vec::new()
    }
}

// ----- Double Ratchet поверх конверта (этап 7, склейка с UI) -----

/// Пара identity-ключей устройства из secure storage (сервис medchat.e2e):
/// вход и для shared secret ratchet-сессии, и для начальной роли отвечающей
/// стороны (init_responder принимает пару целиком).
#[cfg(any(target_os = "linux", target_os = "windows"))]
fn e2e_keypair_of(user_id: &str) -> Result<medchat_core::KeyPair, String> {
    let account = format!("e2e.{user_id}");
    let blob = e2e_store::load(&account)?;
    let (_, pair) = decode_e2e_key_record(&blob)?;
    Ok(pair)
}

/// Сессия Double Ratchet с устройством собеседника. Shared secret —
/// X3DH-lite без prekeys: ss = x25519_dh(мой secret, их public) из
/// identity-ключей реестра UserKey (симметричен, обе стороны считают
/// одинаково). Начальная роль детерминирована сравнением keyId
/// (лексикографически меньший — инициатор): обе стороны сходятся к одной
/// паре ролей без рукопожатия; отвечающий до первого полученного
/// сообщения честно не может писать (encrypt упадёт NotInitialized).
/// Ошибка чтения трактуется как «сессии нет» (как в e2e_get_or_create_key):
/// автосоздание ниже детерминировано, а save при реальной поломке keyring
/// честно упадёт с той же причиной.
#[cfg(any(target_os = "linux", target_os = "windows"))]
fn ensure_ratchet_session(
    account: &str,
    my_key_id: &str,
    remote_key_id: &str,
    my: &medchat_core::KeyPair,
    their_public: &[u8; 32],
) -> Result<medchat_core::RatchetState, String> {
    match secure_store::load_optional(account)? {
        Some(blob) => return decode_ratchet_state(&blob),
        None => {}
    }
    let ss = medchat_core::x25519_dh(&my.secret_key, their_public);
    Ok(if my_key_id < remote_key_id {
        medchat_core::RatchetState::init_initiator(&ss, their_public)
    } else {
        medchat_core::RatchetState::init_responder(&ss, my.clone())
    })
}

/// Зашифровать plaintext ratchet-сессией чата: wire (header||nonce||ct)
/// возвращается base64 — UI кладёт его в plaintext E2E-конверта как
/// {"t":"r1","k":<мой keyId>,"w":<wire>}. Ленивая инициализация сессии
/// (роль по keyId), состояние сохраняется после каждого сообщения —
/// счётчики и skip-store переживают перезапуск приложения.
#[tauri::command]
fn ratchet_encrypt(
    user_id: String,
    chat_id: String,
    my_key_id: String,
    remote_user_id: String,
    remote_key_id: String,
    remote_public_b64: String,
    plaintext: String,
) -> Result<String, String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        let my = e2e_keypair_of(&user_id)?;
        let their_public: [u8; 32] = b64_decode(&remote_public_b64)?
            .try_into()
            .map_err(|_| "remote public key must be 32 bytes".to_string())?;
        let account = format!("ratchet.{chat_id}.{remote_user_id}.{remote_key_id}");
        let mut state = ensure_ratchet_session(
            &account,
            &my_key_id,
            &remote_key_id,
            &my,
            &their_public,
        )?;
        let msg = state
            .encrypt(plaintext.as_bytes())
            .map_err(|e| format!("ratchet encrypt: {e}"))?;
        let blob = encode_ratchet_state(&state)?;
        secure_store::save(&account, &blob)?;
        Ok(b64_encode(&msg.to_wire()))
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (user_id, chat_id, my_key_id, remote_user_id, remote_key_id, remote_public_b64, plaintext);
        Err("secure storage недоступен на этой платформе".into())
    }
}

/// Расшифровать ratchet-wire от собеседника (payload {"t":"r1","k":keyId}):
/// сессия лениво инициализируется при первом входящем (ss симметричен —
/// считаем по identity-ключу отправителя из реестра), skip-store расшифрует
/// внеочередные, replay отклоняется, состояние сохраняется. Ошибки уходят
/// наружу строкой — UI показывает честную плашку, чат не ломается.
#[tauri::command]
fn ratchet_decrypt(
    user_id: String,
    chat_id: String,
    my_key_id: String,
    remote_user_id: String,
    remote_key_id: String,
    remote_public_b64: String,
    wire_b64: String,
) -> Result<String, String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        let my = e2e_keypair_of(&user_id)?;
        let their_public: [u8; 32] = b64_decode(&remote_public_b64)?
            .try_into()
            .map_err(|_| "remote public key must be 32 bytes".to_string())?;
        let account = format!("ratchet.{chat_id}.{remote_user_id}.{remote_key_id}");
        let mut state = ensure_ratchet_session(
            &account,
            &my_key_id,
            &remote_key_id,
            &my,
            &their_public,
        )?;
        let wire = b64_decode(&wire_b64)?;
        let parsed = medchat_core::RatchetMessage::from_wire(&wire)
            .map_err(|e| format!("wire: {e}"))?;
        let plain = state
            .decrypt(&parsed)
            .map_err(|e| format!("ratchet decrypt: {e}"))?;
        let blob = encode_ratchet_state(&state)?;
        secure_store::save(&account, &blob)?;
        String::from_utf8(plain).map_err(|_| "ratchet plaintext не является UTF-8".to_string())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = (user_id, chat_id, my_key_id, remote_user_id, remote_key_id, remote_public_b64, wire_b64);
        Err("secure storage недоступен на этой платформе".into())
    }
}

// ----- olm-v1 (vodozemac через medchat-core, feature olm) -----

/// Хранилища olm в системном keyring, ДВА отдельных service:
///  - medchat.olm       — запись устройства и pickle'ы сессий (blob'ы режутся
///                        на части: лимит записи Windows Credential Manager
///                        2560 байт, аккаунт с 50 OTK больше);
///  - medchat.olm.keys  — 32-байтные ключи pickle / истории / кеша
///                        (случайные, OsRng). Ключ pickle никогда не лежит
///                        в той же записи или в том же service, что pickle.
/// Секреты в логи не пишутся: ошибки содержат только текст keyring.
mod olm_store {
    use crate::olm_proto::{ChunkedKv, RawKv};

    pub const BLOBS_SERVICE: &str = "medchat.olm";
    pub const KEYS_SERVICE: &str = "medchat.olm.keys";
    /// Часть записи ≤ 1500 байт: запас до лимита Credential Manager.
    pub const CHUNK: usize = 1500;

    pub struct KeyringKv(pub &'static str);

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    impl RawKv for KeyringKv {
        fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
            crate::ensure_secure_store()?;
            let entry = keyring_core::Entry::new(self.0, key).map_err(|e| format!("keyring entry: {e}"))?;
            match entry.get_secret() {
                Ok(v) => Ok(Some(v)),
                Err(keyring_core::Error::NoEntry) => Ok(None),
                Err(e) => Err(format!("keyring get: {e}")),
            }
        }
        fn put(&self, key: &str, value: &[u8]) -> Result<(), String> {
            crate::ensure_secure_store()?;
            let entry = keyring_core::Entry::new(self.0, key).map_err(|e| format!("keyring entry: {e}"))?;
            entry.set_secret(value).map_err(|e| format!("keyring set: {e}"))
        }
        fn delete(&self, key: &str) -> Result<(), String> {
            crate::ensure_secure_store()?;
            let entry = keyring_core::Entry::new(self.0, key).map_err(|e| format!("keyring entry: {e}"))?;
            match entry.delete_credential() {
                Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
                Err(e) => Err(format!("keyring delete: {e}")),
            }
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    impl RawKv for KeyringKv {
        fn get(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
            Err("secure storage недоступен на этой платформе".into())
        }
        fn put(&self, _: &str, _: &[u8]) -> Result<(), String> {
            Err("secure storage недоступен на этой платформе".into())
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            Err("secure storage недоступен на этой платформе".into())
        }
    }

    pub fn blobs() -> ChunkedKv<KeyringKv> {
        ChunkedKv::new(KeyringKv(BLOBS_SERVICE), CHUNK)
    }

    pub fn keys() -> KeyringKv {
        KeyringKv(KEYS_SERVICE)
    }
}

/// Все olm-операции читают-меняют-пишут аккаунт и сессии: сериализуем
/// (в web для этого цепочка промисов).
static OLM_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn olm_guard() -> std::sync::MutexGuard<'static, ()> {
    OLM_LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// Путь кеша открытого текста входящих (значения запечатаны ключом из
/// keyring): каталог данных приложения, имя — hex от userId.
fn olm_cache_path(app: &tauri::AppHandle, user_id: &str) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?;
    let name: String = user_id.bytes().map(|b| format!("{b:02x}")).collect();
    Ok(dir.join(format!("olm-cache-{name}.json")))
}

/// Создать аккаунт olm-v1 при первом вызове; вернуть keyId, identityKey и
/// ещё не отправленные one-time ключи (pendingOneTimeKeys). Если они есть,
/// UI шлёт их POST /api/keys/olm и вызывает olm_publish_ack. serverAvailable —
/// остаток с GET /api/keys/olm/:keyId/otk-count (ниже 20 — новая пачка из 50).
#[tauri::command]
fn olm_ensure_account(
    user_id: String,
    server_available: Option<u32>,
) -> Result<olm_proto::DeviceInfo, String> {
    let _g = olm_guard();
    let (b, k) = (olm_store::blobs(), olm_store::keys());
    olm_proto::Olm::new(&b, &k).ensure_account(&user_id, server_available)
}

/// Сервер принял pendingOneTimeKeys: сбросить их. available — число
/// availableOneTimeKeys из ответа POST /api/keys/olm.
#[tauri::command]
fn olm_publish_ack(user_id: String, available: Option<u32>) -> Result<olm_proto::DeviceInfo, String> {
    let _g = olm_guard();
    let (b, k) = (olm_store::blobs(), olm_store::keys());
    olm_proto::Olm::new(&b, &k).publish_ack(&user_id, available)
}

/// 'olm-v1' только если у каждого участника есть активный ключ olm-v1,
/// иначе 'x25519-box' (как chooseAlg в web). keys — ответ GET /api/chats/:id/keys.
#[tauri::command]
fn olm_choose_alg(keys: Vec<olm_proto::ChatKey>, participants: Vec<String>) -> String {
    olm_proto::choose_alg(&keys, &participants).to_string()
}

/// Шаг 1 отправки: каким участникам нужен POST /api/chats/:id/olm-claim
/// (сессии ещё нет).
#[tauri::command]
fn olm_prepare_seal(
    user_id: String,
    participants: Vec<olm_proto::Participant>,
) -> Result<Vec<olm_proto::ClaimRequest>, String> {
    let _g = olm_guard();
    let (b, k) = (olm_store::blobs(), olm_store::keys());
    olm_proto::Olm::new(&b, &k).prepare_seal(&user_id, &participants)
}

/// Шаг 2 отправки: конверт {v:1, alg:"olm-v1", from, boxes, types}. claims —
/// ответы olm-claim ({userId, identityKey, oneTimeKey}) для участников из
/// olm_prepare_seal. Бокс отправителя — secretbox ключом истории устройства.
#[tauri::command]
fn olm_seal(
    user_id: String,
    plaintext: String,
    participants: Vec<olm_proto::Participant>,
    claims: Vec<olm_proto::Claim>,
) -> Result<olm_proto::Envelope, String> {
    let _g = olm_guard();
    let (b, k) = (olm_store::blobs(), olm_store::keys());
    olm_proto::Olm::new(&b, &k).seal(&user_id, &plaintext, &participants, &claims)
}

/// Открыть конверт olm-v1. null — не для этого устройства / нет сессии.
/// senderIdentityKey — identity ключ отправителя из реестра чата (нужен для
/// pre-key). С messageId открытый текст чужих сообщений кешируется: Olm не
/// расшифровывает одно сообщение дважды.
#[tauri::command]
fn olm_open(
    app: tauri::AppHandle,
    user_id: String,
    envelope: serde_json::Value,
    sender_user_id: String,
    sender_identity_key: Option<String>,
    message_id: Option<String>,
) -> Result<Option<String>, String> {
    let _g = olm_guard();
    let (b, k) = (olm_store::blobs(), olm_store::keys());
    let path = olm_cache_path(&app, &user_id)?;
    let mut cache = olm_proto::MessageCache::load_file(&path)?;
    olm_proto::Olm::new(&b, &k).open(
        &user_id,
        &envelope,
        &sender_user_id,
        sender_identity_key.as_deref(),
        message_id.as_deref(),
        &mut cache,
        &mut |c| c.save_file(&path),
    )
}

/// Проверка адреса веб-клиента Loomed: только http/https с хостом.
/// Открытый http допустим лишь для локальной сети (localhost и частные
/// адреса): внешний сервер по незашифрованному каналу загрузил бы чужую
/// страницу в привилегированное окно приложения.
fn is_local_network_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(v4)) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        Ok(std::net::IpAddr::V6(v6)) => {
            let first = v6.segments()[0];
            v6.is_loopback() || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
        }
        Err(_) => false,
    }
}

fn normalize_web_client_url(server_url: &str) -> Result<tauri::Url, String> {
    let trimmed = server_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Укажите адрес сервера".into());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "Некорректный адрес сервера".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Адрес должен начинаться с http:// или https://".into());
    }
    let has_userinfo = {
        let s = parsed.as_str();
        let after_scheme = s.split_once("://").map(|(_, rest)| rest).unwrap_or(s);
        let authority = after_scheme.split('/').next().unwrap_or("");
        authority.contains('@')
    };
    if !parsed.username().is_empty() || has_userinfo {
        return Err("Адрес не должен содержать логин или пароль".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "В адресе сервера нет хоста".to_string())?;
    if parsed.scheme() == "http" && !is_local_network_host(host) {
        return Err("Для внешнего сервера используйте https://".into());
    }
    Ok(parsed)
}

/// Открывает полный веб-клиент Loomed (тот же сервер, что и desktop-обвязка)
/// в отдельном окне приложения: WebView загружает страницу с сервера, поэтому
/// cookie-сессия остаётся same-origin. Это даёт десктопу паритет функций:
/// постквантовое шифрование, MCF2 файлы/фото/видео, звонки, перенос
/// устройств, QR-приглашения, баланс и тестовое пополнение.
#[tauri::command]
fn open_web_client(app: tauri::AppHandle, server_url: String) -> Result<(), String> {
    let url = normalize_web_client_url(&server_url)?;
    if let Some(existing) = app.get_webview_window("loomed-web") {
        existing.close().map_err(|e| e.to_string())?;
    }
    WebviewWindowBuilder::new(&app, "loomed-web", WebviewUrl::External(url))
        .title("Loomed — веб-клиент")
        .inner_size(1280.0, 860.0)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            open_web_client,
            core_probe,
            ratchet_probe,
            ratchet_save,
            ratchet_load,
            ratchet_delete,
            ratchet_storage_probe,
            e2e_get_or_create_key,
            e2e_seal,
            e2e_open,
            e2e_open_batch,
            ratchet_encrypt,
            ratchet_decrypt,
            olm_ensure_account,
            olm_publish_ack,
            olm_choose_alg,
            olm_prepare_seal,
            olm_seal,
            olm_open
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}


#[cfg(test)]
mod ratchet_persistence_tests {
    use super::*;

    #[test]
    fn migrates_legacy_bincode_state_to_postcard() {
        let peer = generate_keypair();
        let state = medchat_core::RatchetState::init_initiator(&[7u8; 32], &peer.public_key);
        let legacy = bincode::serialize(&state).expect("legacy bincode encoding");
        let restored = decode_ratchet_state(&legacy).expect("legacy bincode fallback");
        let current = encode_ratchet_state(&restored).expect("postcard encoding");
        let mut round_tripped = decode_ratchet_state(&current).expect("postcard decoding");
        let message = round_tripped.encrypt(b"persistence-migration").expect("ratchet encrypt");
        assert!(!message.to_wire().is_empty());
    }

    #[test]
    fn web_client_url_validation() {
        assert!(normalize_web_client_url("http://localhost:3000/").is_ok());
        assert!(normalize_web_client_url("http://192.168.1.20:3000/").is_ok());
        assert!(normalize_web_client_url("https://loomed.example/app").is_ok());
        assert!(normalize_web_client_url("http://evil.example/").is_err());
        assert!(normalize_web_client_url("https://user:secret@loomed.example/").is_err());
        assert!(normalize_web_client_url("javascript:alert(1)").is_err());
        assert_eq!(
            normalize_web_client_url("https://loomed.example.ru").unwrap().as_str(),
            "https://loomed.example.ru/"
        );
        assert!(normalize_web_client_url("").is_err());
        assert!(normalize_web_client_url("file:///etc/passwd").is_err());
        assert!(normalize_web_client_url("javascript:alert(1)").is_err());
    }
}
