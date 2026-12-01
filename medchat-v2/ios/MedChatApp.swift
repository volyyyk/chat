import SwiftUI

enum AppStateError: Error, LocalizedError {
    case secureStorage
    var errorDescription: String? { "Не удалось безопасно сохранить данные сессии." }
}

// MedChat iOS — каркас SwiftUI-клиента (этап 3 ч.2 ROADMAP_NATIVE).
// Зеркалирует desktop-клиент (medchat-v2/desktop/ui/index.html):
// connect (адрес сервера, GET /health) → login (POST /api/auth/login,
// accessToken в Keychain, refresh сознательно не хранится) → main
// (чаты + переписка, E2E-конверты x25519-box при полном покрытии ключами).
// Сборка в Xcode — README_IOS.md; склейка Double Ratchet сделана
// (этап 7: RatchetService + ChatView — зеркало desktop).

enum AppScreen {
    case connect
    case login
    case main
}

@MainActor
final class AppState: ObservableObject {
    @Published var screen: AppScreen = .connect
    @Published var server: String = ""
    @Published var user: ApiService.UserProfile?
    @Published var lastError: String = ""
    @Published var e2eEnabled = false
    
    // Шарик-загрузчик: анимация подключения/входа (минимум 5 секунд).
    // Реальная работа может завершиться раньше, тогда вид загрузки
    // держится до 5 секунд; «Перейти дальше» переключает экран.
    @Published var loaderRun = 0
    @Published var loaderActive = false
    @Published var loaderComplete = false
    @Published var loaderFailed = false
    var loaderNext: AppScreen?
    
    var api: ApiService?
    var crypto: CryptoService?
    
    init() {
        let savedServer = KeychainStore.get("server") ?? ""
        let savedToken = KeychainStore.get("token") ?? ""
        if !savedServer.isEmpty {
            server = savedServer
        }
        if !savedServer.isEmpty && !savedToken.isEmpty {
            _ = Task { await restoreSession(token: savedToken) }
        } else if !savedServer.isEmpty {
            screen = .login
        }
    }
    
    private func restoreSession(token: String) async {
        let service = ApiService(baseUrl: server)
        service.token = token
        wireUnauthorized(service)
        do {
            let profile = try await service.me()
            api = service
            user = profile
            try await ensureE2EKey()
            screen = .main
        } catch {
            service.token = nil
            KeychainStore.delete("token")
            api = nil
            user = nil
            crypto = nil
            e2eEnabled = false
            lastError = "Не удалось восстановить защищённую сессию: " + apiErrorMessage(error)
            screen = .login
        }
    }
    
    func connect(to rawUrl: String) async {
        lastError = ""
        let normalized = ApiService.normalize(rawUrl)
        guard !normalized.isEmpty else {
            lastError = "Введите адрес сервера"
            return
        }
        loaderRun += 1
        loaderComplete = false
        loaderFailed = false
        loaderActive = true
        loaderNext = .login
        let probe = ApiService(baseUrl: normalized)
        do {
            try await probe.health()
        } catch {
            loaderFailed = true
            lastError = "Сервер недоступен: " + apiErrorMessage(error)
            return
        }
        server = normalized
        KeychainStore.set(normalized, key: "server")
        loaderComplete = true
    }
    
    func login(email: String, password: String) async {
        lastError = ""
        guard !email.isEmpty, !password.isEmpty else {
            lastError = "Введите email и пароль"
            return
        }
        loaderRun += 1
        loaderComplete = false
        loaderFailed = false
        loaderActive = true
        loaderNext = .main
        let service = ApiService(baseUrl: server)
        do {
            let profile = try await service.login(email: email, password: password)
            guard KeychainStore.set(service.token ?? "", key: "token"),
                  KeychainStore.set(email, key: "email") else {
                throw AppStateError.secureStorage
            }
            wireUnauthorized(service)
            api = service
            user = profile
            try await ensureE2EKey()
            loaderComplete = true
        } catch {
            service.token = nil
            KeychainStore.delete("token")
            api = nil
            user = nil
            crypto = nil
            e2eEnabled = false
            loaderFailed = true
            lastError = "Ошибка входа: " + apiErrorMessage(error)
        }
    }
    
    // Пара ключей устройства в Keychain + регистрация ПУБЛИЧНОГО ключа
    // (POST /api/keys, upsert по (userId, keyId)). Если ключ не сохранён
    // или не зарегистрирован, вход/восстановление сессии завершается ошибкой;
    // plaintext fallback запрещён.
    func ensureE2EKey() async throws {
        crypto = nil
        e2eEnabled = false
        guard let profile = user, let service = api else { throw AppStateError.secureStorage }
        let cryptoService = CryptoService(userId: profile.id)
        let pair = try cryptoService.getOrCreateKeyPair()
        try await service.registerKey(keyId: pair.keyId, publicKey: pair.publicKeyB64)
        crypto = cryptoService
        e2eEnabled = true
    }
    
    func logout() {
        api?.token = nil
        KeychainStore.delete("token")
        api = nil
        user = nil
        crypto = nil
        e2eEnabled = false
        lastError = ""
        screen = .login
    }
    
    private func wireUnauthorized(_ service: ApiService) {
        service.onUnauthorized = { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                service.token = nil
                KeychainStore.delete("token")
                self.api = nil
                self.user = nil
                self.crypto = nil
                self.e2eEnabled = false
                self.lastError = "Сессия истекла, войдите заново"
                self.screen = .login
            }
        }
    }
}

@main
struct MedChatApp: App {
    @StateObject private var appState = AppState()
    
    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(appState)
        }
    }
}

struct RootView: View {
    @EnvironmentObject var app: AppState
    @AppStorage("themeMode") private var themeMode = ThemeMode.system.rawValue

    var body: some View {
        content
            .preferredColorScheme(ThemeMode(rawValue: themeMode)?.colorScheme)
    }

    private var content: some View {
        ZStack {
            switch app.screen {
            case .connect:
                ConnectView()
            case .login:
                LoginView()
            case .main:
                ChatListView()
            }
            if app.loaderActive {
                LoaderBallView(
                    runId: app.loaderRun,
                    complete: app.loaderComplete,
                    failed: app.loaderFailed,
                    onError: {
                        app.loaderFailed = false
                        app.loaderActive = false
                    },
                    onProceed: {
                        if let next = app.loaderNext {
                            app.screen = next
                        }
                        app.loaderActive = false
                    })
            }
        }
    }
}

