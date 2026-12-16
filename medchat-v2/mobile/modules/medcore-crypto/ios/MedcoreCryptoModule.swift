import ExpoModulesCore
import Foundation

// Olm (vodozemac) из ядра medchat-core через UniFFI. Типы MedOlmAccount,
// MedOlmSession, MedOlmError генерирует uniffi-bindgen (medchat_core.swift).
// Граница JS <-> натив: байты это base64-строки, pickle это строка как есть.
// Account/Session хранятся в словарях под строковым handle (под NSLock).
//
// НЕ КОМПИЛИРОВАЛОСЬ: swiftc/Xcode в среде разработки не было. Имена
// вариантов (.Failed / .InvalidArgument) и сигнатуры сверены с medchat_core.swift,
// сгенерированным uniffi-bindgen-cli v0.32.2 (чтением, не компиляцией).

public class MedcoreCryptoModule: Module {
  private let lock = NSLock()
  private var accounts: [String: MedOlmAccount] = [:]
  private var sessions: [String: MedOlmSession] = [:]

  public func definition() -> ModuleDefinition {
    Name("MedcoreCrypto")

    OnDestroy {
      self.lock.lock()
      self.accounts.removeAll()
      self.sessions.removeAll()
      self.lock.unlock()
    }

    AsyncFunction("accountCreate") { () -> String in
      return self.putAccount(MedOlmAccount())
    }

    AsyncFunction("accountIdentityKey") { (handle: String) -> String in
      return try self.guarded { try self.account(handle).identityKey().base64EncodedString() }
    }

    AsyncFunction("accountPublishOneTimeKeys") { (handle: String, n: Int) -> String in
      return try self.guarded {
        guard n >= 0 else { throw MedcoreError("InvalidArgument", "n must be >= 0, got \(n)") }
        return try self.account(handle).publishOneTimeKeys(n: UInt32(n)).base64EncodedString()
      }
    }

    AsyncFunction("accountOpenOutbound") { (handle: String, theirIdentity: String, theirOtk: String) -> String in
      return try self.guarded {
        let s = try self.account(handle).openOutbound(
          theirIdentity: try Self.fromB64(theirIdentity),
          theirOtk: try Self.fromB64(theirOtk)
        )
        return self.putSession(s)
      }
    }

    AsyncFunction("accountAcceptInbound") { (handle: String, theirIdentity: String, messageType: Int, bytes: String) -> [String: Any] in
      return try self.guarded {
        guard messageType >= 0 else { throw MedcoreError("InvalidArgument", "messageType must be >= 0") }
        let r = try self.account(handle).acceptInbound(
          theirIdentity: try Self.fromB64(theirIdentity),
          messageType: UInt32(messageType),
          bytes: try Self.fromB64(bytes)
        )
        return [
          "sessionHandle": self.putSession(r.session),
          "plaintext": r.plaintext.base64EncodedString()
        ]
      }
    }

    AsyncFunction("accountPickle") { (handle: String, key: String) -> String in
      return try self.guarded { try self.account(handle).pickle(key: try Self.fromB64(key)) }
    }

    AsyncFunction("accountFromPickle") { (pickle: String, key: String) -> String in
      return try self.guarded {
        self.putAccount(try MedOlmAccount.fromPickle(pickle: pickle, key: try Self.fromB64(key)))
      }
    }

    AsyncFunction("sessionEncrypt") { (handle: String, plaintext: String) -> [String: Any] in
      return try self.guarded {
        let m = try self.session(handle).encrypt(plaintext: try Self.fromB64(plaintext))
        return [
          "messageType": Int(m.messageType),
          "bytes": m.bytes.base64EncodedString()
        ]
      }
    }

    AsyncFunction("sessionDecrypt") { (handle: String, messageType: Int, bytes: String) -> String in
      return try self.guarded {
        guard messageType >= 0 else { throw MedcoreError("InvalidArgument", "messageType must be >= 0") }
        return try self.session(handle)
          .decrypt(messageType: UInt32(messageType), bytes: try Self.fromB64(bytes))
          .base64EncodedString()
      }
    }

    AsyncFunction("sessionPickle") { (handle: String, key: String) -> String in
      return try self.guarded { try self.session(handle).pickle(key: try Self.fromB64(key)) }
    }

    AsyncFunction("sessionFromPickle") { (pickle: String, key: String) -> String in
      return try self.guarded {
        self.putSession(try MedOlmSession.fromPickle(pickle: pickle, key: try Self.fromB64(key)))
      }
    }

    // MLS-движок (RFC 9420, OpenMLS): JSON-запрос -> JSON-ответ со state.
    AsyncFunction("mlsInvoke") { (requestJson: String) -> String in
      return try self.guarded { try mlsInvoke(requestJson: requestJson) }
    }

    // Идемпотентен: неизвестный handle игнорируется.
    AsyncFunction("release") { (handle: String) in
      self.lock.lock()
      self.accounts.removeValue(forKey: handle)
      self.sessions.removeValue(forKey: handle)
      self.lock.unlock()
    }
  }

  // MARK: - handles

  private func putAccount(_ a: MedOlmAccount) -> String {
    let h = UUID().uuidString
    lock.lock(); accounts[h] = a; lock.unlock()
    return h
  }

  private func putSession(_ s: MedOlmSession) -> String {
    let h = UUID().uuidString
    lock.lock(); sessions[h] = s; lock.unlock()
    return h
  }

  private func account(_ handle: String) throws -> MedOlmAccount {
    lock.lock(); defer { lock.unlock() }
    guard let a = accounts[handle] else { throw MedcoreError("InvalidArgument", "unknown account handle") }
    return a
  }

  private func session(_ handle: String) throws -> MedOlmSession {
    lock.lock(); defer { lock.unlock() }
    guard let s = sessions[handle] else { throw MedcoreError("InvalidArgument", "unknown session handle") }
    return s
  }

  // MARK: - base64 / errors

  private static func fromB64(_ s: String) throws -> Data {
    guard let d = Data(base64Encoded: s) else {
      throw MedcoreError("InvalidArgument", "invalid base64 argument")
    }
    return d
  }

  /// Ошибки UniFFI -> Exception с кодом варианта ("Failed", "InvalidArgument").
  private func guarded<T>(_ body: () throws -> T) throws -> T {
    do {
      return try body()
    } catch let e as MedOlmError {
      switch e {
      case .Failed(let detail):
        throw MedcoreError("Failed", detail)
      case .InvalidArgument(let detail):
        throw MedcoreError("InvalidArgument", detail)
      }
    } catch let e as MedCryptoError {
      switch e {
      case .InvalidArgument(let detail):
        throw MedcoreError("InvalidArgument", detail)
      default:
        throw MedcoreError("Failed", String(describing: e))
      }
    }
  }
}

/// Exception Expo с явным кодом: на JS приходит как e.code.
final class MedcoreError: Exception {
  init(_ code: String, _ message: String) {
    super.init(name: "MedcoreCryptoError", description: message, code: code)
  }
}
