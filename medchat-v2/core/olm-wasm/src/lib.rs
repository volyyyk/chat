//! wasm-bindgen-обёртка над olm.rs (vodozemac) для браузера. Прототип.
//! Ключи и сообщения передаются как Uint8Array, pickle как строка.
//! Секреты (pickle-ключ 32 байта) хранит вызывающая сторона.

use wasm_bindgen::prelude::*;

#[path = "../../src/olm.rs"]
#[allow(dead_code)]
mod olm;

use olm::{Encrypted, OlmAccount, OlmSession};

fn err(e: impl std::fmt::Display) -> JsError {
    JsError::new(&e.to_string())
}

fn key32(b: &[u8], name: &str) -> Result<[u8; 32], JsError> {
    <[u8; 32]>::try_from(b).map_err(|_| err(format!("{name} must be 32 bytes, got {}", b.len())))
}

/// Сообщение Olm: тип (0 = pre-key, 1 = обычное) и байты.
#[wasm_bindgen]
pub struct WasmOlmMessage {
    message_type: u32,
    bytes: Vec<u8>,
}

#[wasm_bindgen]
impl WasmOlmMessage {
    #[wasm_bindgen(constructor)]
    pub fn new(message_type: u32, bytes: Vec<u8>) -> WasmOlmMessage {
        WasmOlmMessage { message_type, bytes }
    }
    #[wasm_bindgen(getter, js_name = messageType)]
    pub fn message_type(&self) -> u32 {
        self.message_type
    }
    #[wasm_bindgen(getter)]
    pub fn bytes(&self) -> Vec<u8> {
        self.bytes.clone()
    }
}

fn to_enc(t: u32, b: &[u8]) -> Encrypted {
    Encrypted { message_type: t as usize, bytes: b.to_vec() }
}

/// Результат приёма первого сообщения: сессия и открытый текст.
#[wasm_bindgen]
pub struct WasmOlmInbound {
    session: Option<WasmOlmSession>,
    plaintext: Vec<u8>,
}

#[wasm_bindgen]
impl WasmOlmInbound {
    /// Забирает сессию (можно вызвать один раз).
    #[wasm_bindgen(js_name = takeSession)]
    pub fn take_session(&mut self) -> Result<WasmOlmSession, JsError> {
        self.session.take().ok_or_else(|| err("session already taken"))
    }
    #[wasm_bindgen(getter)]
    pub fn plaintext(&self) -> Vec<u8> {
        self.plaintext.clone()
    }
}

#[wasm_bindgen]
pub struct WasmOlmAccount {
    inner: OlmAccount,
}

#[wasm_bindgen]
impl WasmOlmAccount {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmOlmAccount {
        WasmOlmAccount { inner: OlmAccount::new() }
    }

    #[wasm_bindgen(js_name = identityKey)]
    pub fn identity_key(&self) -> Vec<u8> {
        self.inner.identity_key().to_vec()
    }

    /// Генерирует n one-time ключей, возвращает их подряд (n * 32 байт).
    #[wasm_bindgen(js_name = publishOneTimeKeys)]
    pub fn publish_one_time_keys(&mut self, n: usize) -> Vec<u8> {
        self.inner.publish_bundle(n).one_time_keys.concat()
    }

    #[wasm_bindgen(js_name = openOutbound)]
    pub fn open_outbound(&self, their_identity: &[u8], their_otk: &[u8]) -> Result<WasmOlmSession, JsError> {
        let s = self
            .inner
            .open_outbound(key32(their_identity, "identity")?, key32(their_otk, "otk")?)
            .map_err(err)?;
        Ok(WasmOlmSession { inner: s })
    }

    #[wasm_bindgen(js_name = acceptInbound)]
    pub fn accept_inbound(
        &mut self,
        their_identity: &[u8],
        message_type: u32,
        bytes: &[u8],
    ) -> Result<WasmOlmInbound, JsError> {
        let (s, plaintext) = self
            .inner
            .accept_inbound(key32(their_identity, "identity")?, &to_enc(message_type, bytes))
            .map_err(err)?;
        Ok(WasmOlmInbound { session: Some(WasmOlmSession { inner: s }), plaintext })
    }

    pub fn pickle(&self, key: &[u8]) -> Result<String, JsError> {
        Ok(self.inner.pickle(&key32(key, "key")?))
    }

    #[wasm_bindgen(js_name = fromPickle)]
    pub fn from_pickle(pickle: &str, key: &[u8]) -> Result<WasmOlmAccount, JsError> {
        Ok(WasmOlmAccount { inner: OlmAccount::from_pickle(pickle, &key32(key, "key")?).map_err(err)? })
    }
}

impl Default for WasmOlmAccount {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
pub struct WasmOlmSession {
    inner: OlmSession,
}

#[wasm_bindgen]
impl WasmOlmSession {
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<WasmOlmMessage, JsError> {
        let e = self.inner.encrypt(plaintext).map_err(err)?;
        Ok(WasmOlmMessage { message_type: e.message_type as u32, bytes: e.bytes })
    }

    pub fn decrypt(&mut self, message_type: u32, bytes: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.decrypt(&to_enc(message_type, bytes)).map_err(err)
    }

    pub fn pickle(&self, key: &[u8]) -> Result<String, JsError> {
        Ok(self.inner.pickle(&key32(key, "key")?))
    }

    #[wasm_bindgen(js_name = fromPickle)]
    pub fn from_pickle(pickle: &str, key: &[u8]) -> Result<WasmOlmSession, JsError> {
        Ok(WasmOlmSession { inner: OlmSession::from_pickle(pickle, &key32(key, "key")?).map_err(err)? })
    }
}

#[path = "../../src/mls_engine.rs"]
#[allow(dead_code)]
mod mls_engine;

/// MLS-движок (RFC 9420, OpenMLS 0.9.2): JSON-запрос → JSON-ответ, состояние
/// устройства — непрозрачный base64 в поле `state`. См. src/mls_engine.rs.
#[wasm_bindgen(js_name = mlsInvoke)]
pub fn mls_invoke(request_json: &str) -> Result<String, JsError> {
    mls_engine::invoke(request_json).map_err(|e| JsError::new(&e))
}
