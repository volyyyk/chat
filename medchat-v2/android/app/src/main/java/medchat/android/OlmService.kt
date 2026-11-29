package medchat.android

import uniffi.medchat_core.*

import android.util.Base64
import java.security.SecureRandom
import org.json.JSONObject

// Olm (vodozemac) для E2E, протокол olm-v1 (web/src/services/olmCrypto.js,
// docs/E2E_PROTOCOL.md). Конверт: {v:1, alg:"olm-v1", from:keyId,
// boxes:{userId:b64}, types:{userId:0|1}}.
// Хранение (SecureStore, сервис OLM_SERVICE; секреты в лог не пишутся):
//   "pickle-key"                   — случайный 32-байтный ключ pickle устройства
//                                    (base64), отдельная запись от pickle;
//   "account"                      — pickle аккаунта как есть;
//   "key-id"                       — keyId устройства ("olm-" + 24 hex);
//   "session.<userId>.<peerKeyId>" — pickle сессии как есть.
// Pickle уже зашифрован vodozemac ключом pickle-key: повторно не кодируется.
class OlmService {
    companion object {
        const val OLM_SERVICE = "medchat.olm"
        private const val PICKLE_KEY_ENTRY = "pickle-key"
        private const val ACCOUNT_ENTRY = "account"
        private const val KEY_ID_ENTRY = "key-id"
        private const val PICKLE_KEY_BYTES = 32

        private fun sessionEntry(userId: String, peerKeyId: String) =
            "session.$userId.$peerKeyId"
    }

    private val random = SecureRandom()
    private var account: MedOlmAccount? = null
    private var pickleKeyCache: ByteArray? = null
    private val sessions = HashMap<String, MedOlmSession>()

    private fun pickleKey(): ByteArray {
        pickleKeyCache?.let { return it }
        val existing = SecureStore.get(PICKLE_KEY_ENTRY, OLM_SERVICE)?.let {
            try {
                Base64.decode(it, Base64.NO_WRAP)
            } catch (e: IllegalArgumentException) {
                null
            }
        }?.takeIf { it.size == PICKLE_KEY_BYTES }
        val key = existing ?: ByteArray(PICKLE_KEY_BYTES).also { fresh ->
            random.nextBytes(fresh)
            check(SecureStore.set(Base64.encodeToString(fresh, Base64.NO_WRAP), PICKLE_KEY_ENTRY, OLM_SERVICE)) {
                "olm: не удалось сохранить ключ pickle"
            }
        }
        pickleKeyCache = key
        return key
    }

    private fun persistAccount(acc: MedOlmAccount) {
        check(SecureStore.set(acc.pickle(pickleKey()), ACCOUNT_ENTRY, OLM_SERVICE)) {
            "olm: не удалось сохранить аккаунт"
        }
    }

    // Загружает аккаунт из pickle либо создаёт новый (и сохраняет).
    fun ensureAccount(): MedOlmAccount {
        account?.let { return it }
        val loaded = SecureStore.get(ACCOUNT_ENTRY, OLM_SERVICE)?.let {
            try {
                MedOlmAccount.fromPickle(it, pickleKey())
            } catch (e: MedOlmException) {
                null
            }
        }
        val acc = loaded ?: MedOlmAccount().also { persistAccount(it) }
        account = acc
        return acc
    }

    fun identityKey(): ByteArray = ensureAccount().identityKey()

    // keyId устройства (реестр UserKey), стабильный между запусками.
    fun keyId(): String {
        SecureStore.get(KEY_ID_ENTRY, OLM_SERVICE)?.let { return it }
        val raw = ByteArray(12)
        random.nextBytes(raw)
        val id = "olm-" + raw.joinToString("") { "%02x".format(it) }
        check(SecureStore.set(id, KEY_ID_ENTRY, OLM_SERVICE)) { "olm: не удалось сохранить keyId" }
        return id
    }

    // n одноразовых ключей (n*32 байта) для публикации на сервер.
    fun publishOneTimeKeys(n: Int): ByteArray {
        val acc = ensureAccount()
        val keys = acc.publishOneTimeKeys(n.toUInt())
        persistAccount(acc)
        return keys
    }

    private fun persistSession(userId: String, peerKeyId: String, session: MedOlmSession) {
        val entry = sessionEntry(userId, peerKeyId)
        sessions[entry] = session
        check(SecureStore.set(session.pickle(pickleKey()), entry, OLM_SERVICE)) {
            "olm: не удалось сохранить сессию"
        }
    }

    private fun loadSession(userId: String, peerKeyId: String): MedOlmSession? {
        val entry = sessionEntry(userId, peerKeyId)
        sessions[entry]?.let { return it }
        val pickle = SecureStore.get(entry, OLM_SERVICE) ?: return null
        val session = try {
            MedOlmSession.fromPickle(pickle, pickleKey())
        } catch (e: MedOlmException) {
            return null
        }
        sessions[entry] = session
        return session
    }

    // Исходящая сессия: identity и OTK собеседника из olm-claim.
    fun openOutbound(userId: String, peerKeyId: String, theirIdentity: ByteArray, theirOtk: ByteArray) {
        persistSession(userId, peerKeyId, ensureAccount().openOutbound(theirIdentity, theirOtk))
    }

    fun hasSession(userId: String, peerKeyId: String): Boolean =
        loadSession(userId, peerKeyId) != null

    // Конверт olm-v1 для одного получателя; null, если сессии нет.
    // TODO: бокс «себе» (secretbox ключом истории устройства) не реализован.
    fun encryptFor(userId: String, peerKeyId: String, plaintext: ByteArray): JSONObject? {
        val session = loadSession(userId, peerKeyId) ?: return null
        val msg = session.encrypt(plaintext)
        persistSession(userId, peerKeyId, session)
        return composeOlmEnvelope(userId, msg)
    }

    // type 0 (pre-key): создаёт входящую сессию через acceptInbound, нужен
    // identity-ключ отправителя (peerIdentity); type 1: существующая сессия.
    fun decryptFrom(
        userId: String,
        peerKeyId: String,
        type: Int,
        bytes: ByteArray,
        peerIdentity: ByteArray? = null
    ): ByteArray {
        if (type == 0) {
            val identity = requireNotNull(peerIdentity) { "olm: для pre-key нужен identity отправителя" }
            val acc = ensureAccount()
            val inbound = acc.acceptInbound(identity, 0u, bytes)
            persistAccount(acc) // одноразовый ключ израсходован
            persistSession(userId, peerKeyId, inbound.session)
            return inbound.plaintext
        }
        val session = checkNotNull(loadSession(userId, peerKeyId)) { "olm: нет сессии" }
        val plaintext = session.decrypt(type.toUInt(), bytes)
        persistSession(userId, peerKeyId, session)
        return plaintext
    }

    private fun composeOlmEnvelope(userId: String, msg: MedOlmMessage): JSONObject =
        JSONObject()
            .put("v", 1)
            .put("alg", "olm-v1")
            .put("from", keyId())
            .put("boxes", JSONObject().put(userId, Base64.encodeToString(msg.bytes, Base64.NO_WRAP)))
            .put("types", JSONObject().put(userId, msg.messageType.toInt()))
}
