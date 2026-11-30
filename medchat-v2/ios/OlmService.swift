import Foundation
import Security

// Experimental Olm (vodozemac). Secret pickle data stays in Keychain.
// Missing/corrupt state is not silently replaced with a new identity.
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
    private let lock = NSRecursiveLock()

    private init() {}

    private static func sessionEntry(_ userId: String, _ peerKeyId: String) -> String {
        return "session.\(userId).\(peerKeyId)"
    }

    private func randomData(_ count: Int) throws -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        guard status == errSecSuccess else { throw OlmServiceError.storage("SecRandomCopyBytes: \(status)") }
        return Data(bytes)
    }

    private func pickleKey() throws -> Data {
        if let cached = pickleKeyCache { return cached }
        if let b64 = try KeychainStore.read(Self.pickleKeyEntry, service: Self.olmService) {
            guard let data = Data(base64Encoded: b64), data.count == Self.pickleKeyBytes else {
                throw OlmServiceError.storage("повреждён ключ pickle")
            }
            pickleKeyCache = data
            return data
        }
        let hasEntries = try KeychainStore.hasAnyEntries(service: Self.olmService)
        guard !hasEntries else {
            throw OlmServiceError.storage("ключ pickle отсутствует при наличии других Olm-записей")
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
            // The account object may already have advanced (e.g. OTK consumed).
            // Discard it so the next operation reloads the last durable pickle.
            account = nil
            throw OlmServiceError.storage("не удалось сохранить аккаунт")
        }
    }

    func ensureAccount() throws -> MedOlmAccount {
        lock.lock(); defer { lock.unlock() }
        return try ensureAccountLocked()
    }

    private func ensureAccountLocked() throws -> MedOlmAccount {
        if let acc = account { return acc }
        if let pickle = try KeychainStore.read(Self.accountEntry, service: Self.olmService) {
            let loaded: MedOlmAccount
            do { loaded = try MedOlmAccount.fromPickle(pickle: pickle, key: try pickleKey()) }
            catch { throw OlmServiceError.storage("не удалось восстановить сохранённый Olm-аккаунт") }
            account = loaded
            return loaded
        }
        let hasEntries = try KeychainStore.hasAnyEntries(service: Self.olmService)
        guard !hasEntries else {
            throw OlmServiceError.storage("найдено неполное состояние Olm; новая identity не создана")
        }
        let fresh = MedOlmAccount()
        try persistAccount(fresh)
        account = fresh
        return fresh
    }

    func identityKey() throws -> Data {
        return try ensureAccount().identityKey()
    }

    func keyId() throws -> String {
        lock.lock(); defer { lock.unlock() }
        _ = try ensureAccountLocked()
        if let id = try KeychainStore.read(Self.keyIdEntry, service: Self.olmService) {
            guard id.range(of: "^olm-[0-9a-f]{24}$", options: .regularExpression) != nil else {
                throw OlmServiceError.storage("повреждён keyId")
            }
            return id
        }
        let raw = try randomData(12)
        let id = "olm-" + raw.map { String(format: "%02x", $0) }.joined()
        guard KeychainStore.set(id, key: Self.keyIdEntry, service: Self.olmService) else {
            throw OlmServiceError.storage("не удалось сохранить keyId")
        }
        return id
    }

    func publishOneTimeKeys(_ n: Int) throws -> Data {
        lock.lock(); defer { lock.unlock() }
        let acc = try ensureAccountLocked()
        let keys = acc.publishOneTimeKeys(n: UInt32(n))
        try persistAccount(acc)
        return keys
    }

    private func persistSession(_ userId: String, _ peerKeyId: String, _ session: MedOlmSession) throws {
        let entry = Self.sessionEntry(userId, peerKeyId)
        let pickle = try session.pickle(key: try pickleKey())
        guard KeychainStore.set(pickle, key: entry, service: Self.olmService) else {
            // Never keep an advanced in-memory session after a failed durable write.
            sessions.removeValue(forKey: entry)
            throw OlmServiceError.storage("не удалось сохранить сессию")
        }
        sessions[entry] = session
    }

    private func loadSession(_ userId: String, _ peerKeyId: String) throws -> MedOlmSession? {
        let entry = Self.sessionEntry(userId, peerKeyId)
        if let cached = sessions[entry] { return cached }
        guard let pickle = try KeychainStore.read(entry, service: Self.olmService) else { return nil }
        let session: MedOlmSession
        do { session = try MedOlmSession.fromPickle(pickle: pickle, key: try pickleKey()) }
        catch { throw OlmServiceError.storage("не удалось восстановить сохранённую Olm-сессию") }
        sessions[entry] = session
        return session
    }

    func openOutbound(userId: String, peerKeyId: String, theirIdentity: Data, theirOtk: Data) throws {
        lock.lock(); defer { lock.unlock() }
        let session = try ensureAccountLocked().openOutbound(theirIdentity: theirIdentity, theirOtk: theirOtk)
        try persistSession(userId, peerKeyId, session)
    }

    func hasSession(userId: String, peerKeyId: String) throws -> Bool {
        lock.lock(); defer { lock.unlock() }
        return try loadSession(userId, peerKeyId) != nil
    }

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

    func decryptFrom(userId: String, peerKeyId: String, type: Int, bytes: Data, peerIdentity: Data? = nil) throws -> Data {
        lock.lock(); defer { lock.unlock() }
        if type == 0 {
            guard let identity = peerIdentity else { throw OlmServiceError.missingIdentity }
            let acc = try ensureAccountLocked()
            let inbound = try acc.acceptInbound(theirIdentity: identity, messageType: 0, bytes: bytes)
            try persistAccount(acc)
            try persistSession(userId, peerKeyId, inbound.session)
            return inbound.plaintext
        }
        guard let session = try loadSession(userId, peerKeyId) else { throw OlmServiceError.noSession }
        let plaintext = try session.decrypt(messageType: UInt32(type), bytes: bytes)
        try persistSession(userId, peerKeyId, session)
        return plaintext
    }

    func removeSession(userId: String, peerKeyId: String) throws {
        lock.lock(); defer { lock.unlock() }
        let entry = Self.sessionEntry(userId, peerKeyId)
        guard KeychainStore.delete(entry, service: Self.olmService) else {
            throw OlmServiceError.storage("не удалось удалить сессию")
        }
        sessions.removeValue(forKey: entry)
    }
}
