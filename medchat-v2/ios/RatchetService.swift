import Foundation

final class RatchetService {
    private let service = KeychainStore.ratchetService
    private var cache: [String: MedRatchetState] = [:]
    private var cacheOrder: [String] = []
    private let lock = NSRecursiveLock()
    private static let maxCachedSessions = 64

    static let shared = RatchetService()
    private init() {}

    private func account(chatId: String, remoteUserId: String, remoteKeyId: String) -> String {
        "ratchet." + chatId + "." + remoteUserId + "." + remoteKeyId
    }

    private func touch(_ key: String) {
        cacheOrder.removeAll { $0 == key }
        cacheOrder.append(key)
    }

    private func cacheState(_ state: MedRatchetState, for key: String) {
        touch(key)
        cache[key] = state
        if cacheOrder.count > Self.maxCachedSessions {
            let evicted = cacheOrder.removeFirst()
            cache.removeValue(forKey: evicted)
        }
    }

    private func loadLocked(_ key: String) throws -> MedRatchetState? {
        if let cached = cache[key] {
            touch(key)
            return cached
        }
        guard let b64 = try KeychainStore.read(key, service: service) else { return nil }
        guard let blob = Data(base64Encoded: b64) else { throw RatchetGlueError.corruptState }
        let state: MedRatchetState
        do { state = try MedRatchetState.restore(saved: blob) }
        catch { throw RatchetGlueError.corruptState }
        cacheState(state, for: key)
        return state
    }

    private func persistLocked(_ key: String, state: MedRatchetState) throws {
        let blob: Data
        do { blob = try state.save() }
        catch {
            cache.removeValue(forKey: key)
            cacheOrder.removeAll { $0 == key }
            throw RatchetGlueError.persistenceFailed
        }
        guard KeychainStore.set(blob.base64EncodedString(), key: key, service: service) else {
            cache.removeValue(forKey: key)
            cacheOrder.removeAll { $0 == key }
            throw RatchetGlueError.persistenceFailed
        }
        cacheState(state, for: key)
    }

    private func rollbackLocked(_ key: String, snapshot: Data) {
        guard let restored = try? MedRatchetState.restore(saved: snapshot) else {
            cache.removeValue(forKey: key)
            cacheOrder.removeAll { $0 == key }
            return
        }
        cacheState(restored, for: key)
    }

    func load(chatId: String, remoteUserId: String, remoteKeyId: String) throws -> MedRatchetState? {
        lock.lock()
        defer { lock.unlock() }
        return try loadLocked(account(chatId: chatId, remoteUserId: remoteUserId, remoteKeyId: remoteKeyId))
    }

    func persist(chatId: String, remoteUserId: String, remoteKeyId: String, state: MedRatchetState) throws {
        lock.lock()
        defer { lock.unlock() }
        try persistLocked(account(chatId: chatId, remoteUserId: remoteUserId, remoteKeyId: remoteKeyId), state: state)
    }

    func remove(chatId: String, remoteUserId: String, remoteKeyId: String) throws {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteUserId: remoteUserId, remoteKeyId: remoteKeyId)
        guard KeychainStore.delete(key, service: service) else { throw RatchetGlueError.persistenceFailed }
        cache.removeValue(forKey: key)
        cacheOrder.removeAll { $0 == key }
    }

    func ensureSession(chatId: String, myPair: E2EKeyPair, remoteKey: ApiService.ChatKey) throws -> MedRatchetState {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteUserId: remoteKey.userId, remoteKeyId: remoteKey.keyId)
        if let existing = try loadLocked(key) { return existing }
        guard let mySecret = Data(base64Encoded: myPair.secretKeyB64),
              let myPublic = Data(base64Encoded: myPair.publicKeyB64),
              let theirPublic = Data(base64Encoded: remoteKey.publicKey) else { throw RatchetGlueError.badKey }
        let sharedSecret = try x25519Dh(mySecret: mySecret, theirPublic: theirPublic)
        let state: MedRatchetState
        if myPair.keyId < remoteKey.keyId {
            state = try MedRatchetState.initInitiator(sharedSecret: sharedSecret, remoteRatchetPublic: theirPublic)
        } else {
            state = try MedRatchetState.initResponder(sharedSecret: sharedSecret, myRatchetPublic: myPublic, myRatchetSecret: mySecret)
        }
        try persistLocked(key, state: state)
        return state
    }

    func encrypt(chatId: String, remoteUserId: String, remoteKeyId: String, plaintext: Data, state: MedRatchetState) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteUserId: remoteUserId, remoteKeyId: remoteKeyId)
        guard cache[key] === state else { throw RatchetGlueError.staleState }
        let snapshot: Data
        do { snapshot = try state.save() }
        catch {
            cache.removeValue(forKey: key)
            cacheOrder.removeAll { $0 == key }
            throw RatchetGlueError.persistenceFailed
        }
        do {
            let wire = try ratchetMessageToWire(message: state.encrypt(plaintext: plaintext))
            try persistLocked(key, state: state)
            return wire
        } catch {
            rollbackLocked(key, snapshot: snapshot)
            throw error
        }
    }

    func decrypt(chatId: String, remoteUserId: String, remoteKeyId: String, wire: Data, state: MedRatchetState) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let key = account(chatId: chatId, remoteUserId: remoteUserId, remoteKeyId: remoteKeyId)
        guard cache[key] === state else { throw RatchetGlueError.staleState }
        let snapshot: Data
        do { snapshot = try state.save() }
        catch {
            cache.removeValue(forKey: key)
            cacheOrder.removeAll { $0 == key }
            throw RatchetGlueError.persistenceFailed
        }
        do {
            let plaintext = try state.decryptWire(wire: wire)
            try persistLocked(key, state: state)
            return plaintext
        } catch {
            rollbackLocked(key, snapshot: snapshot)
            throw error
        }
    }
}

enum RatchetGlueError: Error {
    case badKey
    case corruptState
    case persistenceFailed
    case staleState
}
