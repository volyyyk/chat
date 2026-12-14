//! MLS group prototype (RFC 9420) on OpenMLS.
//!
//! Status: PROTOTYPE behind the `mls-prototype` feature. It is not wired to the
//! server or the clients yet, and OpenMLS is at 0.10.0-rc.2 — do not ship this
//! as the production group protocol before an external audit.
//!
//! What it proves, on real OpenMLS state machines (no stubs):
//!   * a two-member group is created from a KeyPackage and a Welcome;
//!   * application messages encrypt and decrypt in both directions;
//!   * removing a member advances the epoch, after which the removed member
//!     cannot decrypt new traffic (forward secrecy for group membership).
//!
//! Ciphersuite: MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519 — the same
//! X25519/Ed25519 primitives the 1:1 protocol uses, so device identities can be
//! shared between the two protocols later.

use openmls::prelude::tls_codec::Deserialize;
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;

const CIPHERSUITE: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;

/// One device taking part in an MLS group: its credential, signing key and,
/// once it joins or creates a group, the group state itself.
pub struct MlsMember {
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    credential: CredentialWithKey,
    group: Option<MlsGroup>,
}

impl MlsMember {
    /// Create a device identity. `identity` is the device keyId; it is bound
    /// into the credential, so a swapped key is visible to the other members.
    pub fn new(identity: &[u8]) -> Result<Self, String> {
        let provider = OpenMlsRustCrypto::default();
        let signer = SignatureKeyPair::new(CIPHERSUITE.signature_algorithm())
            .map_err(|e| format!("signature key: {e:?}"))?;
        signer
            .store(provider.storage())
            .map_err(|e| format!("store signing key: {e:?}"))?;
        let credential = CredentialWithKey {
            credential: BasicCredential::new(identity.to_vec()).into(),
            signature_key: signer.to_public_vec().into(),
        };
        Ok(Self {
            provider,
            signer,
            credential,
            group: None,
        })
    }

    /// Public key package other members need to add this device.
    pub fn key_package(&self) -> Result<KeyPackageBundle, String> {
        KeyPackage::builder()
            .build(
                CIPHERSUITE,
                &self.provider,
                &self.signer,
                self.credential.clone(),
            )
            .map_err(|e| format!("key package: {e:?}"))
    }

    fn create_config() -> MlsGroupCreateConfig {
        MlsGroupCreateConfig::builder()
            .ciphersuite(CIPHERSUITE)
            .use_ratchet_tree_extension(true)
            .build()
    }

    fn join_config() -> MlsGroupJoinConfig {
        MlsGroupJoinConfig::builder()
            .use_ratchet_tree_extension(true)
            .build()
    }

    /// Start a new group. The group id is chosen by the creator.
    pub fn create_group(&mut self, group_id: &[u8]) -> Result<(), String> {
        let group = MlsGroup::new_with_group_id(
            &self.provider,
            &self.signer,
            &Self::create_config(),
            GroupId::from_slice(group_id),
            self.credential.clone(),
        )
        .map_err(|e| format!("create group: {e:?}"))?;
        self.group = Some(group);
        Ok(())
    }

    /// Add devices by their KeyPackages. Returns the commit message every
    /// existing member must process and the Welcome for the new members.
    pub fn add_members(
        &mut self,
        key_packages: &[KeyPackage],
    ) -> Result<(MlsMessageOut, MlsMessageOut), String> {
        let group = self.group.as_mut().ok_or("not in a group")?;
        let (commit, welcome, _group_info) = group
            .add_members(&self.provider, &self.signer, key_packages)
            .map_err(|e| format!("add members: {e:?}"))?;
        group
            .merge_pending_commit(&self.provider)
            .map_err(|e| format!("merge commit: {e:?}"))?;
        Ok((commit, welcome))
    }

    /// Join from a Welcome produced by `add_members`.
    pub fn join_from_welcome(&mut self, welcome: MlsMessageIn) -> Result<(), String> {
        let welcome = match welcome.extract() {
            MlsMessageBodyIn::Welcome(welcome) => welcome,
            _ => return Err("message is not a Welcome".to_string()),
        };
        let staged = StagedWelcome::new_from_welcome(
            &self.provider,
            &Self::join_config(),
            welcome,
            None,
        )
        .map_err(|e| format!("stage welcome: {e:?}"))?;
        let group = staged
            .into_group(&self.provider)
            .map_err(|e| format!("join group: {e:?}"))?;
        self.group = Some(group);
        Ok(())
    }

    /// Encrypt an application message; the bytes are what the relay stores.
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let group = self.group.as_mut().ok_or("not in a group")?;
        group
            .create_message(&self.provider, &self.signer, plaintext)
            .map_err(|e| format!("create message: {e:?}"))?
            .to_bytes()
            .map_err(|e| format!("serialize message: {e:?}"))
    }

    /// Decrypt an application message. Commits and proposals are processed
    /// too, but only application payloads are returned.
    pub fn decrypt(&mut self, bytes: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let message = MlsMessageIn::tls_deserialize_exact(bytes)
            .map_err(|e| format!("parse message: {e:?}"))?;
        let protocol_message = message
            .try_into_protocol_message()
            .map_err(|e| format!("not a protocol message: {e:?}"))?;
        let group = self.group.as_mut().ok_or("not in a group")?;
        let processed = group
            .process_message(&self.provider, protocol_message)
            .map_err(|e| format!("process message: {e:?}"))?;
        match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(app) => Ok(Some(app.into_bytes())),
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                group
                    .merge_staged_commit(&self.provider, *staged)
                    .map_err(|e| format!("merge staged commit: {e:?}"))?;
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    /// Remove the member at `leaf_index` (an admin action) and merge the commit.
    pub fn remove_member(&mut self, leaf_index: LeafNodeIndex) -> Result<MlsMessageOut, String> {
        let group = self.group.as_mut().ok_or("not in a group")?;
        let (commit, _welcome, _group_info) = group
            .remove_members(&self.provider, &self.signer, &[leaf_index])
            .map_err(|e| format!("remove member: {e:?}"))?;
        group
            .merge_pending_commit(&self.provider)
            .map_err(|e| format!("merge commit: {e:?}"))?;
        Ok(commit)
    }

    /// Number of members in the current epoch.
    pub fn member_count(&self) -> usize {
        self.group.as_ref().map(|g| g.members().count()).unwrap_or(0)
    }

    /// Epoch authenticator: all members of one epoch derive the same value, so
    /// a mismatch proves the group states diverged.
    pub fn epoch_authenticator(&self) -> Option<Vec<u8>> {
        self.group
            .as_ref()
            .map(|g| g.epoch_authenticator().as_slice().to_vec())
    }

    /// Own leaf index in the group.
    pub fn own_index(&self) -> Option<LeafNodeIndex> {
        self.group.as_ref().map(|g| g.own_leaf_index())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn welcome_from(message: MlsMessageOut) -> MlsMessageIn {
        MlsMessageIn::tls_deserialize_exact(message.to_bytes().expect("serialize welcome"))
            .expect("parse welcome")
    }

    #[test]
    fn two_member_group_roundtrip_and_removal() {
        let mut alice = MlsMember::new(b"alice-device-1").expect("alice");
        let mut bob = MlsMember::new(b"bob-device-1").expect("bob");

        alice.create_group(b"group-1").expect("create group");
        let bob_kp = bob.key_package().expect("bob key package");
        let (_commit, welcome) = alice
            .add_members(&[bob_kp.key_package().clone()])
            .expect("add bob");
        bob.join_from_welcome(welcome_from(welcome)).expect("bob joins");

        assert_eq!(alice.member_count(), 2);
        assert_eq!(bob.member_count(), 2);
        assert_eq!(
            alice.epoch_authenticator(),
            bob.epoch_authenticator(),
            "both members of one epoch must derive the same authenticator"
        );

        // Alice -> Bob
        let ciphertext = alice.encrypt(b"hi bob").expect("alice encrypts");
        let plaintext = bob.decrypt(&ciphertext).expect("bob decrypts");
        assert_eq!(plaintext.as_deref(), Some(&b"hi bob"[..]));

        // Bob -> Alice
        let reply = bob.encrypt(b"hi alice").expect("bob encrypts");
        let read = alice.decrypt(&reply).expect("alice decrypts");
        assert_eq!(read.as_deref(), Some(&b"hi alice"[..]));

        // Alice removes Bob; the commit itself is not an application message.
        let bob_index = bob.own_index().expect("bob index");
        let removal = alice.remove_member(bob_index).expect("remove bob");
        assert_eq!(alice.member_count(), 1);
        let processed = bob
            .decrypt(&removal.to_bytes().expect("serialize removal"))
            .expect("bob processes the removal");
        assert_eq!(processed, None);

        // After the epoch change Bob cannot read new traffic.
        let after_removal = alice.encrypt(b"only alice").expect("alice encrypts again");
        assert!(
            bob.decrypt(&after_removal).is_err(),
            "a removed member must not decrypt messages from the new epoch"
        );
    }
}
