//! MLS group messaging engine (RFC 9420) on OpenMLS 0.9.2 (stable release, MIT).
//!
//! One `MlsDevice` is one client device (a single MLS leaf). Its complete state
//! — signing key, OpenMLS storage (group state, ratchet, private key packages)
//! and replay guard — is exported as an opaque base64 blob, so the same engine
//! runs inside the Rust core (UniFFI for mobile), wasm (web) and tests: the host
//! only stores the blob.
//!
//! Wire protocol: JSON request / JSON response through [`invoke`]. Every response
//! carries the new `state`; the host persists it after each call.
//!
//! Security properties relied on, not reimplemented:
//!   * tree KEM, epochs, commits and proposals — OpenMLS;
//!   * ciphersuite is pinned to MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519
//!     (downgrade protection: foreign ciphersuite KeyPackages/Welcomes are rejected);
//!   * credential identity is the device id and is signed by the leaf key;
//!     members expose it so the client can pin expected device ids;
//!   * replay protection: OpenMLS rejects stale epochs and replayed generation
//!     numbers; on top of that the engine keeps a bounded set of processed
//!     message hashes and refuses an exact replay before OpenMLS sees it.
//!
//! Own-device sync: every device of the same user is its own leaf added with
//! its own KeyPackage (no secret is copied between devices). History for a new
//! device is moved by the device-pairing flow, not by MLS.

use std::collections::VecDeque;

use base64::Engine as _;
use openmls::prelude::tls_codec::{Deserialize, Serialize};
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::{Deserialize as SerdeDeserialize, Serialize as SerdeSerialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const MLS_CIPHERSUITE: Ciphersuite =
    Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;
const MAX_SEEN: usize = 1024;
const STATE_VERSION: u8 = 1;

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn unb64(text: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(text.as_bytes())
        .map_err(|_| "BAD_BASE64: invalid base64".to_string())
}

#[derive(SerdeSerialize, SerdeDeserialize)]
struct StateBlob {
    v: u8,
    identity: String,
    signer: String,
    groups: Vec<String>,
    seen: Vec<String>,
    storage: String,
}

fn export_storage(provider: &OpenMlsRustCrypto) -> Vec<u8> {
    let map = provider.storage().values.read().unwrap();
    let mut out = Vec::new();
    out.extend_from_slice(&(map.len() as u32).to_be_bytes());
    for (k, v) in map.iter() {
        out.extend_from_slice(&(k.len() as u32).to_be_bytes());
        out.extend_from_slice(&(v.len() as u32).to_be_bytes());
        out.extend_from_slice(k);
        out.extend_from_slice(v);
    }
    out
}

fn import_storage(bytes: &[u8]) -> Result<std::collections::HashMap<Vec<u8>, Vec<u8>>, String> {
    let mut pos = 0usize;
    let take = |pos: &mut usize, n: usize| -> Result<Vec<u8>, String> {
        if *pos + n > bytes.len() {
            return Err("BAD_STATE: truncated storage".to_string());
        }
        let out = bytes[*pos..*pos + n].to_vec();
        *pos += n;
        Ok(out)
    };
    let count = u32::from_be_bytes(
        take(&mut pos, 4)?
            .try_into()
            .map_err(|_| "BAD_STATE".to_string())?,
    ) as usize;
    let mut map = std::collections::HashMap::with_capacity(count.min(4096));
    for _ in 0..count {
        let klen = u32::from_be_bytes(
            take(&mut pos, 4)?
                .try_into()
                .map_err(|_| "BAD_STATE".to_string())?,
        ) as usize;
        let vlen = u32::from_be_bytes(
            take(&mut pos, 4)?
                .try_into()
                .map_err(|_| "BAD_STATE".to_string())?,
        ) as usize;
        let k = take(&mut pos, klen)?;
        let v = take(&mut pos, vlen)?;
        map.insert(k, v);
    }
    Ok(map)
}

/// A single MLS client device.
pub struct MlsDevice {
    identity: Vec<u8>,
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    groups: Vec<Vec<u8>>,
    seen: VecDeque<[u8; 32]>,
}

fn members_json(group: &MlsGroup) -> Value {
    let members: Vec<Value> = group
        .members()
        .map(|m| {
            json!({
                "leafIndex": m.index.u32(),
                "identity": b64(m.credential.serialized_content()),
                "signatureKey": b64(&m.signature_key),
            })
        })
        .collect();
    Value::Array(members)
}

fn group_view(group_id: &[u8], group: &MlsGroup) -> Value {
    json!({
        "groupId": b64(group_id),
        "epoch": group.epoch().as_u64(),
        "ownLeafIndex": group.own_leaf_index().u32(),
        "ciphersuite": u16::from(MLS_CIPHERSUITE),
        "members": members_json(group),
    })
}

impl MlsDevice {
    pub fn new(identity: &[u8]) -> Result<Self, String> {
        if identity.is_empty() {
            return Err("INVALID_ARGUMENT: empty identity".to_string());
        }
        let provider = OpenMlsRustCrypto::default();
        let signer = SignatureKeyPair::new(MLS_CIPHERSUITE.signature_algorithm())
            .map_err(|e| format!("CRYPTO: signature key: {e:?}"))?;
        signer
            .store(provider.storage())
            .map_err(|e| format!("STORAGE: {e:?}"))?;
        Ok(Self {
            identity: identity.to_vec(),
            provider,
            signer,
            groups: Vec::new(),
            seen: VecDeque::new(),
        })
    }

    pub fn export_state(&self) -> Result<String, String> {
        let blob = StateBlob {
            v: STATE_VERSION,
            identity: b64(&self.identity),
            signer: serde_json::to_string(&self.signer).map_err(|e| format!("STATE: {e}"))?,
            groups: self.groups.iter().map(|g| b64(g)).collect(),
            seen: self.seen.iter().map(|h| b64(h)).collect(),
            storage: b64(&export_storage(&self.provider)),
        };
        let text = serde_json::to_vec(&blob).map_err(|e| format!("STATE: {e}"))?;
        Ok(b64(&text))
    }

    pub fn import_state(state: &str) -> Result<Self, String> {
        let raw = unb64(state)?;
        let blob: StateBlob =
            serde_json::from_slice(&raw).map_err(|_| "BAD_STATE: not a device state".to_string())?;
        if blob.v != STATE_VERSION {
            return Err(format!("BAD_STATE: unsupported version {}", blob.v));
        }
        let identity = unb64(&blob.identity)?;
        let signer: SignatureKeyPair = serde_json::from_str(&blob.signer)
            .map_err(|_| "BAD_STATE: invalid signer".to_string())?;
        let provider = OpenMlsRustCrypto::default();
        let map = import_storage(&unb64(&blob.storage)?)?;
        *provider.storage().values.write().unwrap() = map;
        let mut groups = Vec::with_capacity(blob.groups.len());
        for g in blob.groups {
            groups.push(unb64(&g)?);
        }
        let mut seen = VecDeque::new();
        for h in blob.seen {
            let b = unb64(&h)?;
            let arr: [u8; 32] = b
                .as_slice()
                .try_into()
                .map_err(|_| "BAD_STATE: seen hash must be 32 bytes".to_string())?;
            seen.push_back(arr);
        }
        Ok(Self {
            identity,
            provider,
            signer,
            groups,
            seen,
        })
    }

    fn credential(&self) -> CredentialWithKey {
        CredentialWithKey {
            credential: BasicCredential::new(self.identity.clone()).into(),
            signature_key: self.signer.to_public_vec().into(),
        }
    }

    /// Create a fresh single-use KeyPackage (private part stays in storage).
    pub fn key_package(&self) -> Result<(Vec<u8>, String), String> {
        let bundle = KeyPackage::builder()
            .build(
                MLS_CIPHERSUITE,
                &self.provider,
                &self.signer,
                self.credential(),
            )
            .map_err(|e| format!("KEY_PACKAGE: {e:?}"))?;
        let kp = bundle.key_package();
        let reference = kp
            .hash_ref(self.provider.crypto())
            .map_err(|e| format!("KEY_PACKAGE: {e:?}"))?;
        let bytes = kp
            .tls_serialize_detached()
            .map_err(|e| format!("KEY_PACKAGE: {e:?}"))?;
        Ok((bytes, b64(reference.as_slice())))
    }

    fn create_config() -> MlsGroupCreateConfig {
        MlsGroupCreateConfig::builder()
            .ciphersuite(MLS_CIPHERSUITE)
            .use_ratchet_tree_extension(true)
            .build()
    }

    fn join_config() -> MlsGroupJoinConfig {
        MlsGroupJoinConfig::builder()
            .use_ratchet_tree_extension(true)
            .build()
    }

    fn load_group(&self, group_id: &[u8]) -> Result<MlsGroup, String> {
        MlsGroup::load(self.provider.storage(), &GroupId::from_slice(group_id))
            .map_err(|e| format!("STORAGE: {e:?}"))?
            .ok_or_else(|| "GROUP_NOT_FOUND: unknown group".to_string())
    }

    pub fn create_group(&mut self, group_id: &[u8]) -> Result<(), String> {
        if self.groups.iter().any(|g| g == group_id) {
            return Err("GROUP_EXISTS: group already on this device".to_string());
        }
        let _group = MlsGroup::new_with_group_id(
            &self.provider,
            &self.signer,
            &Self::create_config(),
            GroupId::from_slice(group_id),
            self.credential(),
        )
        .map_err(|e| format!("CREATE_GROUP: {e:?}"))?;
        self.groups.push(group_id.to_vec());
        Ok(())
    }

    pub fn add_members(
        &mut self,
        group_id: &[u8],
        key_packages: &[Vec<u8>],
    ) -> Result<(Vec<u8>, Vec<u8>, u64, Value), String> {
        if key_packages.is_empty() {
            return Err("INVALID_ARGUMENT: no key packages".to_string());
        }
        let mut parsed = Vec::with_capacity(key_packages.len());
        for raw in key_packages {
            let kp_in = KeyPackageIn::tls_deserialize_exact(raw.as_slice())
                .map_err(|e| format!("BAD_KEY_PACKAGE: {e:?}"))?;
            let kp = kp_in
                .validate(self.provider.crypto(), ProtocolVersion::Mls10)
                .map_err(|e| format!("BAD_KEY_PACKAGE: {e:?}"))?;
            if kp.ciphersuite() != MLS_CIPHERSUITE {
                return Err("UNSUPPORTED_CIPHERSUITE: downgrade rejected".to_string());
            }
            parsed.push(kp);
        }
        let mut group = self.load_group(group_id)?;
        let (commit, welcome, _group_info) = group
            .add_members(&self.provider, &self.signer, &parsed)
            .map_err(|e| format!("ADD_MEMBERS: {e:?}"))?;
        group
            .merge_pending_commit(&self.provider)
            .map_err(|e| format!("MERGE_COMMIT: {e:?}"))?;
        let commit_bytes = commit
            .to_bytes()
            .map_err(|e| format!("SERIALIZE: {e:?}"))?;
        let welcome_bytes = welcome
            .to_bytes()
            .map_err(|e| format!("SERIALIZE: {e:?}"))?;
        let epoch = group.epoch().as_u64();
        Ok((commit_bytes, welcome_bytes, epoch, members_json(&group)))
    }

    pub fn remove_member(
        &mut self,
        group_id: &[u8],
        leaf_index: u32,
    ) -> Result<(Vec<u8>, u64, Value), String> {
        let mut group = self.load_group(group_id)?;
        let target = LeafNodeIndex::new(leaf_index);
        if group.own_leaf_index() == target {
            return Err("INVALID_ARGUMENT: cannot remove own device".to_string());
        }
        if group.member(target).is_none() {
            return Err("INVALID_ARGUMENT: no member at leaf".to_string());
        }
        let (commit, _welcome, _group_info) = group
            .remove_members(&self.provider, &self.signer, &[target])
            .map_err(|e| format!("REMOVE_MEMBER: {e:?}"))?;
        group
            .merge_pending_commit(&self.provider)
            .map_err(|e| format!("MERGE_COMMIT: {e:?}"))?;
        let commit_bytes = commit
            .to_bytes()
            .map_err(|e| format!("SERIALIZE: {e:?}"))?;
        let epoch = group.epoch().as_u64();
        Ok((commit_bytes, epoch, members_json(&group)))
    }

    pub fn join_group(&mut self, welcome_bytes: &[u8]) -> Result<Value, String> {
        let msg = MlsMessageIn::tls_deserialize_exact(welcome_bytes)
            .map_err(|e| format!("BAD_WELCOME: {e:?}"))?;
        let welcome = match msg.extract() {
            MlsMessageBodyIn::Welcome(w) => w,
            _ => return Err("BAD_WELCOME: message is not a Welcome".to_string()),
        };
        if welcome.ciphersuite() != MLS_CIPHERSUITE {
            return Err("UNSUPPORTED_CIPHERSUITE: downgrade rejected".to_string());
        }
        let staged = StagedWelcome::new_from_welcome(
            &self.provider,
            &Self::join_config(),
            welcome,
            None,
        )
        .map_err(|e| format!("JOIN_GROUP: {e:?}"))?;
        let group = staged
            .into_group(&self.provider)
            .map_err(|e| format!("JOIN_GROUP: {e:?}"))?;
        let group_id = group.group_id().as_slice().to_vec();
        if !self.groups.iter().any(|g| g == &group_id) {
            self.groups.push(group_id.clone());
        }
        Ok(group_view(&group_id, &group))
    }

    pub fn encrypt(
        &mut self,
        group_id: &[u8],
        plaintext: &[u8],
    ) -> Result<(Vec<u8>, u64), String> {
        let mut group = self.load_group(group_id)?;
        let out = group
            .create_message(&self.provider, &self.signer, plaintext)
            .map_err(|e| format!("ENCRYPT: {e:?}"))?;
        let bytes = out.to_bytes().map_err(|e| format!("SERIALIZE: {e:?}"))?;
        let epoch = group.epoch().as_u64();
        Ok((bytes, epoch))
    }

    fn remember_seen(&mut self, hash: [u8; 32]) -> bool {
        if self.seen.contains(&hash) {
            return false;
        }
        if self.seen.len() >= MAX_SEEN {
            self.seen.pop_front();
        }
        self.seen.push_back(hash);
        true
    }

    pub fn process(
        &mut self,
        group_id: &[u8],
        message_bytes: &[u8],
    ) -> Result<Value, String> {
        let hash: [u8; 32] = Sha256::digest(message_bytes).into();
        if self.seen.contains(&hash) {
            return Err("REPLAY: message already processed".to_string());
        }
        let msg = MlsMessageIn::tls_deserialize_exact(message_bytes)
            .map_err(|e| format!("BAD_MESSAGE: {e:?}"))?;
        let mut group = self.load_group(group_id)?;
        let protocol_message = msg
            .try_into_protocol_message()
            .map_err(|e| format!("BAD_MESSAGE: {e:?}"))?;
        let processed = group
            .process_message(&self.provider, protocol_message)
            .map_err(|e| {
                let dbg = format!("{e:?}");
                if dbg.contains("WrongEpoch") || dbg.contains("Epoch") {
                    format!("EPOCH_MISMATCH: {dbg}")
                } else {
                    format!("PROCESS: {dbg}")
                }
            })?;
        let kind;
        let mut plaintext = Value::Null;
        match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(app) => {
                kind = "application";
                plaintext = json!(b64(&app.into_bytes()));
            }
            ProcessedMessageContent::ProposalMessage(proposal) => {
                group
                    .store_pending_proposal(self.provider.storage(), *proposal)
                    .map_err(|e| format!("STORE_PROPOSAL: {e:?}"))?;
                kind = "proposal";
            }
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                group
                    .merge_staged_commit(&self.provider, *staged)
                    .map_err(|e| format!("MERGE_COMMIT: {e:?}"))?;
                kind = "commit";
            }
            ProcessedMessageContent::OwnPrivateMessage => {
                kind = "own";
            }
            _ => return Err("UNSUPPORTED_MESSAGE: external join not supported".to_string()),
        }
        self.remember_seen(hash);
        Ok(json!({
            "groupId": b64(group_id),
            "kind": kind,
            "plaintext": plaintext,
            "epoch": group.epoch().as_u64(),
            "ownLeafIndex": group.own_leaf_index().u32(),
            "members": members_json(&group),
        }))
    }

    pub fn groups_view(&self) -> Result<Value, String> {
        let mut out = Vec::new();
        for id in &self.groups {
            let group = self.load_group(id)?;
            out.push(group_view(id, &group));
        }
        Ok(Value::Array(out))
    }
}

fn require_b64(req: &Value, field: &str) -> Result<Vec<u8>, String> {
    let text = req
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("INVALID_ARGUMENT: missing {field}"))?;
    unb64(text)
}

/// JSON dispatcher used by UniFFI (mobile) and wasm (web).
pub fn invoke(request_json: &str) -> Result<String, String> {
    let req: Value =
        serde_json::from_str(request_json).map_err(|_| "BAD_REQUEST: invalid JSON".to_string())?;
    let op = req
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| "BAD_REQUEST: missing op".to_string())?;
    if op == "init" {
        let identity = require_b64(&req, "identity")?;
        let dev = MlsDevice::new(&identity)?;
        return Ok(json!({
            "ok": true,
            "state": dev.export_state()?,
            "identity": b64(&identity),
        })
        .to_string());
    }
    let state = req
        .get("state")
        .and_then(Value::as_str)
        .ok_or_else(|| "INVALID_ARGUMENT: missing state".to_string())?;
    let mut dev = MlsDevice::import_state(state)?;
    let result = match op {
        "keyPackage" => {
            let (kp, reference) = dev.key_package()?;
            json!({ "keyPackage": b64(&kp), "keyPackageRef": reference })
        }
        "createGroup" => {
            let group_id = require_b64(&req, "groupId")?;
            dev.create_group(&group_id)?;
            let group = dev.load_group(&group_id)?;
            group_view(&group_id, &group)
        }
        "addMembers" => {
            let group_id = require_b64(&req, "groupId")?;
            let packages: Vec<Vec<u8>> = req
                .get("keyPackages")
                .and_then(Value::as_array)
                .ok_or_else(|| "INVALID_ARGUMENT: missing keyPackages".to_string())?
                .iter()
                .map(|v| {
                    v.as_str()
                        .ok_or_else(|| "INVALID_ARGUMENT: keyPackages must be strings".to_string())
                        .and_then(unb64)
                })
                .collect::<Result<_, _>>()?;
            let (commit, welcome, epoch, members) = dev.add_members(&group_id, &packages)?;
            json!({
                "groupId": b64(&group_id),
                "commit": b64(&commit),
                "welcome": b64(&welcome),
                "epoch": epoch,
                "members": members,
            })
        }
        "removeMember" => {
            let group_id = require_b64(&req, "groupId")?;
            let leaf = req
                .get("leafIndex")
                .and_then(Value::as_u64)
                .ok_or_else(|| "INVALID_ARGUMENT: missing leafIndex".to_string())?;
            let (commit, epoch, members) = dev.remove_member(&group_id, leaf as u32)?;
            json!({
                "groupId": b64(&group_id),
                "commit": b64(&commit),
                "epoch": epoch,
                "members": members,
            })
        }
        "joinGroup" => {
            let welcome = require_b64(&req, "welcome")?;
            dev.join_group(&welcome)?
        }
        "encrypt" => {
            let group_id = require_b64(&req, "groupId")?;
            let plaintext = require_b64(&req, "plaintext")?;
            let (message, epoch) = dev.encrypt(&group_id, &plaintext)?;
            json!({
                "groupId": b64(&group_id),
                "message": b64(&message),
                "epoch": epoch,
            })
        }
        "process" => {
            let group_id = require_b64(&req, "groupId")?;
            let message = require_b64(&req, "message")?;
            dev.process(&group_id, &message)?
        }
        "groups" => {
            let groups = dev.groups_view()?;
            json!({ "groups": groups })
        }
        other => return Err(format!("UNSUPPORTED_OP: {other}")),
    };
    Ok(json!({
        "ok": true,
        "state": dev.export_state()?,
        "result": result,
    })
    .to_string())
}

/// Convenience wrapper returning `(plaintext, state)` for callers that only
/// need one decrypt step.
pub fn decrypt_message(
    state: &str,
    group_id: &[u8],
    message: &[u8],
) -> Result<(Vec<u8>, String), String> {
    let req = json!({
        "op": "process",
        "state": state,
        "groupId": b64(group_id),
        "message": b64(message),
    });
    let resp: Value = serde_json::from_str(&invoke(&req.to_string())?)
        .map_err(|_| "BAD_RESPONSE".to_string())?;
    let result = resp.get("result").cloned().unwrap_or(Value::Null);
    if result.get("kind").and_then(Value::as_str) != Some("application") {
        return Err("NOT_APPLICATION: not an application message".to_string());
    }
    let pt = result
        .get("plaintext")
        .and_then(Value::as_str)
        .ok_or_else(|| "NOT_APPLICATION".to_string())
        .and_then(unb64)?;
    let state = resp
        .get("state")
        .and_then(Value::as_str)
        .ok_or_else(|| "BAD_RESPONSE".to_string())?
        .to_string();
    Ok((pt, state))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(state: &mut String, req: Value) -> Value {
        let mut obj = req;
        obj.as_object_mut().unwrap().insert("state".into(), json!(state));
        let out = invoke(&obj.to_string()).expect("invoke ok");
        let v: Value = serde_json::from_str(&out).unwrap();
        *state = v["state"].as_str().unwrap().to_string();
        v
    }

    fn init(identity: &str) -> String {
        let v: Value = serde_json::from_str(
            &invoke(&json!({"op":"init","identity": b64(identity.as_bytes())}).to_string()).unwrap(),
        )
        .unwrap();
        v["state"].as_str().unwrap().to_string()
    }

    fn key_package(state: &mut String) -> String {
        let v = call(state, json!({"op":"keyPackage"}));
        v["result"]["keyPackage"].as_str().unwrap().to_string()
    }

    fn b64u(s: &str) -> String {
        b64(s.as_bytes())
    }

    fn create_group(state: &mut String, group: &str) -> Value {
        call(state, json!({"op":"createGroup","groupId": b64u(group)}))
    }

    fn add(state: &mut String, group: &str, kps: &[String]) -> Value {
        call(state, json!({"op":"addMembers","groupId": b64u(group),"keyPackages": kps}))
    }

    fn join(state: &mut String, welcome: &str) -> Value {
        call(state, json!({"op":"joinGroup","welcome": welcome}))
    }

    fn encrypt(state: &mut String, group: &str, text: &str) -> String {
        let v = call(state, json!({"op":"encrypt","groupId": b64u(group),"plaintext": b64u(text)}));
        v["result"]["message"].as_str().unwrap().to_string()
    }

    fn process(state: &mut String, group: &str, msg: &str) -> Result<Value, String> {
        let mut obj = json!({"op":"process","groupId": b64u(group),"message": msg,"state": *state});
        let out = invoke(&obj.to_string())?;
        let v: Value = serde_json::from_str(&out).unwrap();
        *state = v["state"].as_str().unwrap().to_string();
        obj = v;
        Ok(obj)
    }

    #[test]
    fn three_party_group_add_encrypt_remove() {
        let mut alice = init("alice-dev1");
        let mut bob = init("bob-dev1");
        let mut carol = init("carol-dev1");
        let bob_kp = key_package(&mut bob);
        let carol_kp = key_package(&mut carol);
        let created = create_group(&mut alice, "group-1");
        assert_eq!(created["result"]["epoch"], 0);
        let added = add(&mut alice, "group-1", &[bob_kp, carol_kp]);
        assert_eq!(added["result"]["epoch"], 1);
        assert_eq!(added["result"]["members"].as_array().unwrap().len(), 3);
        let welcome = added["result"]["welcome"].as_str().unwrap().to_string();
        let commit = added["result"]["commit"].as_str().unwrap().to_string();
        let joined_bob = join(&mut bob, &welcome);
        assert_eq!(joined_bob["result"]["epoch"], 1);
        let joined_carol = join(&mut carol, &welcome);
        assert_eq!(joined_carol["result"]["members"].as_array().unwrap().len(), 3);

        let m1 = encrypt(&mut alice, "group-1", "hello group");
        let bob_in = process(&mut bob, "group-1", &m1).unwrap();
        assert_eq!(bob_in["result"]["kind"], "application");
        assert_eq!(
            unb64(bob_in["result"]["plaintext"].as_str().unwrap()).unwrap(),
            b"hello group"
        );
        let carol_in = process(&mut carol, "group-1", &m1).unwrap();
        assert_eq!(
            unb64(carol_in["result"]["plaintext"].as_str().unwrap()).unwrap(),
            b"hello group"
        );

        // remove bob (leaf index 1) — epoch advances, bob can no longer decrypt
        let removed = call(&mut alice, json!({"op":"removeMember","groupId": b64u("group-1"),"leafIndex": 1}));
        assert_eq!(removed["result"]["epoch"], 2);
        assert_eq!(removed["result"]["members"].as_array().unwrap().len(), 2);
        let commit2 = removed["result"]["commit"].as_str().unwrap().to_string();
        let _ = commit; // first commit is for existing members; bob joined via welcome
        let carol_commit = process(&mut carol, "group-1", &commit2).unwrap();
        assert_eq!(carol_commit["result"]["kind"], "commit");
        assert_eq!(carol_commit["result"]["epoch"], 2);
        let m2 = encrypt(&mut alice, "group-1", "after removal");
        let carol_ok = process(&mut carol, "group-1", &m2).unwrap();
        assert_eq!(
            unb64(carol_ok["result"]["plaintext"].as_str().unwrap()).unwrap(),
            b"after removal"
        );
        let bob_fail = process(&mut bob, "group-1", &m2);
        assert!(bob_fail.is_err(), "removed member must not decrypt new epoch");
    }

    #[test]
    fn missed_commits_are_recovered_in_epoch_order() {
        let mut alice = init("a");
        let mut bob = init("b");
        let mut carol = init("c");
        let mut dave = init("d");
        let kp_b = key_package(&mut bob);
        let kp_c = key_package(&mut carol);
        let kp_d = key_package(&mut dave);
        create_group(&mut alice, "g");
        let added = add(&mut alice, "g", &[kp_b, kp_c]);
        let welcome = added["result"]["welcome"].as_str().unwrap().to_string();
        join(&mut bob, &welcome);
        join(&mut carol, &welcome);

        // Bob goes offline. Alice adds Dave (epoch 2), then removes Dave (epoch 3).
        let add_dave = add(&mut alice, "g", &[kp_d]);
        let commit2 = add_dave["result"]["commit"].as_str().unwrap().to_string();
        assert_eq!(add_dave["result"]["epoch"], 2);
        let dave_welcome = add_dave["result"]["welcome"].as_str().unwrap().to_string();
        join(&mut dave, &dave_welcome);
        let rm_dave = call(&mut alice, json!({"op":"removeMember","groupId": b64u("g"),"leafIndex": 3}));
        let commit3 = rm_dave["result"]["commit"].as_str().unwrap().to_string();
        assert_eq!(rm_dave["result"]["epoch"], 3);

        let m = encrypt(&mut alice, "g", "epoch-3 message");
        // Out of order: commit3 cannot be applied before commit2.
        assert!(process(&mut bob, "g", &commit3).is_err());
        // In order from the relay: commit2 then commit3, then the message.
        assert_eq!(process(&mut bob, "g", &commit2).unwrap()["result"]["epoch"], 2);
        assert_eq!(process(&mut bob, "g", &commit3).unwrap()["result"]["epoch"], 3);
        let got = process(&mut bob, "g", &m).unwrap();
        assert_eq!(
            unb64(got["result"]["plaintext"].as_str().unwrap()).unwrap(),
            b"epoch-3 message"
        );
        // Carol also missed both commits: same ordered catch-up, then decrypt.
        assert!(process(&mut carol, "g", &commit2).is_ok());
        assert!(process(&mut carol, "g", &commit3).is_ok());
        assert!(process(&mut carol, "g", &m).is_ok());
    }

    #[test]
    fn replay_and_epoch_replay_are_rejected() {
        let mut alice = init("a");
        let mut bob = init("b");
        let kp = key_package(&mut bob);
        create_group(&mut alice, "g");
        let added = add(&mut alice, "g", &[kp]);
        join(&mut bob, added["result"]["welcome"].as_str().unwrap());
        let m = encrypt(&mut alice, "g", "once");
        assert!(process(&mut bob, "g", &m).is_ok());
        let again = process(&mut bob, "g", &m).unwrap_err();
        assert!(again.starts_with("REPLAY"), "got {again}");
        // A second, valid message still works (guard is not poisoning the group).
        let m2 = encrypt(&mut alice, "g", "twice");
        assert!(process(&mut bob, "g", &m2).is_ok());
    }

    #[test]
    fn state_roundtrip_and_tamper_detection() {
        let mut alice = init("a");
        create_group(&mut alice, "g");
        let reimported = MlsDevice::import_state(&alice).unwrap();
        assert_eq!(reimported.identity, b"a");
        assert!(MlsDevice::import_state("not-base64!!!").is_err());
        let mut tampered = unb64(&alice).unwrap();
        tampered.pop();
        assert!(MlsDevice::import_state(&b64(&tampered)).is_err());
    }

    #[test]
    fn downgrade_ciphersuite_key_package_is_rejected() {
        let mut alice = init("a");
        create_group(&mut alice, "g");
        // Build a key package with a different ciphersuite (downgrade attempt).
        let provider = OpenMlsRustCrypto::default();
        let other = Ciphersuite::MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519;
        let signer = SignatureKeyPair::new(other.signature_algorithm()).unwrap();
        signer.store(provider.storage()).unwrap();
        let cred = CredentialWithKey {
            credential: BasicCredential::new(b"mallory".to_vec()).into(),
            signature_key: signer.to_public_vec().into(),
        };
        let kp = KeyPackage::builder()
            .build(other, &provider, &signer, cred)
            .unwrap()
            .key_package()
            .tls_serialize_detached()
            .unwrap();
        let obj = json!({"op":"addMembers","groupId": b64u("g"),"keyPackages":[b64(&kp)],"state": alice});
        let res = invoke(&obj.to_string()).unwrap_err();
        assert!(res.starts_with("UNSUPPORTED_CIPHERSUITE"), "got {res}");
    }

    #[test]
    fn own_second_device_is_a_member_and_decrypts() {
        let mut phone = init("user1-phone");
        let mut laptop = init("user1-laptop");
        let mut bob = init("bob");
        let laptop_kp = key_package(&mut laptop);
        let bob_kp = key_package(&mut bob);
        create_group(&mut phone, "own");
        let added = add(&mut phone, "own", &[laptop_kp, bob_kp]);
        let welcome = added["result"]["welcome"].as_str().unwrap().to_string();
        join(&mut laptop, &welcome);
        join(&mut bob, &welcome);
        let from_bob = encrypt(&mut bob, "own", "to both of user1 devices");
        let on_phone = process(&mut phone, "own", &from_bob).unwrap();
        let on_laptop = process(&mut laptop, "own", &from_bob).unwrap();
        assert_eq!(
            unb64(on_phone["result"]["plaintext"].as_str().unwrap()).unwrap(),
            unb64(on_laptop["result"]["plaintext"].as_str().unwrap()).unwrap()
        );
        // Removing the laptop leaf revokes only that own device.
        let members = on_phone["result"]["members"].as_array().unwrap().clone();
        let laptop_leaf = members
            .iter()
            .find(|m| unb64(m["identity"].as_str().unwrap()).unwrap() == b"user1-laptop")
            .unwrap()["leafIndex"]
            .as_u64()
            .unwrap();
        let removed = call(&mut phone, json!({"op":"removeMember","groupId": b64u("own"),"leafIndex": laptop_leaf}));
        let commit = removed["result"]["commit"].as_str().unwrap().to_string();
        assert!(process(&mut bob, "own", &commit).is_ok());
        let m = encrypt(&mut phone, "own", "laptop gone");
        assert!(process(&mut laptop, "own", &m).is_err());
        assert!(process(&mut bob, "own", &m).is_ok());
    }

    #[test]
    fn decrypt_message_helper_roundtrip() {
        let mut alice = init("a");
        let mut bob = init("b");
        let kp = key_package(&mut bob);
        create_group(&mut alice, "g");
        let added = add(&mut alice, "g", &[kp]);
        join(&mut bob, added["result"]["welcome"].as_str().unwrap());
        let msg = encrypt(&mut alice, "g", "helper path");
        let raw_msg = unb64(&msg).unwrap();
        let (pt, new_state) = decrypt_message(&bob, b"g", &raw_msg).unwrap();
        assert_eq!(pt, b"helper path");
        assert_ne!(new_state, bob);
    }
}
