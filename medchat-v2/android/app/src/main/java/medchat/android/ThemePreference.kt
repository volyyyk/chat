package medchat.android

import android.content.Context

/**
 * Выбор темы пользователем: светлая, тёмная или как в системе.
 * Хранится в SharedPreferences, применяется при следующем запуске.
 */
object ThemePreference {
    const val SYSTEM = "system"
    const val LIGHT = "light"
    const val DARK = "dark"

    private const val PREFS = "medchat_settings"
    private const val KEY = "theme_mode"

    fun read(context: Context): String {
        val saved = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, SYSTEM)
        return if (saved == LIGHT || saved == DARK) saved else SYSTEM
    }

    fun write(context: Context, mode: String) {
        val value = if (mode == LIGHT || mode == DARK) mode else SYSTEM
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, value).apply()
    }
}
