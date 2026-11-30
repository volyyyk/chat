import Foundation
import Security

// Keychain — системное хранилище секретов iOS-клиента. Записи — generic
// password с AfterFirstUnlockThisDeviceOnly: секреты остаются на этом устройстве.

enum KeychainStoreError: Error, LocalizedError {
    case status(OSStatus)
    case invalidData

    var errorDescription: String? {
        switch self {
        case .status(let status): return "Keychain operation failed (OSStatus \(status))."
        case .invalidData: return "Keychain item contains invalid UTF-8 data."
        }
    }
}

enum KeychainStore {
    static let appService = "medchat.app"
    static let e2eService = "medchat.e2e"
    static let ratchetService = "medchat.ratchet"

    @discardableResult
    static func set(_ value: String, key: String, service: String = appService) -> Bool {
        let data = Data(value.utf8)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
        // Update in place: delete-then-add could destroy the last durable pickle
        // when the subsequent add fails (disk full / Keychain unavailable).
        let update = [kSecValueData as String: data] as CFDictionary
        let updateStatus = SecItemUpdate(query as CFDictionary, update)
        if updateStatus == errSecSuccess { return true }
        guard updateStatus == errSecItemNotFound else { return false }

        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(attributes as CFDictionary, nil)
        if addStatus == errSecDuplicateItem {
            return SecItemUpdate(query as CFDictionary, update) == errSecSuccess
        }
        return addStatus == errSecSuccess
    }

    // nil means specifically "item not found". Locked/unavailable Keychain and
    // malformed data are errors, never interpreted as permission to mint a key.
    static func read(_ key: String, service: String = appService) throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainStoreError.status(status) }
        guard let data = result as? Data, let value = String(data: data, encoding: .utf8) else {
            throw KeychainStoreError.invalidData
        }
        return value
    }

    // Legacy convenience for non-cryptographic preferences. Crypto code uses read().
    static func get(_ key: String, service: String = appService) -> String? {
        return try? read(key, service: service)
    }

    static func hasAnyEntries(service: String) throws -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecReturnAttributes as String: true
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return false }
        guard status == errSecSuccess else { throw KeychainStoreError.status(status) }
        return true
    }

    @discardableResult
    static func delete(_ key: String, service: String = appService) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
