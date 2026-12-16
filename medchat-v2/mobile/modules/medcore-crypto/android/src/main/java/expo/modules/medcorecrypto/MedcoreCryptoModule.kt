package expo.modules.medcorecrypto

import android.util.Base64
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import uniffi.medchat_core.MedCryptoException
import uniffi.medchat_core.MedOlmAccount
import uniffi.medchat_core.MedOlmException
import uniffi.medchat_core.MedOlmSession
import uniffi.medchat_core.mlsInvoke

/**
 * Olm (vodozemac) из ядра medchat-core через UniFFI.
 *
 * Граница JS <-> натив: байты передаются base64-строками (NO_WRAP), pickle это
 * строка как есть. Account/Session живут в [accounts]/[sessions] и адресуются
 * строковым handle; освобождение явным release(handle).
 * Ключ pickle (32 байта, base64) приходит от вызывающей стороны.
 */
class MedcoreCryptoModule : Module() {
  private val accounts = ConcurrentHashMap<String, MedOlmAccount>()
  private val sessions = ConcurrentHashMap<String, MedOlmSession>()

  override fun definition() = ModuleDefinition {
    Name("MedcoreCrypto")

    OnDestroy {
      accounts.clear()
      sessions.clear()
    }

    AsyncFunction("accountCreate") {
      guarded { putAccount(MedOlmAccount()) }
    }

    AsyncFunction("accountIdentityKey") { handle: String ->
      guarded { toB64(account(handle).identityKey()) }
    }

    AsyncFunction("accountPublishOneTimeKeys") { handle: String, n: Int ->
      guarded {
        if (n < 0) throw CodedException("InvalidArgument", "n must be >= 0, got $n", null)
        toB64(account(handle).publishOneTimeKeys(n.toUInt()))
      }
    }

    AsyncFunction("accountOpenOutbound") { handle: String, theirIdentityB64: String, theirOtkB64: String ->
      guarded {
        val s = account(handle).openOutbound(fromB64(theirIdentityB64), fromB64(theirOtkB64))
        putSession(s)
      }
    }

    AsyncFunction("accountAcceptInbound") { handle: String, theirIdentityB64: String, messageType: Int, bytesB64: String ->
      guarded {
        if (messageType < 0) throw CodedException("InvalidArgument", "messageType must be >= 0", null)
        val r = account(handle).acceptInbound(fromB64(theirIdentityB64), messageType.toUInt(), fromB64(bytesB64))
        mapOf(
          "sessionHandle" to putSession(r.session),
          "plaintext" to toB64(r.plaintext)
        )
      }
    }

    AsyncFunction("accountPickle") { handle: String, keyB64: String ->
      guarded { account(handle).pickle(fromB64(keyB64)) }
    }

    AsyncFunction("accountFromPickle") { pickle: String, keyB64: String ->
      guarded { putAccount(MedOlmAccount.fromPickle(pickle, fromB64(keyB64))) }
    }

    AsyncFunction("sessionEncrypt") { handle: String, plaintextB64: String ->
      guarded {
        val m = session(handle).encrypt(fromB64(plaintextB64))
        mapOf(
          "messageType" to m.messageType.toInt(),
          "bytes" to toB64(m.bytes)
        )
      }
    }

    AsyncFunction("sessionDecrypt") { handle: String, messageType: Int, bytesB64: String ->
      guarded {
        if (messageType < 0) throw CodedException("InvalidArgument", "messageType must be >= 0", null)
        toB64(session(handle).decrypt(messageType.toUInt(), fromB64(bytesB64)))
      }
    }

    AsyncFunction("sessionPickle") { handle: String, keyB64: String ->
      guarded { session(handle).pickle(fromB64(keyB64)) }
    }

    AsyncFunction("sessionFromPickle") { pickle: String, keyB64: String ->
      guarded { putSession(MedOlmSession.fromPickle(pickle, fromB64(keyB64))) }
    }

    // MLS-движок (RFC 9420, OpenMLS): JSON-запрос -> JSON-ответ со state.
    AsyncFunction("mlsInvoke") { requestJson: String ->
      guarded { mlsInvoke(requestJson) }
    }

    // Идемпотентен: неизвестный handle игнорируется.
    AsyncFunction("release") { handle: String ->
      accounts.remove(handle)
      sessions.remove(handle)
      Unit
    }
  }

  private fun putAccount(a: MedOlmAccount): String {
    val h = UUID.randomUUID().toString()
    accounts[h] = a
    return h
  }

  private fun putSession(s: MedOlmSession): String {
    val h = UUID.randomUUID().toString()
    sessions[h] = s
    return h
  }

  private fun account(handle: String): MedOlmAccount =
    accounts[handle] ?: throw CodedException("InvalidArgument", "unknown account handle", null)

  private fun session(handle: String): MedOlmSession =
    sessions[handle] ?: throw CodedException("InvalidArgument", "unknown session handle", null)

  private fun toB64(b: ByteArray): String = Base64.encodeToString(b, Base64.NO_WRAP)

  private fun fromB64(s: String): ByteArray =
    try {
      Base64.decode(s, Base64.DEFAULT)
    } catch (e: IllegalArgumentException) {
      throw CodedException("InvalidArgument", "invalid base64 argument", e)
    }

  /**
   * Ошибки UniFFI -> CodedException с кодом варианта enum ("Failed",
   * "InvalidArgument", для MedCryptoException: "Aead", "BadHeader" и т.д.).
   * Код берётся из имени вложенного класса варианта.
   */
  private inline fun <T> guarded(block: () -> T): T =
    try {
      block()
    } catch (e: CodedException) {
      throw e
    } catch (e: MedOlmException) {
      throw CodedException(variantCode(e), e.message, e)
    } catch (e: MedCryptoException) {
      throw CodedException(variantCode(e), e.message, e)
    }

  private fun variantCode(e: Throwable): String = e.javaClass.simpleName.ifEmpty { "Unknown" }
}

