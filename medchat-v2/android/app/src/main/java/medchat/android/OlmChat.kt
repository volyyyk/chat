package medchat.android

import uniffi.medchat_core.MedCryptoException
import uniffi.medchat_core.MedSealedMessage
import uniffi.medchat_core.openSealed
import uniffi.medchat_core.sealForRecipients

import android.util.Base64
import java.security.SecureRandom
import org.json.JSONArray
import org.json.JSONObject

data class OlmKey(
    val userId: String,
    val keyId: String,
    val publicKey: String)

data class OlmClaim(
    val identityKey: String,
    val oneTimeKey: String)

// Прикладной слой olm-v1 для Android (зеркало web/src/services/olmCrypto.js):
// публикация устройства (identity + OTK), выбор алгоритма чата, claim OTK
// у сервера, сборка конверта { v:1, alg:"olm-v1", from, boxes, types } и
// расшифровка. Бокс «себе» — sealed-конверт на собственный x25519-ключ
// устройства (ядро не экспортирует secretbox web-клиента).
object OlmChat {
    const val ALG = "olm-v1"
    private const val SVC = OlmService.OLM_SERVICE
    private const val CACHE_SVC = "medchat.olmcache"
    private const val E_PUBLISHED = "published-key-id"
    private const val E_PENDING = "otk-pending"
    private const val E_SEEDED = "otk-seeded"
    private const val E_AVAILABLE = "otk-available"
    private const val E_CLAIMS = "claims-pending"
    private const val OTK_BATCH = 50
    private const val OTK_LOW = 20
    private const val OTK_BYTES = 32

    private val olm = OlmService()
    private val random = SecureRandom()

    fun isOlmEnvelope(raw: JSONObject?): Boolean =
        raw != null && raw.optInt("v", 0) == 1 && raw.optString("alg") == ALG

    // --- публикация устройства ---

    // Идемпотентно: создаёт OLM-аккаунт, при первом запуске или при нехватке
    // OTK генерирует и загружает новую пачку. Сетевые сбои не роняют вход:
    // pending OTK хранятся до успешной загрузки.
    @Synchronized
    fun ensurePublished(service: ApiService): Boolean {
        return try {
            val keyId = olm.keyId()
            val identity = b64(olm.identityKey())
            var pending = loadPendingOtk()
            if (pending.length() == 0 && SecureStore.get(E_SEEDED, SVC) == null) {
                pending = splitOtk(olm.publishOneTimeKeys(OTK_BATCH))
                savePendingOtk(pending)
                SecureStore.set("1", E_SEEDED, SVC)
            }
            var available = SecureStore.get(E_AVAILABLE, SVC)?.toIntOrNull() ?: 0
            if (pending.length() > 0) {
                service.registerOlmKey(keyId, identity, pendingStrings(pending))
                SecureStore.set("[]", E_PENDING, SVC)
                available = service.olmOtkCount(keyId)
                SecureStore.set(available.toString(), E_AVAILABLE, SVC)
                SecureStore.set(keyId, E_PUBLISHED, SVC)
                ApiLog.record("OLM device published keyId=" + keyId.take(12) + " otk=" + available)
            } else if (available < OTK_LOW) {
                val fresh = splitOtk(olm.publishOneTimeKeys(OTK_BATCH))
                savePendingOtk(fresh)
                service.registerOlmKey(keyId, identity, pendingStrings(fresh))
                SecureStore.set("[]", E_PENDING, SVC)
                available = service.olmOtkCount(keyId)
                SecureStore.set(available.toString(), E_AVAILABLE, SVC)
                ApiLog.record("OLM device replenished keyId=" + keyId.take(12) + " otk=" + available)
            }
            true
        } catch (e: Exception) {
            ApiLog.record("OLM publish FAILED " + e.javaClass.simpleName)
            false
        }
    }

    private fun splitOtk(raw: ByteArray): JSONArray {
        val arr = JSONArray()
        var offset = 0
        while (offset + OTK_BYTES <= raw.size) {
            arr.put(b64(raw.copyOfRange(offset, offset + OTK_BYTES)))
            offset += OTK_BYTES
        }
        return arr
    }

    private fun loadPendingOtk(): JSONArray {
        val raw = SecureStore.get(E_PENDING, SVC) ?: return JSONArray()
        return try {
            JSONArray(raw)
        } catch (e: Exception) {
            JSONArray()
        }
    }

    private fun savePendingOtk(arr: JSONArray) {
        SecureStore.set(arr.toString(), E_PENDING, SVC)
    }

    private fun pendingStrings(arr: JSONArray): List<String> =
        (0 until arr.length()).map { arr.getString(it) }

    // --- выбор алгоритма ---

    // 'olm-v1' только если у каждого участника есть активный olm-ключ и все
    // остальные его ключи принадлежат тому же устройству (как chooseAlg в web).
    fun chooseOlm(allKeys: List<ChatKey>, participants: List<String>): Boolean {
        if (allKeys.isEmpty() || participants.isEmpty()) return false
        val byUser = allKeys.groupBy { it.userId }
        fun olmOnlyDevice(list: List<ChatKey>?): Boolean {
            if (list == null) return false
            val olmKeys = list.filter { it.algorithm == ALG }
            if (olmKeys.isEmpty()) return false
            val device = olmKeys.last().deviceName
            if (device.isEmpty()) return list.all { it.algorithm == ALG }
            return list.all { it.algorithm == ALG || it.deviceName == device }
        }
        if (!participants.all { olmOnlyDevice(byUser[it]) }) return false
        return true
    }

    // --- отправка ---

    // Конверт olm-v1 или null, если OLM недоступен (тогда отправка идёт
    // существующим путём x25519-box).
    @Synchronized
    fun tryBuildEnvelope(
        service: ApiService,
        chatId: String,
        myUserId: String,
        participants: List<String>,
        allKeys: List<ChatKey>,
        plaintext: String
    ): JSONObject? {
        if (!chooseOlm(allKeys, participants)) return null
        if (!ensurePublished(service)) return null
        return try {
            val myKeyId = olm.keyId()
            val myPair = CryptoService(myUserId).getOrCreateKeyPair() ?: return null
            val boxes = JSONObject()
            val types = JSONObject()
            val selfBox = sealSelf(plaintext, myPair) ?: return null
            boxes.put(myUserId, selfBox)
            types.put(myUserId, 1)
            for (peer in participants.filter { it != myUserId }.distinct()) {
                val peerKey = allKeys.lastOrNull {
                    it.userId == peer && it.algorithm == ALG && it.publicKey.isNotEmpty()
                } ?: return null
                if (!olm.hasSession(peer, peerKey.keyId)) {
                    if (!claimAndOpen(service, chatId, peer, peerKey)) {
                        ApiLog.record("OLM claim failed peerKey=" + peerKey.keyId.take(12))
                        return null
                    }
                }
                val msg = olm.encryptMessageFor(peer, peerKey.keyId, plaintext.toByteArray(Charsets.UTF_8))
                    ?: return null
                boxes.put(peer, b64(msg.bytes))
                types.put(peer, msg.messageType.toInt())
            }
            JSONObject()
                .put("v", 1)
                .put("alg", ALG)
                .put("from", myKeyId)
                .put("boxes", boxes)
                .put("types", types)
        } catch (e: Exception) {
            ApiLog.record("OLM envelope FAILED " + e.javaClass.simpleName)
            null
        }
    }

    private fun claimAndOpen(
        service: ApiService,
        chatId: String,
        peer: String,
        peerKey: ChatKey
    ): Boolean {
        val claims = loadClaims()
        val claimKey = peer + ":" + peerKey.keyId
        var claimId = claims.optString(claimKey)
        if (claimId.isEmpty()) {
            claimId = randomHex(16)
            claims.put(claimKey, claimId)
            SecureStore.set(claims.toString(), E_CLAIMS, SVC)
        }
        val claim = service.olmClaim(chatId, peer, peerKey.keyId, claimId)
        if (claim.identityKey != peerKey.publicKey) {
            ApiLog.record("OLM identity key mismatch peerKey=" + peerKey.keyId.take(12))
            return false
        }
        val theirIdentity = decode(claim.identityKey) ?: return false
        val otk = decode(claim.oneTimeKey) ?: return false
        olm.openOutbound(peer, peerKey.keyId, theirIdentity, otk)
        claims.remove(claimKey)
        SecureStore.set(claims.toString(), E_CLAIMS, SVC)
        return true
    }

    private fun loadClaims(): JSONObject {
        val raw = SecureStore.get(E_CLAIMS, SVC) ?: return JSONObject()
        return try {
            JSONObject(raw)
        } catch (e: Exception) {
            JSONObject()
        }
    }

    // --- расшифровка ---

    // Расшифрованный текст или null. Плейнтекст кешируется по id сообщения:
    // ratchet-ключ olm одноразовый, повторная расшифровка того же конверта
    // невозможна.
    @Synchronized
    fun decryptEnvelope(
        messageId: String,
        myUserId: String,
        senderUserId: String,
        raw: JSONObject,
        olmKeys: List<OlmKey>
    ): String? {
        val cached = SecureStore.get("m." + messageId, CACHE_SVC)
        if (cached != null) return cached
        return try {
            val from = raw.optString("from")
            val boxB64 = raw.optJSONObject("boxes")?.optString(myUserId).orEmpty()
            if (from.isEmpty() || boxB64.isEmpty()) return null
            val text = if (senderUserId == myUserId) {
                if (from != olm.keyId()) return null
                openSelf(boxB64, CryptoService(myUserId).getOrCreateKeyPair() ?: return null)
            } else {
                val type = raw.optJSONObject("types")?.optInt(myUserId, -1) ?: -1
                if (type != 0 && type != 1) return null
                val box = decode(boxB64) ?: return null
                val senderKey = olmKeys.firstOrNull {
                    it.userId == senderUserId && it.keyId == from
                } ?: return null
                val identity = decode(senderKey.publicKey) ?: return null
                String(olm.decryptFrom(senderUserId, from, type, box, identity), Charsets.UTF_8)
            }
            if (text != null) SecureStore.set(text, "m." + messageId, CACHE_SVC)
            text
        } catch (e: Exception) {
            null
        }
    }

    // Бокс «себе»: sealed-конверт, сериализованный JSON в base64.
    private fun sealSelf(plaintext: String, pair: E2EKeyPair): String? {
        val pub = decode(pair.publicKeyB64) ?: return null
        val sealed = try {
            sealForRecipients(plaintext.toByteArray(Charsets.UTF_8), listOf(pub))
        } catch (e: MedCryptoException) {
            return null
        }
        val row = JSONObject()
            .put("epk", b64(sealed.epk))
            .put("nonce", b64(sealed.nonce))
            .put("box", b64(sealed.boxes[0]))
        return b64(row.toString().toByteArray(Charsets.UTF_8))
    }

    private fun openSelf(boxB64: String, pair: E2EKeyPair): String? {
        val raw = decode(boxB64) ?: return null
        val row = try {
            JSONObject(String(raw, Charsets.UTF_8))
        } catch (e: Exception) {
            return null
        }
        val epk = decode(row.optString("epk")) ?: return null
        val nonce = decode(row.optString("nonce")) ?: return null
        val box = decode(row.optString("box")) ?: return null
        val pub = decode(pair.publicKeyB64) ?: return null
        val sec = decode(pair.secretKeyB64) ?: return null
        return try {
            String(openSealed(MedSealedMessage(epk, nonce, listOf(box)), pub, sec), Charsets.UTF_8)
        } catch (e: MedCryptoException) {
            null
        }
    }

    private fun b64(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)

    private fun decode(value: String): ByteArray? = try {
        if (value.isEmpty()) null else Base64.decode(value, Base64.NO_WRAP)
    } catch (e: IllegalArgumentException) {
        null
    }

    private fun randomHex(bytes: Int): String {
        val buf = ByteArray(bytes)
        random.nextBytes(buf)
        return buf.joinToString("") { "%02x".format(it) }
    }
}
