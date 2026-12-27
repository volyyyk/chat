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
        private const val ACCOUNT_READY_ENTRY = "account-ready"
        private const val KEY_ID_ENTRY = "key-id"
        private const val PICKLE_KEY_BYTES = 32

        private fun sessionEntry(userId: String, peerKeyId: String) =
            "session.$userId.$peerKeyId"
    }

    private val random = SecureRandom()
    private var account: MedOlmAccount? = null
    private var pickleKeyCache: ByteArray? = null
    private val sessions = HashMap<String, MedOlmSession>()

    // Never replace a damaged/missing key when an account already exists:
    // doing so would silently create a new identity and orphan its sessions.
    private fun pickleKey(): ByteArray {
        pickleKeyCache?.let { return it }
        val stored = SecureStore.get(PICKLE_KEY_ENTRY, OLM_SERVICE)
        check(stored != null || !SecureStore.hasEntry(PICKLE_KEY_ENTRY, OLM_SERVICE)) {
            "olm: ключ pickle сохранён, но не может быть прочитан"
        }
        val key = if (stored != null) {
            val decoded = try {
                Base64.decode(stored, Base64.NO_WRAP)
            } catch (e: IllegalArgumentException) {
                throw IllegalStateException("olm: повреждён ключ pickle")
            }
            check(decoded.size == PICKLE_KEY_BYTES) { "olm: неверный размер ключа pickle" }
            decoded
        } else {
            check(
                !SecureStore.hasEntry(ACCOUNT_ENTRY, OLM_SERVICE) &&
                    !SecureStore.hasEntry(ACCOUNT_READY_ENTRY, OLM_SERVICE)
            ) { "olm: ключ pickle отсутствует; восстановление аккаунта остановлено" }
            ByteArray(PICKLE_KEY_BYTES).also { fresh ->
                random.nextBytes(fresh)
                check(SecureStore.set(
                    Base64.encodeToString(fresh, Base64.NO_WRAP),
                    PICKLE_KEY_ENTRY,
                    OLM_SERVICE
                )) { "olm: не удалось сохранить ключ pickle" }
            }
        }
        pickleKeyCache = key
        return key
    }

    private fun persistAccount(acc: MedOlmAccount) {
        val pickle = try {
            acc.pickle(pickleKey())
        } catch (e: Exception) {
            account = null
            throw IllegalStateException("olm: не удалось сериализовать аккаунт", e)
        }
        val values = mapOf(
            ACCOUNT_ENTRY to pickle,
            ACCOUNT_READY_ENTRY to "1"
        )
        if (!SecureStore.setAll(values, OLM_SERVICE)) {
            // acc may already have consumed an OTK or generated new OTKs.
            // Drop the mutated instance so the next call reloads last commit.
            account = null
            throw IllegalStateException("olm: не удалось атомарно сохранить аккаунт")
        }
    }

    // Damaged state fails closed. It must never silently mint a replacement
    // identity, which would make existing peer sessions undecryptable.
    @Synchronized
    fun ensureAccount(): MedOlmAccount {
        account?.let { return it }
        val stored = SecureStore.get(ACCOUNT_ENTRY, OLM_SERVICE)
        check(stored != null || !SecureStore.hasEntry(ACCOUNT_ENTRY, OLM_SERVICE)) {
            "olm: сохранённый аккаунт существует, но не может быть прочитан"
        }
        val ready = SecureStore.get(ACCOUNT_READY_ENTRY, OLM_SERVICE)
        check(ready != null || !SecureStore.hasEntry(ACCOUNT_READY_ENTRY, OLM_SERVICE)) {
            "olm: маркер аккаунта существует, но не может быть прочитан"
        }
        if (stored == null) {
            // An orphaned pickle key, keyId, or session means an Olm account
            // existed (or initialization was interrupted). Do not mint a new
            // identity under the same device keyId after partial data loss.
            check(!SecureStore.hasAnyEntries(OLM_SERVICE)) {
                "olm: найдено неполное сохранённое состояние; автоматическое создание новой identity запрещено"
            }
        }
        val acc = if (stored != null) {
            try {
                MedOlmAccount.fromPickle(stored, pickleKey())
            } catch (e: Exception) {
                throw IllegalStateException("olm: не удалось восстановить аккаунт из secure storage", e)
            }
        } else {
            check(ready == null) {
                "olm: маркер аккаунта повреждён; автоматическое создание запрещено"
            }
            MedOlmAccount().also { persistAccount(it) }
        }
        // Also migrates older installations to the explicit ready marker.
        if (stored != null && ready != "1") {
            persistAccount(acc)
        }
        account = acc
        return acc
    }

    @Synchronized
    fun identityKey(): ByteArray = ensureAccount().identityKey()

    // keyId устройства (реестр UserKey), стабильный между запусками.
    @Synchronized
    fun keyId(): String {
        ensureAccount()
        SecureStore.get(KEY_ID_ENTRY, OLM_SERVICE)?.let { existing ->
            check(Regex("^olm-[0-9a-f]{24}$").matches(existing)) {
                "olm: повреждён keyId устройства"
            }
            return existing
        }
        check(!SecureStore.hasEntry(KEY_ID_ENTRY, OLM_SERVICE)) {
            "olm: keyId существует, но не может быть прочитан"
        }
        val raw = ByteArray(12)
        random.nextBytes(raw)
        val id = "olm-" + raw.joinToString("") { "%02x".format(it) }
        check(SecureStore.set(id, KEY_ID_ENTRY, OLM_SERVICE)) { "olm: не удалось сохранить keyId" }
        return id
    }

    // n одноразовых ключей (n*32 байта) для публикации на сервер.
    @Synchronized
    fun publishOneTimeKeys(n: Int): ByteArray {
        require(n in 1..100) { "olm: количество OTK должно быть от 1 до 100" }
        val acc = ensureAccount()
        val keys = acc.publishOneTimeKeys(n.toUInt())
        persistAccount(acc)
        return keys
    }

    private fun persistSession(userId: String, peerKeyId: String, session: MedOlmSession) {
        val entry = sessionEntry(userId, peerKeyId)
        val pickle = try {
            session.pickle(pickleKey())
        } catch (e: Exception) {
            sessions.remove(entry)
            throw IllegalStateException("olm: не удалось сериализовать сессию", e)
        }
        val saved = SecureStore.set(pickle, entry, OLM_SERVICE)
        if (!saved) {
            // session has been mutated by encrypt/decrypt; discard it and
            // reload the last durable pickle on the next operation.
            sessions.remove(entry)
            throw IllegalStateException("olm: не удалось сохранить сессию")
        }
        sessions[entry] = session
    }

    private fun loadSession(userId: String, peerKeyId: String): MedOlmSession? {
        val entry = sessionEntry(userId, peerKeyId)
        sessions[entry]?.let { return it }
        val pickle = SecureStore.get(entry, OLM_SERVICE)
        if (pickle == null) {
            check(!SecureStore.hasEntry(entry, OLM_SERVICE)) {
                "olm: сохранённая сессия существует, но не может быть прочитана"
            }
            return null
        }
        val session = try {
            MedOlmSession.fromPickle(pickle, pickleKey())
        } catch (e: Exception) {
            throw IllegalStateException("olm: не удалось восстановить сессию из secure storage", e)
        }
        sessions[entry] = session
        return session
    }

    // Исходящая сессия: identity и OTK собеседника из olm-claim.
    @Synchronized
    fun openOutbound(userId: String, peerKeyId: String, theirIdentity: ByteArray, theirOtk: ByteArray) {
        persistSession(userId, peerKeyId, ensureAccount().openOutbound(theirIdentity, theirOtk))
    }

    @Synchronized
    fun hasSession(userId: String, peerKeyId: String): Boolean =
        loadSession(userId, peerKeyId) != null

    // Конверт olm-v1 для одного получателя; null, если сессии нет.
    // TODO: бокс «себе» (secretbox ключом истории устройства) не реализован.
    @Synchronized
    fun encryptFor(userId: String, peerKeyId: String, plaintext: ByteArray): JSONObject? {
        val session = loadSession(userId, peerKeyId) ?: return null
        val senderKeyId = keyId()
        val msg = session.encrypt(plaintext)
        persistSession(userId, peerKeyId, session)
        return composeOlmEnvelope(userId, senderKeyId, msg)
    }

    // Шифрование в существующую сессию без сборки конверта: нужно, когда
    // конверт совмещает боксы нескольких получателей (OlmChat).
    @Synchronized
    fun encryptMessageFor(userId: String, peerKeyId: String, plaintext: ByteArray): MedOlmMessage? {
        val session = loadSession(userId, peerKeyId) ?: return null
        val msg = session.encrypt(plaintext)
        persistSession(userId, peerKeyId, session)
        return msg
    }

    // type 0 (pre-key): OTK consumption and session pickle are one durable
    // commit. A crash can no longer persist one without the other.
    @Synchronized
    fun decryptFrom(
        userId: String,
        peerKeyId: String,
        type: Int,
        bytes: ByteArray,
        peerIdentity: ByteArray? = null
    ): ByteArray {
        require(type == 0 || type == 1) { "olm: неизвестный тип сообщения" }
        if (type == 0) {
            val identity = requireNotNull(peerIdentity) { "olm: для pre-key нужен identity отправителя" }
            val acc = ensureAccount()
            val inbound = acc.acceptInbound(identity, 0u, bytes)
            val entry = sessionEntry(userId, peerKeyId)
            val values = try {
                mapOf(
                    ACCOUNT_ENTRY to acc.pickle(pickleKey()),
                    ACCOUNT_READY_ENTRY to "1",
                    entry to inbound.session.pickle(pickleKey())
                )
            } catch (e: Exception) {
                account = null
                sessions.remove(entry)
                throw IllegalStateException("olm: не удалось сериализовать входящую сессию", e)
            }
            if (!SecureStore.setAll(values, OLM_SERVICE)) {
                account = null
                sessions.remove(entry)
                throw IllegalStateException("olm: не удалось атомарно сохранить входящую сессию и расход OTK")
            }
            account = acc
            sessions[entry] = inbound.session
            return inbound.plaintext
        }
        val session = checkNotNull(loadSession(userId, peerKeyId)) { "olm: нет сессии" }
        val plaintext = session.decrypt(type.toUInt(), bytes)
        persistSession(userId, peerKeyId, session)
        return plaintext
    }

    private fun composeOlmEnvelope(userId: String, senderKeyId: String, msg: MedOlmMessage): JSONObject =
        JSONObject()
            .put("v", 1)
            .put("alg", "olm-v1")
            .put("from", senderKeyId)
            .put("boxes", JSONObject().put(userId, Base64.encodeToString(msg.bytes, Base64.NO_WRAP)))
            .put("types", JSONObject().put(userId, msg.messageType.toInt()))
}
