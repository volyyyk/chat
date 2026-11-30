import Foundation

// Double Ratchet state is serialized through the system Keychain only.
// A missing entry is different from a corrupt/unavailable Keychain item.

final class RatchetService {
    private let service = KeychainStore.ratchetService
    private var cache: [String: MedRatchetState] = [:]
    private let lock = NSRecursiveLock()
    private static let maxCachedSessions = 64

    static let shared = RatchetService()
    private init() {}

    private func account(chatId: String, remoteKeyId: String) -> String {
        return "ratchet." + chatId + "." + remoteKeyId
    }

    func load(chatId: String, remoteKeyId: String) throws -> MedRatchetState? {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteKeyId: remoteKeyId)
        if let cached = cache[key] { return cached }
        guard let b64 = try KeychainStore.read(key, service: service) else { return nil }
        guard let blob = Data(base64Encoded: b64) else { throw RatchetGlueError.corruptState }
        let state: MedRatchetState
        do { state = try MedRatchetState.restore(saved: blob) }
        catch { throw RatchetGlueError.corruptState }
        cacheState(state, for: key)
        return state
    }

    func persist(chatId: String, remoteKeyId: String, state: MedRatchetState) throws {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteKeyId: remoteKeyId)
        let blob: Data
        do { blob = try state.save() }
        catch {
            cache.removeValue(forKey: key)
            throw RatchetGlueError.persistenceFailed
        }
        guard KeychainStore.set(blob.base64EncodedString(), key: key, service: service) else {
            cache.removeValue(forKey: key)
            throw RatchetGlueError.persistenceFailed
        }
        cacheState(state, for: key)
    }

    func remove(chatId: String, remoteKeyId: String) throws {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteKeyId: remoteKeyId)
        guard KeychainStore.delete(key, service: service) else { throw RatchetGlueError.persistenceFailed }
        cache.removeValue(forKey: key)
    }

    func ensureSession(chatId: String, myPair: E2EKeyPair, remoteKey: ApiService.ChatKey) throws -> MedRatchetState {
        lock.lock()
        defer { lock.unlock() }
        if let existing = try load(chatId: chatId, remoteKeyId: remoteKey.keyId) { return existing }
        guard let mySecret = Data(base64Encoded: myPair.secretKeyB64),
              let myPublic = Data(base64Encoded: myPair.publicKeyB64),
              let theirPublic = Data(base64Encoded: remoteKey.publicKey) else { throw RatchetGlueError.badKey }
        let ss = try x25519Dh(mySecret: mySecret, theirPublic: theirPublic)
        let state: MedRatchetState
        if myPair.keyId < remoteKey.keyId {
            state = try MedRatchetState.initInitiator(sharedSecret: ss, remoteRatchetPublic: theirPublic)
        } else {
            state = try MedRatchetState.initResponder(sharedSecret: ss, myRatchetPublic: myPublic, myRatchetSecret: mySecret)
        }
        try persist(chatId: chatId, remoteKeyId: remoteKey.keyId, state: state)
        return state
    }

    func encrypt(chatId: String, remoteKeyId: String, plaintext: Data, state: MedRatchetState) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteKeyId: remoteKeyId)
        guard cache[key] === state else { throw RatchetGlueError.staleState }
        let wire = try ratchetMessageToWire(message: state.encrypt(plaintext: plaintext))
        try persist(chatId: chatId, remoteKeyId: remoteKeyId, state: state)
        return wire
    }

    func decrypt(chatId: String, remoteKeyId: String, wire: Data, state: MedRatchetState) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteKeyId: remoteKeyId)
        guard cache[key] === state else { throw RatchetGlueError.staleState }
        let plain = try state.decryptWire(wire: wire)
        try persist(chatId: chatId, remoteKeyId: remoteKeyId, state: state)
        return plain
    }

    private func cacheState(_ state: MedRatchetState, for key: String) {
        if cache[key] == nil && cache.count >= Self.maxCachedSessions { cache.removeAll() }
        cache[key] = state
    }
}

enum RatchetGlueError: Error {
    case badKey
    case corruptState
    case persistenceFailed
    case staleState
}
