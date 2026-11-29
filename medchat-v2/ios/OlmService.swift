import Foundation
import Security

// Olm (vodozemac) для E2E, протокол olm-v1 (web/src/services/olmCrypto.js,
// docs/E2E_PROTOCOL.md). Конверт: {v:1, alg:"olm-v1", from:keyId,
// boxes:{userId:b64}, types:{userId:0|1}}. Зеркало android OlmService.kt.
// Типы MedOlmAccount/MedOlmSession/MedOlmError генерирует uniffi-bindgen.
//
// Хранение (KeychainStore, сервис olmService; секреты в лог не пишутся):
//   "pickle-key"                   — случайный 32-байтный ключ pickle устройства
//                                    (base64), отдельная запись от pickle;
//   "account"                      — pickle аккаунта как есть;
//   "key-id"                       — keyId устройства ("olm-" + 24 hex);
//   "session.<userId>.<peerKeyId>" — pickle сессии как есть.
// Pickle уже зашифрован vodozemac ключом pickle-key: повторно не кодируется.
//
// НЕ КОМПИЛИРОВАЛОСЬ: swiftc/Xcode в среде разработки не было. Имена методов
// и меток аргументов сверены чтением с medchat_core.swift, сгенерированным
// uniffi-bindgen-cli v0.32.2.
// TODO: бокс «себе» (secretbox ключом истории устройства) не реализован.
final class OlmService {
    static let shared = OlmService()

    static let olmService = "medchat.olm"
    private static let pickleKeyEntry = "pickle-key"
    private static let accountEntry = "account"
    private static let keyIdEntry = "key-id"
    private static let pickleKeyBytes = 32

    enum OlmServiceError: Error {
        case storage(String)
        case noSession
        case missingIdentity
    }

    private var account: MedOlmAccount?
    private var pickleKeyCache: Data?
    private var sessions: [String: MedOlmSession] = [:]
    private let lock = NSLock()

    private init() {}

    private static func sessionEntry(_ userId: String, _ peerKeyId: String) -> String {
        return "session.\(userId).\(peerKeyId)"
    }

    private func randomData(_ count: Int) throws -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        guard status == errSecSuccess else {
            throw OlmServiceError.storage("SecRandomCopyBytes: \(status)")
        }
        return Data(bytes)
    }

    private func pickleKey() throws -> Data {
        if let cached = pickleKeyCache { return cached }
        if let b64 = KeychainStore.get(Self.pickleKeyEntry, service: Self.olmService),
           let data = Data(base64Encoded: b64), data.count == Self.pickleKeyBytes {
            pickleKeyCache = data
            return data
        }
        let fresh = try randomData(Self.pickleKeyBytes)
        guard KeychainStore.set(fresh.base64EncodedString(), key: Self.pickleKeyEntry, service: Self.olmService) else {
            throw OlmServiceError.storage("не удалось сохранить ключ pickle")
        }
        pickleKeyCache = fresh
        return fresh
    }

    private func persistAccount(_ acc: MedOlmAccount) throws {
        let pickle = try acc.pickle(key: try pickleKey())
        guard KeychainStore.set(pickle, key: Self.accountEntry, service: Self.olmService) else {
            throw OlmServiceError.storage("не удалось сохранить аккаунт")
        }
    }

    // Загружает аккаунт из pickle либо создаёт новый (и сохраняет).
    func ensureAccount() throws -> MedOlmAccount {
        lock.lock(); defer { lock.unlock() }
        return try ensureAccountLocked()
    }

    private func ensureAccountLocked() throws -> MedOlmAccount {
        if let acc = account { return acc }
        if let pickle = KeychainStore.get(Self.accountEntry, service: Self.olmService),
           let loaded = try? MedOlmAccount.fromPickle(pickle: pickle, key: try pickleKey()) {
            account = loaded
            return loaded
        }
        let fresh = MedOlmAccount()
        try persistAccount(fresh)
        account = fresh
        return fresh
    }

    func identityKey() throws -> Data {
        return try ensureAccount().identityKey()
    }

    // keyId устройства (реестр UserKey), стабильный между запусками.
    func keyId() throws -> String {
        if let id = KeychainStore.get(Self.keyIdEntry, service: Self.olmService) { return id }
        let raw = try randomData(12)
        let id = "olm-" + raw.map { String(format: "%02x", $0) }.joined()
        guard KeychainStore.set(id, key: Self.keyIdEntry, service: Self.olmService) else {
            throw OlmServiceError.storage("не удалось сохранить keyId")
        }
        return id
    }

    // n одноразовых ключей (n*32 байта) для публикации на сервер.
    func publishOneTimeKeys(_ n: Int) throws -> Data {
        lock.lock(); defer { lock.unlock() }
        let acc = try ensureAccountLocked()
        let keys = acc.publishOneTimeKeys(n: UInt32(n))
        try persistAccount(acc)
        return keys
    }

    private func persistSession(_ userId: String, _ peerKeyId: String, _ session: MedOlmSession) throws {
        let entry = Self.sessionEntry(userId, peerKeyId)
        sessions[entry] = session
        guard KeychainStore.set(try session.pickle(key: try pickleKey()), key: entry, service: Self.olmService) else {
            throw OlmServiceError.storage("не удалось сохранить сессию")
        }
    }

    private func loadSession(_ userId: String, _ peerKeyId: String) throws -> MedOlmSession? {
        let entry = Self.sessionEntry(userId, peerKeyId)
        if let cached = sessions[entry] { return cached }
        guard let pickle = KeychainStore.get(entry, service: Self.olmService),
              let session = try? MedOlmSession.fromPickle(pickle: pickle, key: try pickleKey()) else {
            return nil
        }
        sessions[entry] = session
        return session
    }

    // Исходящая сессия: identity и OTK собеседника из olm-claim.
    func openOutbound(userId: String, peerKeyId: String, theirIdentity: Data, theirOtk: Data) throws {
        lock.lock(); defer { lock.unlock() }
        let session = try ensureAccountLocked().openOutbound(theirIdentity: theirIdentity, theirOtk: theirOtk)
        try persistSession(userId, peerKeyId, session)
    }

    func hasSession(userId: String, peerKeyId: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return (try? loadSession(userId, peerKeyId)) != nil
    }

    // Конверт olm-v1 для одного получателя; nil, если сессии нет.
    func encryptFor(userId: String, peerKeyId: String, plaintext: Data) throws -> [String: Any]? {
        lock.lock(); defer { lock.unlock() }
        guard let session = try loadSession(userId, peerKeyId) else { return nil }
        let msg = try session.encrypt(plaintext: plaintext)
        try persistSession(userId, peerKeyId, session)
        return [
            "v": 1,
            "alg": "olm-v1",
            "from": try keyId(),
            "boxes": [userId: msg.bytes.base64EncodedString()],
            "types": [userId: Int(msg.messageType)]
        ]
    }

    // type 0 (pre-key): создаёт входящую сессию через acceptInbound, нужен
    // identity-ключ отправителя (peerIdentity); type 1: существующая сессия.
    func decryptFrom(userId: String, peerKeyId: String, type: Int, bytes: Data, peerIdentity: Data? = nil) throws -> Data {
        lock.lock(); defer { lock.unlock() }
        if type == 0 {
            guard let identity = peerIdentity else { throw OlmServiceError.missingIdentity }
            let acc = try ensureAccountLocked()
            let inbound = try acc.acceptInbound(theirIdentity: identity, messageType: 0, bytes: bytes)
            try persistAccount(acc) // одноразовый ключ израсходован
            try persistSession(userId, peerKeyId, inbound.session)
            return inbound.plaintext
        }
        guard let session = try loadSession(userId, peerKeyId) else { throw OlmServiceError.noSession }
        let plaintext = try session.decrypt(messageType: UInt32(type), bytes: bytes)
        try persistSession(userId, peerKeyId, session)
        return plaintext
    }

    // Только для выхода из аккаунта: удаляет запись сессии.
    func removeSession(userId: String, peerKeyId: String) {
        lock.lock(); defer { lock.unlock() }
        let entry = Self.sessionEntry(userId, peerKeyId)
        sessions.removeValue(forKey: entry)
        _ = KeychainStore.delete(entry, service: Self.olmService)
    }
}
