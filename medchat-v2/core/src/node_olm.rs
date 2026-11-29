//! napi-обёртка над `olm.rs` (feature `olm` + `napi-bind`). Прототип.
//! Секреты (pickle-строки) вызывающая сторона хранит в secure storage.

use napi::bindgen_prelude::{Buffer, Result};
use napi::{Error as NapiError, Status};
use napi_derive::napi;

use crate::olm::{Encrypted, OlmAccount, OlmSession};

fn err(msg: impl std::fmt::Display) -> NapiError {
    NapiError::new(Status::GenericFailure, msg.to_string())
}

fn key32(b: &Buffer, name: &str) -> Result<[u8; 32]> {
    let s: &[u8] = b.as_ref();
    <[u8; 32]>::try_from(s).map_err(|_| {
        NapiError::new(
            Status::InvalidArg,
            format!("{} must be 32 bytes, got {}", name, s.len()),
        )
    })
}

#[napi(object)]
pub struct JsOlmMessage {
    /// 0 = pre-key (первое сообщение), 1 = обычное
    pub message_type: u32,
    pub bytes: Buffer,
}

#[napi(object)]
pub struct JsOlmBundle {
    pub identity_key: Buffer,
    pub one_time_keys: Vec<Buffer>,
}

#[napi(object)]
pub struct JsOlmInbound {
    pub session: String,
    pub plaintext: Buffer,
}

fn to_enc(m: &JsOlmMessage) -> Encrypted {
    Encrypted {
        message_type: m.message_type as usize,
        bytes: m.bytes.to_vec(),
    }
}

fn from_enc(e: Encrypted) -> JsOlmMessage {
    JsOlmMessage {
        message_type: e.message_type as u32,
        bytes: Buffer::from(e.bytes),
    }
}

#[napi]
pub struct JsOlmAccount {
    inner: OlmAccount,
}

#[napi]
impl JsOlmAccount {
    #[napi(constructor)]
    pub fn new() -> Self {
        JsOlmAccount { inner: OlmAccount::new() }
    }

    #[napi(factory)]
    pub fn from_pickle(pickle: String, key: Buffer) -> Result<Self> {
        let inner = OlmAccount::from_pickle(&pickle, &key32(&key, "key")?).map_err(err)?;
        Ok(JsOlmAccount { inner })
    }

    #[napi]
    pub fn pickle(&self, key: Buffer) -> Result<String> {
        Ok(self.inner.pickle(&key32(&key, "key")?))
    }

    #[napi]
    pub fn identity_key(&self) -> Buffer {
        Buffer::from(self.inner.identity_key().to_vec())
    }

    /// Генерирует n one-time ключей и помечает их опубликованными.
    #[napi]
    pub fn publish_bundle(&mut self, n: u32) -> JsOlmBundle {
        let b = self.inner.publish_bundle(n as usize);
        JsOlmBundle {
            identity_key: Buffer::from(b.identity_key.to_vec()),
            one_time_keys: b
                .one_time_keys
                .into_iter()
                .map(|k| Buffer::from(k.to_vec()))
                .collect(),
        }
    }

    /// Исходящая сессия; возвращает pickle сессии (шифруется ключом key).
    #[napi]
    pub fn open_outbound(
        &self,
        their_identity: Buffer,
        their_otk: Buffer,
        key: Buffer,
    ) -> Result<String> {
        let s = self
            .inner
            .open_outbound(key32(&their_identity, "theirIdentity")?, key32(&their_otk, "theirOtk")?)
            .map_err(err)?;
        Ok(s.pickle(&key32(&key, "key")?))
    }

    /// Принять первое (pre-key) сообщение: pickle новой сессии + открытый текст.
    #[napi]
    pub fn accept_inbound(
        &mut self,
        their_identity: Buffer,
        message: JsOlmMessage,
        key: Buffer,
    ) -> Result<JsOlmInbound> {
        let (s, pt) = self
            .inner
            .accept_inbound(key32(&their_identity, "theirIdentity")?, &to_enc(&message))
            .map_err(err)?;
        Ok(JsOlmInbound {
            session: s.pickle(&key32(&key, "key")?),
            plaintext: Buffer::from(pt),
        })
    }
}

impl Default for JsOlmAccount {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
pub struct JsOlmSession {
    inner: OlmSession,
}

#[napi]
impl JsOlmSession {
    #[napi(factory)]
    pub fn from_pickle(pickle: String, key: Buffer) -> Result<Self> {
        let inner = OlmSession::from_pickle(&pickle, &key32(&key, "key")?).map_err(err)?;
        Ok(JsOlmSession { inner })
    }

    #[napi]
    pub fn pickle(&self, key: Buffer) -> Result<String> {
        Ok(self.inner.pickle(&key32(&key, "key")?))
    }

    #[napi]
    pub fn encrypt(&mut self, plaintext: Buffer) -> Result<JsOlmMessage> {
        let m = self.inner.encrypt(plaintext.as_ref()).map_err(err)?;
        Ok(from_enc(m))
    }

    #[napi]
    pub fn decrypt(&mut self, message: JsOlmMessage) -> Result<Buffer> {
        let pt = self.inner.decrypt(&to_enc(&message)).map_err(err)?;
        Ok(Buffer::from(pt))
    }
}
