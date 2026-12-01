import SwiftUI

/// Тема оформления: как в системе, светлая или тёмная.
/// Выбор хранится в UserDefaults и применяется ко всему приложению.
enum ThemeMode: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }

    var title: String {
        switch self {
        case .system: return "Как в системе"
        case .light: return "Светлая"
        case .dark: return "Тёмная"
        }
    }

    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

/// Кнопка выбора темы для панели навигации и экранов входа.
struct ThemeMenu: View {
    @AppStorage("themeMode") private var stored = ThemeMode.system.rawValue

    var body: some View {
        Menu {
            ForEach(ThemeMode.allCases) { mode in
                Button {
                    stored = mode.rawValue
                } label: {
                    if stored == mode.rawValue {
                        Label(mode.title, systemImage: "checkmark")
                    } else {
                        Text(mode.title)
                    }
                }
            }
        } label: {
            Image(systemName: "circle.lefthalf.filled")
                .accessibilityLabel("Тема оформления")
        }
    }
}
