package medchat.android

import uniffi.medchat_core.*

import android.util.Base64
import java.util.LinkedHashMap

// Double Ratchet (экспериментальный, default off): одна сессия на
// chatId + remoteUserId + remoteKeyId. Все операции и cache сериализованы
// одним lock. Mutable state возвращается только как handle с проверкой
// identity: после eviction устаревшая копия не может перезаписать pickle.
class RatchetService {
    companion object {
        private const val MAX_CACHED_SESSIONS = 64
        private val stateLock = Any()

        // Access-order LRU. Eviction удаляет только in-memory копию:
        // каждая запись cache уже сохранена в SecureStore.
        private val cache = object : LinkedHashMap<String, MedRatchetState>(
            MAX_CACHED_SESSIONS, 0.75f, true
        ) {
            override fun removeEldestEntry(
                eldest: MutableMap.MutableEntry<String, MedRatchetState>?
            ): Boolean = size > MAX_CACHED_SESSIONS
        }
    }

    private fun account(chatId: String, remoteUserId: String, remoteKeyId: String): String =
        "ratchet.$chatId.$remoteUserId.$remoteKeyId"

    private fun loadLocked(key: String): MedRatchetState? {
        cache[key]?.let { return it }
        val encoded = SecureStore.get(key, SecureStore.RATCHET_SERVICE)
        if (encoded == null) {
            check(!SecureStore.hasEntry(key, SecureStore.RATCHET_SERVICE)) {
                "ratchet: сохранённая сессия существует, но не может быть прочитана"
            }
            return null
        }
        val blob = try {
            Base64.decode(encoded, Base64.NO_WRAP)
        } catch (e: IllegalArgumentException) {
            throw IllegalStateException("ratchet: повреждён формат сохранённой сессии", e)
        }
        val state = try {
            MedRatchetState.restore(blob)
        } catch (e: Exception) {
            throw IllegalStateException("ratchet: не удалось восстановить сохранённую сессию", e)
        }
        cache[key] = state
        return state
    }

    private fun persistLocked(key: String, state: MedRatchetState) {
        val blob = try {
            state.save()
        } catch (e: Exception) {
            cache.remove(key)
            throw IllegalStateException("ratchet: не удалось сериализовать состояние", e)
        }
        if (!SecureStore.set(
            Base64.encodeToString(blob, Base64.NO_WRAP),
            key,
            SecureStore.RATCHET_SERVICE
        )) {
            cache.remove(key)
            throw IllegalStateException("ratchet: не удалось сохранить состояние в secure storage")
        }
        cache[key] = state
    }

    private fun rollbackLocked(key: String, snapshot: ByteArray) {
        val restored = try {
            MedRatchetState.restore(snapshot)
        } catch (_: Exception) {
            null
        }
        if (restored == null) {
            cache.remove(key)
        } else {
            // SharedPreferences applies changes in memory before commit() can fail.
            SecureStore.set(Base64.encodeToString(snapshot, Base64.NO_WRAP), key, SecureStore.RATCHET_SERVICE)
            cache[key] = restored
        }
    }

    @Synchronized
    fun load(chatId: String, remoteUserId: String, remoteKeyId: String): MedRatchetState? =
        synchronized(stateLock) {
            loadLocked(account(chatId, remoteUserId, remoteKeyId))
        }

    @Synchronized
    fun persist(
        chatId: String,
        remoteUserId: String,
        remoteKeyId: String,
        state: MedRatchetState
    ) = synchronized(stateLock) {
        persistLocked(account(chatId, remoteUserId, remoteKeyId), state)
    }

    @Synchronized
    fun remove(chatId: String, remoteUserId: String, remoteKeyId: String) =
        synchronized(stateLock) {
            val key = account(chatId, remoteUserId, remoteKeyId)
            cache.remove(key)
            check(SecureStore.delete(key, SecureStore.RATCHET_SERVICE)) {
                "ratchet: не удалось удалить сохранённую сессию"
            }
        }

    // Инициализация роли по keyId (меньший — initiator). Состояние
    // привязано и к userId, и к keyId: keyId уникален только внутри аккаунта.
    @Throws(MedCryptoException::class, IllegalArgumentException::class)
    @Synchronized
    fun ensureSession(chatId: String, myPair: E2EKeyPair, remoteKey: ChatKey): MedRatchetState =
        synchronized(stateLock) {
            val key = account(chatId, remoteKey.userId, remoteKey.keyId)
            loadLocked(key)?.let { return@synchronized it }

            val mySecret = decode(myPair.secretKeyB64)
                ?: throw IllegalArgumentException("bad e2e secret key")
            val myPublic = decode(myPair.publicKeyB64)
                ?: throw IllegalArgumentException("bad e2e public key")
            val theirPublic = decode(remoteKey.publicKey)
                ?: throw IllegalArgumentException("bad remote public key")
            val sharedSecret = x25519Dh(mySecret, theirPublic)
            val state = if (myPair.keyId < remoteKey.keyId) {
                MedRatchetState.initInitiator(sharedSecret, theirPublic)
            } else {
                MedRatchetState.initResponder(sharedSecret, myPublic, mySecret)
            }
            persistLocked(key, state)
            state
        }

    @Throws(MedCryptoException::class)
    @Synchronized
    fun encrypt(
        chatId: String,
        remoteUserId: String,
        remoteKeyId: String,
        plaintext: ByteArray,
        state: MedRatchetState
    ): ByteArray = synchronized(stateLock) {
        val key = account(chatId, remoteUserId, remoteKeyId)
        check(cache[key] === state) {
            "ratchet: stale session handle; reload before encrypt"
        }
        val snapshot = try {
            state.save()
        } catch (e: Exception) {
            cache.remove(key)
            throw IllegalStateException("ratchet: не удалось сохранить snapshot перед encrypt", e)
        }
        try {
            val wire = ratchetMessageToWire(state.encrypt(plaintext))
            persistLocked(key, state)
            wire
        } catch (e: Exception) {
            // No ciphertext is returned when crypto or durable persistence fails.
            rollbackLocked(key, snapshot)
            throw e
        }
    }

    @Throws(MedCryptoException::class)
    @Synchronized
    fun decrypt(
        chatId: String,
        remoteUserId: String,
        remoteKeyId: String,
        wire: ByteArray,
        state: MedRatchetState
    ): ByteArray = synchronized(stateLock) {
        val key = account(chatId, remoteUserId, remoteKeyId)
        check(cache[key] === state) {
            "ratchet: stale session handle; reload before decrypt"
        }
        val snapshot = try {
            state.save()
        } catch (e: Exception) {
            cache.remove(key)
            throw IllegalStateException("ratchet: не удалось сохранить snapshot перед decrypt", e)
        }
        try {
            val plaintext = state.decryptWire(wire)
            persistLocked(key, state)
            plaintext
        } catch (e: Exception) {
            // A failed commit must not leave an advanced in-memory state that
            // would reject a retry of the same incoming message as a replay.
            rollbackLocked(key, snapshot)
            throw e
        }
    }

    private fun decode(value: String): ByteArray? =
        try {
            Base64.decode(value, Base64.NO_WRAP)
        } catch (_: IllegalArgumentException) {
            null
        }
}
