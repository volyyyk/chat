import Foundation

// E2E-конверты x25519-box через medchat-core. Приватный ключ живёт только
// в Keychain; повреждённая/недоступная запись никогда не заменяется новой.

struct E2EKeyPair {
    let keyId: String
    let publicKeyB64: String
    let secretKeyB64: String
}

struct E2EEnvelope {
    let v: Int
    let alg: String
    let epk: String
    let nonce: String
    let boxes: [String: String]

    var json: [String: Any] {
        ["v": v, "alg": alg, "epk": epk, "nonce": nonce, "boxes": boxes]
    }
}

enum CryptoServiceError: Error {
    case corruptKeyPair
    case persistenceFailed
}

final class CryptoService {
    private static let identityLock = NSRecursiveLock()
    private let userId: String

    init(userId: String) {
        self.userId = userId
    }

    func getOrCreateKeyPair() throws -> E2EKeyPair {
        Self.identityLock.lock()
        defer { Self.identityLock.unlock() }

        let storageKey = "e2e." + userId
        if let raw = try KeychainStore.read(storageKey, service: KeychainStore.e2eService) {
            guard let pair = Self.decodeRecord(raw),
                  pair.keyId.range(of: "^ios-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", options: .regularExpression) != nil,
                  let publicKey = Data(base64Encoded: pair.publicKeyB64),
                  let secretKey = Data(base64Encoded: pair.secretKeyB64),
                  publicKey.count == 32, secretKey.count == 32 else {
                throw CryptoServiceError.corruptKeyPair
            }
            var basepoint = Data(repeating: 0, count: 32)
            basepoint[0] = 9
            guard let derivedPublic = try? x25519Dh(mySecret: secretKey, theirPublic: basepoint),
                  derivedPublic == publicKey else {
                throw CryptoServiceError.corruptKeyPair
            }
            return pair
        }

        let generated = generateKeypair()
        let pair = E2EKeyPair(
            keyId: "ios-" + UUID().uuidString.lowercased(),
            publicKeyB64: generated.publicKey.base64EncodedString(),
            secretKeyB64: generated.secretKey.base64EncodedString())
        guard let raw = Self.encodeRecord(pair),
              KeychainStore.set(raw, key: storageKey, service: KeychainStore.e2eService) else {
            throw CryptoServiceError.persistenceFailed
        }
        return pair
    }

    private static func encodeRecord(_ pair: E2EKeyPair) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: [
            "keyId": pair.keyId,
            "publicKey": pair.publicKeyB64,
            "secretKey": pair.secretKeyB64]) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func decodeRecord(_ raw: String) -> E2EKeyPair? {
        guard let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: String],
              let keyId = object["keyId"],
              let publicKey = object["publicKey"],
              let secretKey = object["secretKey"] else { return nil }
        return E2EKeyPair(keyId: keyId, publicKeyB64: publicKey, secretKeyB64: secretKey)
    }

    func buildEnvelope(plaintext: String, recipients: [(userId: String, keyId: String, publicKeyB64: String)]) -> E2EEnvelope? {
        let keys = recipients.compactMap { Data(base64Encoded: $0.publicKeyB64) }
        guard keys.count == recipients.count, !recipients.isEmpty else { return nil }
        do {
            let sealed = try sealForRecipients(plaintext: Data(plaintext.utf8), recipientPublicKeys: keys)
            var boxes: [String: String] = [:]
            // Бокс на каждое устройство ("userId:keyId") + старый boxes[userId]
            // для клиентов без поддержки нескольких устройств (самый свежий
            // ключ: реестр отсортирован по возрастанию).
            var legacyBoxes: [String: String] = [:]
            for (index, recipient) in recipients.enumerated() {
                let box = sealed.boxes[index].base64EncodedString()
                if !recipient.keyId.isEmpty {
                    boxes["\(recipient.userId):\(recipient.keyId)"] = box
                }
                legacyBoxes[recipient.userId] = box
            }
            for (userId, box) in legacyBoxes {
                boxes[userId] = box
            }
            return E2EEnvelope(v: 1, alg: "x25519-box", epk: sealed.epk.base64EncodedString(),
                               nonce: sealed.nonce.base64EncodedString(), boxes: boxes)
        } catch {
            return nil
        }
    }

    func openEnvelope(_ envelope: E2EEnvelope) -> String? {
        guard let pair = try? getOrCreateKeyPair(),
              // Сначала бокс этого устройства, затем старый boxes[userId].
              let boxB64 = envelope.boxes["\(userId):\(pair.keyId)"] ?? envelope.boxes[userId],
              let box = Data(base64Encoded: boxB64),
              let epk = Data(base64Encoded: envelope.epk),
              let nonce = Data(base64Encoded: envelope.nonce),
              let mySecret = Data(base64Encoded: pair.secretKeyB64),
              let myPublic = Data(base64Encoded: pair.publicKeyB64) else { return nil }
        let sealed = MedSealedMessage(epk: epk, nonce: nonce, boxes: [box])
        guard let plain = try? openSealed(sealed: sealed, myPublic: myPublic, mySecret: mySecret) else { return nil }
        return String(data: plain, encoding: .utf8)
    }

    static func envelopeFrom(_ raw: [String: Any]?) -> E2EEnvelope? {
        guard let raw, raw["v"] as? Int == 1, raw["alg"] as? String == "x25519-box",
              let epk = raw["epk"] as? String,
              let nonce = raw["nonce"] as? String,
              let boxes = raw["boxes"] as? [String: String] else { return nil }
        return E2EEnvelope(v: 1, alg: "x25519-box", epk: epk, nonce: nonce, boxes: boxes)
    }
}
