import SwiftUI

// Переписка (зеркало desktop): сообщения + отправка. E2E-конверты
// x25519-box (metadata.e2e) расшифровываются на устройстве приватным
// ключом из Keychain (CryptoService.openEnvelope); отправка шифруется,
// только если у КАЖДОГО участника есть активный ключ
// (GET /api/chats/:id/keys), иначе отправка блокируется с ошибкой
// (fail-closed, plaintext не отправляется). 402 — тариф исчерпан.
// Double Ratchet (этап 7, зеркало desktop-склейки): при включённом
// тумблере plaintext конверта — payload {"t":"r1","k":keyId,"w":wire}
// (wire ratchet-сообщения), состояние сессии — в Keychain через
// RatchetService (аккаунт ratchet.<chatId>.<remoteKeyId>); тумблер
// per-chat в UserDefaults (НЕ секрет). Любая ошибка ratchet —
// honest-fallback на обычный E2E-конверт; входящие расшифровываются
// лениво, при неудаче — честная плашка: чат никогда не ломается.

struct ChatView: View {
    let chat: ApiService.ChatSummary
    @EnvironmentObject var app: AppState
    
    @State private var messages: [ApiService.ChatMessage] = []
    @State private var texts: [String: String] = [:]
    @State private var e2eMessageIds: Set<String> = []
    @State private var ratchetMessageIds: Set<String> = []
    @State private var chatKeys: [ApiService.ChatKey] = []
    @State private var chatE2E = false
    @State private var ratchetEnabled = false
    @State private var ratchetNote = ""
    @State private var input = ""
    @State private var status = ""
    @State private var sending = false
    @State private var olderRemaining = 0
    @State private var loadingOlder = false
    
    // Тумблер Double Ratchet per-chat: НЕ секрет, поэтому UserDefaults
    // (секреты — только Keychain, INTEGRATION_BINDINGS §1).
    private var ratchetStorageKey: String {
        return "medchat.ratchet." + chat.id
    }
    
    var body: some View {
        VStack(spacing: 0) {
            if chatE2E {
                Label("E2E: сообщения этого чата шифруются на устройстве", systemImage: "lock")
                    .font(.footnote)
                    .padding(6)
            } else if app.e2eEnabled {
                Text("E2E недоступен: у собеседника нет ключа шифрования, отправка заблокирована")
                    .font(.footnote)
                    .foregroundColor(.orange)
                    .padding(6)
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    if olderRemaining > 0 {
                        Button {
                            Task { await loadOlder() }
                        } label: {
                            Text(loadingOlder ? "Загрузка..." : "Показать более старые (ещё \(olderRemaining))")
                                .font(.footnote)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    if messages.isEmpty {
                        Text("Сообщений пока нет")
                            .font(.footnote)
                            .foregroundColor(.secondary)
                            .padding()
                    }
                    ForEach(messages) { message in
                        bubble(message)
                    }
                }
                .padding()
            }
            if chatE2E {
                Toggle("Double Ratchet (forward secrecy)", isOn: $ratchetEnabled)
                    .font(.footnote)
                    .padding(.horizontal)
                    .onChange(of: ratchetEnabled) { value in
                        UserDefaults.standard.set(value, forKey: ratchetStorageKey)
                    }
            }
            HStack {
                TextField("Сообщение", text: $input)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { Task { await send() } }
                Button(sending ? "..." : "Отправить") { Task { await send() } }
                    .disabled(sending)
            }
            .padding()
            if !ratchetNote.isEmpty {
                Text(ratchetNote)
                    .font(.footnote)
                    .foregroundColor(.orange)
                    .padding(.horizontal)
            }
            if !status.isEmpty {
                Text(status)
                    .font(.footnote)
                    .foregroundColor(.red)
                    .padding(.horizontal)
            }
        }
        .navigationTitle(chat.title.isEmpty ? "Чат" : chat.title)
        .task { await reload() }
    }
    
    private func bubble(_ message: ApiService.ChatMessage) -> some View {
        let mine = message.senderId == (app.user?.id ?? "")
        return HStack {
            if mine { Spacer(minLength: 48) }
            VStack(alignment: .leading, spacing: 2) {
                Text(texts[message.id] ?? message.content)
                Text(meta(message))
                    .font(.caption2)
                    .foregroundColor(.secondary)
            }
            .padding(10)
            .background(mine ? Color.accentColor.opacity(0.16) : Color.gray.opacity(0.14))
            .cornerRadius(12)
            if !mine { Spacer(minLength: 48) }
        }
    }
    
    private func meta(_ message: ApiService.ChatMessage) -> String {
        let mine = message.senderId == (app.user?.id ?? "")
        var who = mine ? "Я" : (message.senderFirstName.isEmpty ? "Собеседник" : message.senderFirstName)
        if let date = Self.parseDate(message.createdAt) {
            who += " · " + date.formatted(date: .omitted, time: .shortened)
        }
        if e2eMessageIds.contains(message.id) {
            who += " · 🔒"
        }
        if ratchetMessageIds.contains(message.id) {
            who += " · ratchet"
        }
        return who
    }
    
    private func participants() -> [String] {
        var ids: [String] = []
        if let doctor = chat.doctorUserId { ids.append(doctor) }
        if let patient = chat.patientUserId { ids.append(patient) }
        if let me = app.user?.id { ids.append(me) }
        var seen: Set<String> = []
        return ids.filter { seen.insert($0).inserted }
    }
    
    private func reload() async {
        status = ""
        guard let service = app.api else { return }
        do {
            let page = try await service.messagesPage(chatId: chat.id)
            chatKeys = (try? await service.chatKeys(chatId: chat.id)) ?? []
            let covered = Set(chatKeys.map { $0.userId })
            let ids = participants()
            chatE2E = app.e2eEnabled && app.crypto != nil && !ids.isEmpty && ids.allSatisfy { covered.contains($0) }
            ratchetEnabled = (UserDefaults.standard.object(forKey: ratchetStorageKey) as? Bool) ?? false
            messages = page.rows
            olderRemaining = max(0, page.total - page.rows.count)
            let decoded = decode(page.rows)
            texts = decoded.texts
            e2eMessageIds = decoded.e2eIds
            ratchetMessageIds = decoded.ratchetIds
        } catch {
            status = "Ошибка загрузки: " + apiErrorMessage(error)
        }
    }
    
    // Расшифровка страницы (используется и reload, и loadOlder): тексты и
    // множества id E2E/ratchet-сообщений; ошибка элемента — честная плашка.
    private func decode(_ list: [ApiService.ChatMessage]) -> (texts: [String: String], e2eIds: Set<String>, ratchetIds: Set<String>) {
        var decoded: [String: String] = [:]
        var encryptedIds: Set<String> = []
        var ratchetIds: Set<String> = []
        for message in list {
            if let rawEnvelope = message.e2eEnvelope {
                encryptedIds.insert(message.id)
                if let envelope = CryptoService.envelopeFrom(rawEnvelope),
                   let cryptoService = app.crypto,
                   let plaintext = cryptoService.openEnvelope(envelope) {
                    if let unwrapped = ratchetUnwrap(plaintext, senderUserId: message.senderId) {
                        decoded[message.id] = unwrapped.text
                        if unwrapped.isRatchet {
                            ratchetIds.insert(message.id)
                        }
                    } else {
                        decoded[message.id] = plaintext
                    }
                } else {
                    decoded[message.id] = "🔒 Зашифровано (E2E): нет бокса для ключа этого устройства"
                }
            } else {
                decoded[message.id] = message.content
            }
        }
        return (decoded, encryptedIds, ratchetIds)
    }
    
    // Длинные чаты: старшая страница по курсору createdAt самого старого
    // загруженного (LazyVStack виртуализует ячейки сам; препенд в массив).
    private func loadOlder() async {
        guard !loadingOlder else { return }
        guard let service = app.api else { return }
        guard let oldest = messages.first else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let page = try await service.messagesPage(chatId: chat.id, before: oldest.createdAt)
            if page.rows.isEmpty {
                olderRemaining = 0
                return
            }
            let decoded = decode(page.rows)
            for (id, text) in decoded.texts { texts[id] = text }
            e2eMessageIds.formUnion(decoded.e2eIds)
            ratchetMessageIds.formUnion(decoded.ratchetIds)
            messages.insert(contentsOf: page.rows, at: 0)
            olderRemaining = max(0, page.total - page.rows.count)
        } catch {
            status = "Ошибка загрузки: " + apiErrorMessage(error)
        }
    }
    
    private func send() async {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !sending else { return }
        guard let service = app.api else { return }
        guard chatE2E else {
            status = "У собеседника нет ключа шифрования, сообщение не отправлено"
            return
        }
        sending = true
        status = ""
        ratchetNote = ""
        var outgoing = text
        if chatE2E, ratchetEnabled {
            if let payload = ratchetPayload(text) {
                outgoing = payload
            }
        }
        do {
            guard let envelope = buildEnvelope(outgoing) else {
                status = "У собеседника нет ключа шифрования, сообщение не отправлено"
                sending = false
                return
            }
            try await service.send(chatId: chat.id, content: "", envelope: envelope)
            input = ""
            await reload()
        } catch let apiError as ApiError where apiError.status == 402 {
            status = "Лимит сообщений тарифа исчерпан (402): пополните счёт"
        } catch {
            status = "Не отправлено: " + apiErrorMessage(error)
        }
        sending = false
    }
    
    // Ratchet is pairwise. Group chats keep the shared x25519-box envelope.
    private func peerKey() -> ApiService.ChatKey? {
        guard let me = app.user?.id else { return nil }
        let remoteKeys = chatKeys.filter { $0.userId != me }
        let remoteUsers = Set(remoteKeys.map { $0.userId })
        guard remoteUsers.count == 1, let remoteUserId = remoteUsers.first else { return nil }
        return remoteKeys.last(where: { $0.userId == remoteUserId })
    }

    private func ratchetPayload(_ text: String) -> String? {
        guard let crypto = app.crypto,
              let pair = try? crypto.getOrCreateKeyPair(),
              let peer = peerKey() else {
            ratchetNote = "Ratchet доступен только для одного собеседника с активным ключом — отправлено обычным E2E-конвертом"
            return nil
        }
        do {
            let state = try RatchetService.shared.ensureSession(chatId: chat.id, myPair: pair, remoteKey: peer)
            let wire = try RatchetService.shared.encrypt(
                chatId: chat.id, remoteUserId: peer.userId, remoteKeyId: peer.keyId,
                plaintext: Data(text.utf8), state: state)
            let payload: [String: Any] = ["t": "r1", "k": pair.keyId, "w": wire.base64EncodedString()]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let json = String(data: data, encoding: .utf8) { return json }
            ratchetNote = "Ratchet: payload не собрался — отправлено обычным E2E-конвертом"
            return nil
        } catch {
            ratchetNote = "Ratchet не удалось использовать — отправлено стандартное E2E-сообщение"
            return nil
        }
    }

    private func ratchetUnwrap(_ plaintext: String, senderUserId: String) -> (text: String, isRatchet: Bool)? {
        guard let data = plaintext.data(using: .utf8) else { return nil }
        let object: [String: Any]
        do {
            guard let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
            object = parsed
        } catch {
            let looksLikeRatchet = plaintext.range(of: #""t"\s*:\s*"r1""#, options: .regularExpression) != nil
            return looksLikeRatchet ? ("🔒 Ratchet-сообщение повреждено", true) : nil
        }
        guard object["t"] as? String == "r1" else { return nil }
        guard let senderKeyId = object["k"] as? String,
              let wireB64 = object["w"] as? String,
              let wire = Data(base64Encoded: wireB64) else {
            return ("🔒 Ratchet-сообщение повреждено", true)
        }
        guard let crypto = app.crypto,
              let pair = try? crypto.getOrCreateKeyPair(),
              let remoteKey = chatKeys.first(where: {
                  $0.userId == senderUserId && $0.keyId == senderKeyId
              }) else {
            return ("🔒 Ratchet-сообщение: нет ключа отправителя в реестре чата", true)
        }
        do {
            let state = try RatchetService.shared.ensureSession(chatId: chat.id, myPair: pair, remoteKey: remoteKey)
            let plain = try RatchetService.shared.decrypt(
                chatId: chat.id, remoteUserId: senderUserId, remoteKeyId: senderKeyId,
                wire: wire, state: state)
            return (String(data: plain, encoding: .utf8) ?? "🔒 Ratchet: не удалось прочитать текст", true)
        } catch {
            return ("🔒 Ratchet-сообщение не расшифровано (сессия не совпала)", true)
        }
    }

    // Конверт: бокс на КАЖДОЕ активное устройство участника (а не только на
    // последний ключ), иначе второе устройство не прочитает сообщение.
    private func buildEnvelope(_ text: String) -> E2EEnvelope? {
        guard let crypto = app.crypto else { return nil }
        var latest: [String: ApiService.ChatKey] = [:]
        for key in chatKeys {
            latest[key.userId] = key
        }
        let ids = participants()
        var recipients: [(userId: String, keyId: String, publicKeyB64: String)] = []
        for userId in ids {
            let devices = chatKeys.filter { $0.userId == userId && !$0.publicKey.isEmpty }
            let chosen = devices.isEmpty ? (latest[userId].map { [$0] } ?? []) : devices
            for key in chosen {
                recipients.append((userId, key.keyId, key.publicKey))
            }
        }
        guard ids.allSatisfy({ latest[$0] != nil }) else { return nil }
        return crypto.buildEnvelope(plaintext: text, recipients: recipients)
    }
    
    private static let fractionalFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    
    private static let plainFormatter = ISO8601DateFormatter()
    
    private static func parseDate(_ raw: String) -> Date? {
        guard !raw.isEmpty else { return nil }
        return fractionalFormatter.date(from: raw) ?? plainFormatter.date(from: raw)
    }
}
