package medchat.android

import uniffi.medchat_core.*

import android.util.Base64

// Double Ratchet (forward secrecy, этап 7 ROADMAP_NATIVE): сессия одной
// стороны диалога живёт в ядре (MedRatchetState, Mutex внутри),
// wire-формат сообщения header (40) || nonce (12) || ciphertext
// (+16 тег GCM). Склейка с MedchatApp — зеркало desktop
// ratchet_encrypt/ratchet_decrypt и iOS RatchetService: сессия на
// каждый ключ собеседника, аккаунт ratchet.<chatId>.<remoteKeyId>;
// ss = x25519Dh(мой identity-секрет, их identity-публичный) — ключи
// реестра UserKey (X3DH-lite без prekeys), роль детерминирована
// сравнением keyId: лексикографически меньший keyId — инициатор
// (обе стороны сходятся к ролям без рукопожатия). Отвечающая сторона
// не пишет первой (NotInitialized) — MedchatApp честно фолбэчит на
// обычный E2E-конверт. blob от save() содержит СЕКРЕТЫ (root key,
// цепочки, приватный ratchet-ключ): только Android Keystore
// (SecureStore, сервис medchat.ratchet — шифротекст под мастер-ключом
// AndroidKeyStore), никогда shared_prefs-plaintext / файлы / сервер
// (INTEGRATION_BINDINGS §1).
class RatchetService {

    // Аккаунт сессии: отдельная сессия на каждый ключ собеседника —
    // смена устройства/ключа не ломает прежние состояния (зеркало desktop).
    private fun account(chatId: String, remoteKeyId: String): String =
        "ratchet." + chatId + "." + remoteKeyId

    @Synchronized
    fun load(chatId: String, remoteKeyId: String): MedRatchetState? {
        synchronized(stateLock) {
            val key = account(chatId, remoteKeyId)
            cache[key]?.let { return it }
            val b64 = SecureStore.get(key, SecureStore.RATCHET_SERVICE)
            if (b64 == null) {
                check(!SecureStore.hasEntry(key, SecureStore.RATCHET_SERVICE)) {
                    "ratchet: сохранённая сессия существует, но не может быть прочитана"
                }
                return null
            }
            val blob = try {
                Base64.decode(b64, Base64.NO_WRAP)
            } catch (e: IllegalArgumentException) {
                throw IllegalStateException("ratchet: повреждён формат сохранённой сессии", e)
            }
            val state = try {
                MedRatchetState.restore(blob)
            } catch (e: Exception) {
                throw IllegalStateException("ratchet: не удалось восстановить сохранённую сессию", e)
            }
            cacheState(key, state)
            return state
        
        }
    }

    @Synchronized
    fun persist(chatId: String, remoteKeyId: String, state: MedRatchetState) {
        synchronized(stateLock) {
            val key = account(chatId, remoteKeyId)
            val blob = try {
                state.save()
            } catch (e: Exception) {
                cache.remove(key)
                throw IllegalStateException("ratchet: не удалось сериализовать состояние", e)
            }
            val saved = SecureStore.set(
                Base64.encodeToString(blob, Base64.NO_WRAP),
                key,
                SecureStore.RATCHET_SERVICE)
            if (!saved) {
                cache.remove(key)
                throw IllegalStateException("ratchet: не удалось сохранить состояние в secure storage")
            }
            cacheState(key, state)
        
        }
    }

    @Synchronized
    fun remove(chatId: String, remoteKeyId: String) {
        synchronized(stateLock) {
            val key = account(chatId, remoteKeyId)
            cache.remove(key)
            check(SecureStore.delete(key, SecureStore.RATCHET_SERVICE)) {
                "ratchet: не удалось удалить сохранённую сессию"
            }
        
        }
    }

    // Сессия с собеседником: существующая из Keystore или ленивая
    // инициализация (роль по keyId; ss одинаковый у обеих сторон).
    @Throws(MedCryptoException::class, IllegalArgumentException::class)
    @Synchronized
    fun ensureSession(chatId: String, myPair: E2EKeyPair, remoteKey: ChatKey): MedRatchetState {
        synchronized(stateLock) {
            load(chatId, remoteKey.keyId)?.let { return it }
            val mySecret = decode(myPair.secretKeyB64)
                ?: throw IllegalArgumentException("bad e2e secret key")
            val myPublic = decode(myPair.publicKeyB64)
                ?: throw IllegalArgumentException("bad e2e public key")
            val theirPublic = decode(remoteKey.publicKey)
                ?: throw IllegalArgumentException("bad remote public key")
            val ss = x25519Dh(mySecret, theirPublic)
            val state = if (myPair.keyId < remoteKey.keyId) {
                MedRatchetState.initInitiator(ss, theirPublic)
            } else {
                MedRatchetState.initResponder(ss, myPublic, mySecret)
            }
            persist(chatId, remoteKey.keyId, state)
            return state
        
        }
    }

    // Исходящее: шифруем текущим состоянием, персистим, отдаём wire.
    @Throws(MedCryptoException::class)
    @Synchronized
    fun encrypt(chatId: String, remoteKeyId: String, plaintext: ByteArray, state: MedRatchetState): ByteArray {
        synchronized(stateLock) {
            val key = account(chatId, remoteKeyId)
            check(cache[key] === state) {
                "ratchet: stale session handle; reload before encrypt"
            }
            val wire = ratchetMessageToWire(state.encrypt(plaintext))
            persist(chatId, remoteKeyId, state)
            return wire
        
        }
    }

    // Входящее: расшифровка wire текущим состоянием, персистим после успеха.
    @Throws(MedCryptoException::class)
    @Synchronized
    fun decrypt(chatId: String, remoteKeyId: String, wire: ByteArray, state: MedRatchetState): ByteArray {
        synchronized(stateLock) {
            val key = account(chatId, remoteKeyId)
            check(cache[key] === state) {
                "ratchet: stale session handle; reload before decrypt"
            }
            val plain = state.decryptWire(wire)
            persist(chatId, remoteKeyId, state)
            return plain
        
        }
    }

    private fun decode(value: String): ByteArray? {
        return try {
            Base64.decode(value, Base64.NO_WRAP)
        } catch (e: IllegalArgumentException) {
            null
        }
    }
    companion object {
        // RatchetService instances are created per UI path (outgoing state is
        // remembered, incoming decrypt creates a fresh instance). A shared lock
        // and cache are required so those instances cannot advance stale copies.
        private val stateLock = Any()
        private const val MAX_CACHED_SESSIONS = 64
        private val cache = HashMap<String, MedRatchetState>()

        private fun cacheState(key: String, state: MedRatchetState) {
            if (!cache.containsKey(key) && cache.size >= MAX_CACHED_SESSIONS) {
                // Every cached value was persisted before insertion. Eviction
                // only drops memory; the next load restores the durable pickle.
                cache.clear()
            }
            cache[key] = state
        }
    }
}