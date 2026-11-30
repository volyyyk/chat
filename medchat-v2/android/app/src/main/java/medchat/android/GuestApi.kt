package medchat.android

import org.json.JSONObject

// Гостевой вход по QR-инвайту внутри приложения (этап «нативный гостевой
// чат», блокер альфы): тот же контракт, что у web /connect —
// GET /api/guest/invites/:token (превью) и POST /api/guest/join
// (создание гостевой сессии, 152-ФЗ: consent обязателен).
data class GuestInvitePreview(
    val valid: Boolean,
    val expired: Boolean,
    val alreadyUsed: Boolean,
    val doctorName: String,
    val clinicName: String?,
    val specialties: List<String>
)

private val INVITE_TOKEN_RE = Regex("^[0-9a-fA-F]{64}$")

// Токен из ссылки вида https://сайт/connect?token=<64 hex> или из «сырого»
// 64-символьного hex (QR без URL). null — ссылка не medchat-инвайт.
fun parseGuestInviteToken(raw: String): String? {
    val trimmed = raw.trim()
    if (INVITE_TOKEN_RE.matches(trimmed)) return trimmed.lowercase()
    val uri = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return null
    if (uri.scheme !in listOf("http", "https") || uri.host.isNullOrBlank()) return null
    val query = uri.rawQuery ?: return null
    val token = query.split("&").mapNotNull { part ->
        val separator = part.indexOf('=')
        if (separator <= 0) null else part.substring(0, separator) to part.substring(separator + 1)
    }.firstOrNull { (name, _) -> name == "token" }?.second ?: return null
    return token.takeIf { INVITE_TOKEN_RE.matches(it) }?.lowercase()
}

fun ApiService.previewGuestInvite(token: String): GuestInvitePreview {
    val json = request("/api/guest/invites/" + token, authorized = false)
    val doctor = json.optJSONObject("doctor") ?: JSONObject()
    val specialties = doctor.optJSONArray("specialties")?.let { rows ->
        (0 until rows.length()).mapNotNull { index ->
            rows.optString(index).takeIf { it.isNotBlank() }
        }
    } ?: emptyList()
    return GuestInvitePreview(
        valid = json.optBoolean("valid"),
        expired = json.optBoolean("expired"),
        alreadyUsed = json.optBoolean("alreadyUsed"),
        doctorName = doctor.optString("fullName").ifBlank { "Врач" },
        clinicName = doctor.optJSONObject("clinic")?.optString("name")?.takeIf { it.isNotBlank() },
        specialties = specialties
    )
}

// Одноразовое погашение инвайта: сервер сам создаёт гостевого пациента и чат
// и возвращает обычные JWT, поэтому дальше работает штатный путь сессии.
fun ApiService.joinAsGuest(
    token: String,
    firstName: String,
    lastName: String,
    consent: Boolean
): UserProfile {
    val body = JSONObject().put("token", token).put("consent", consent)
    if (firstName.isNotBlank()) body.put("firstName", firstName.trim())
    if (lastName.isNotBlank()) body.put("lastName", lastName.trim())
    val json = request("/api/guest/join", "POST", body, authorized = false)
    // Сервер отдаёт сессию и как accessToken (мобильный транспорт), и как
    // token (контракт tests/security/guestInvite.test.js) — принимаем оба.
    val accessToken = json.optString("accessToken").ifBlank { json.optString("token") }
    if (accessToken.isEmpty()) {
        ApiLog.record("POST /api/guest/join -> в ответе нет accessToken")
        throw ApiError(0, "сервер не вернул accessToken")
    }
    setSession(accessToken, json.optString("refreshToken").takeIf { it.isNotBlank() })
    ApiLog.record("POST /api/guest/join -> guest session created")
    return parseUser(json.optJSONObject("user") ?: JSONObject())
}
