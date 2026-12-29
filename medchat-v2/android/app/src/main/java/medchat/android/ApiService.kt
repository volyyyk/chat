// REST-клиент сервера Loomed (зеркало iOS ApiService.swift, контракты —
// readme_for_AI.md §5):
//   GET  /health
//   POST /api/auth/login → { user, accessToken, refreshToken }
//   POST /api/auth/refresh → rotates accessToken + refreshToken automatically
//   GET  /api/auth/me → sanitizeUser
//   GET  /api/chats?limit=50 → { data: [ { id, chatId, title, ... } ] }
//   GET  /api/chats/:id/messages?limit=50 → { data: [Message] } (хронология)
//   POST /api/chats/:id/messages → 201 Message / 402 PAYMENT_REQUIRED
//   GET  /api/chats/:id/keys → { data: [ChatKey] } (активные ключи)
//   GET  /api/chats/:id/participants → [ { userId, user } ]
//   POST /api/chats/invites → { inviteUrl, qrImage, expiresAt, doctor }
//   POST /api/keys { keyId, publicKey, algorithm, deviceName } (upsert)
// Access token обновляется через сохранённый refresh token. При 401 клиент
// один раз пробует /api/auth/refresh и повторяет исходный запрос; при отказе
// refresh token очищается и UI возвращается на экран входа. Оба токена
// сохраняются в SecureStore и ротируются при успешном refresh.
// Чистый JVM (HttpURLConnection + org.json платформы Android), без
// androidx/Compose. UI-слой — MedchatApp.kt; Compose compile-only job
// проверяет UI на feature-ветках без сборки APK.

package medchat.android

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

private fun safeLogPath(path: String): String =
    path.substringBefore('?').replace(Regex("(/api/chats/)(?!invites(?:/|$))[^/]+"), "$1…")

class ApiError(val status: Int, message: String) : Exception(message)

// Диагностический журнал сетевых запросов (in-memory, последние 500 записей).
// Его показывает кнопка «Логи» на экранах подключения/входа; журнал можно
// скопировать в буфер одним нажатием, чтобы понять, где и когда произошёл сбой.
object ApiLog {
    private const val MAX = 500
    private val rows = ArrayDeque<String>()

    private fun redact(line: String): String {
        var safe = line
        safe = safe.replace(Regex("(?i)Bearer\\s+[^\\s,;]+"), "Bearer [redacted]")
        safe = safe.replace(
            Regex("(?i)(access[_-]?token|refresh[_-]?token|token|password|secret|authorization)\\s*[:=]\\s*[^\\s,;]+"),
            "$1=[redacted]")
        safe = safe.replace(Regex("\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b"), "[jwt]")
        safe = safe.replace(Regex("[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}", RegexOption.IGNORE_CASE), "[email]")
        safe = safe.replace(Regex("(?<!\\d)\\+?\\d[\\d ()-]{7,}\\d(?!\\d)"), "[phone]")
        safe = safe.replace(Regex("\\b[0-9a-f]{32,}\\b", RegexOption.IGNORE_CASE), "[id]")
        safe = safe.replace(Regex("(/api/chats/)[^/?\\s]+"), "$1…")
        safe = safe.replace(Regex("(/api/guest/invites/)[^/?\\s]+"), "$1…")
        return safe.take(500)
    }

    @Synchronized
    fun record(line: String) {
        val ts = java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", java.util.Locale.US).format(java.util.Date())
        rows.addLast(ts + " " + redact(line))
        while (rows.size > MAX) rows.removeFirst()
    }

    @Synchronized
    fun snapshot(): List<String> = rows.toList()

    @Synchronized
    fun clear() = rows.clear()
}

data class UserProfile(
    val id: String,
    val email: String,
    val firstName: String,
    val lastName: String,
    val role: String) {
    val displayName: String
        get() {
            val name = (firstName + " " + lastName).trim()
            if (name.isNotEmpty()) {
                return if (role.isEmpty()) name else name + " · " + role
            }
            return if (role.isEmpty()) email else email + " · " + role
        }
}

// id — UUID primary key used by all /api/chats/:id/* endpoints.
// chatId — external/display identifier only; never use it as a REST resource ID.
data class ChatSummary(
    val id: String,
    val chatId: String,
    val title: String,
    val specialty: String,
    val lastMessageText: String,
    val lastMessageAt: String,
    val doctorUserId: String?,
    val patientUserId: String?)

data class ChatMessage(
    val id: String,
    val content: String,
    val type: String,
    val senderId: String,
    val senderFirstName: String,
    val createdAt: String,
    val e2eEnvelope: JSONObject?)

data class ChatKey(
    val userId: String,
    val keyId: String,
    val publicKey: String,
    val algorithm: String,
    val deviceName: String)

data class ChatInvite(
    val inviteUrl: String,
    val qrImage: String,
    val expiresAt: String,
    val doctorName: String)

class ApiService private constructor(val baseUrl: String) {

    private data class SessionState(
        val accessToken: String?,
        val refreshToken: String?,
        val generation: Long
    )

    private val sessionLock = Any()
    @Volatile
    private var sessionState = SessionState(null, null, 0)

    val token: String?
        get() = sessionState.accessToken
    val refreshToken: String?
        get() = sessionState.refreshToken
    var onUnauthorized: (() -> Unit)? = null

    fun setSession(accessToken: String?, refresh: String?) {
        synchronized(sessionLock) {
            sessionState = SessionState(accessToken, refresh, sessionState.generation + 1)
        }
    }

    // A logout invalidates in-flight refreshes without waiting for network I/O.
    fun clearSession() {
        synchronized(sessionLock) {
            sessionState = SessionState(null, null, sessionState.generation + 1)
        }
    }

    companion object {
        fun connect(rawUrl: String): ApiService {
            val service = ApiService(normalize(rawUrl))
            ApiLog.record("API server configured: " + service.baseUrl)
            return service
        }

        fun normalize(raw: String): String {
            val value = raw.trim()
            require(value.isNotEmpty()) { "Укажите адрес сервера." }
            val uri = try {
                java.net.URI(value)
            } catch (e: java.net.URISyntaxException) {
                throw IllegalArgumentException("Некорректный адрес сервера.", e)
            }
            val scheme = uri.scheme?.lowercase(java.util.Locale.ROOT)
            require(scheme == "https" || scheme == "http") {
                "Адрес сервера должен начинаться с https:// (или http:// для debug-сервера)."
            }
            require(!uri.host.isNullOrBlank()) { "В адресе сервера не найдено имя хоста." }
            require(uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null) {
                "Адрес сервера не должен содержать логин, пароль, параметры или fragment."
            }
            require(uri.rawPath.isNullOrEmpty() || uri.rawPath == "/") {
                "Укажите только адрес сервера без пути API."
            }
            require(uri.port == -1 || uri.port in 1..65535) { "Некорректный порт сервера." }
            return uri.toASCIIString().trimEnd('/')
        }

        // id в JSON может прийти строкой или числом — нормализуем в String.
        // org.json optString() turns JSON null into the literal "null"; treat it as empty.
        private fun strOrEmpty(obj: JSONObject, key: String): String =
            if (obj.isNull(key)) "" else obj.optString(key)

        private fun anyId(value: Any?): String? = when (value) {
            null -> null
            is String -> value
            else -> value.toString()
        }
    }

    @Throws(ApiError::class)
    fun request(
        path: String,
        method: String = "GET",
        body: JSONObject? = null,
        authorized: Boolean = true
    ): JSONObject = requestInternal(path, method, body, authorized, retried = false)

    private fun requestInternal(
        path: String,
        method: String,
        body: JSONObject?,
        authorized: Boolean,
        retried: Boolean,
        expectedGeneration: Long? = null
    ): JSONObject {
        val startedAt = System.currentTimeMillis()
        val sessionAtStart = sessionState
        if (expectedGeneration != null && sessionAtStart.generation != expectedGeneration) {
            throw ApiError(401, "Сессия изменилась во время запроса. Повторите действие.")
        }
        try {
            val (status, json) = doRequest(
                path, method, body, authorized,
                accessToken = sessionAtStart.accessToken)
            if (authorized && sessionState.generation != sessionAtStart.generation) {
                throw ApiError(401, "Сессия изменилась во время запроса. Повторите действие.")
            }
            ApiLog.record(method + " " + safeLogPath(path) + " -> HTTP " + status + " ok (" + (System.currentTimeMillis() - startedAt) + " ms)")
            return json
        } catch (e: ApiError) {
            // Server error bodies may echo user-controlled or clinical data; keep logs metadata-only.
            ApiLog.record(method + " " + safeLogPath(path) + " -> HTTP " + e.status + " (" + (System.currentTimeMillis() - startedAt) + " ms)")
            if (authorized && e.status == 401 && !retried) {
                val refreshed = try {
                    refreshSession(sessionAtStart)
                } catch (refreshError: ApiError) {
                    ApiLog.record("AUTH refresh temporarily failed; see on-screen error")
                    throw refreshError
                }
                if (refreshed) {
                    ApiLog.record("AUTH refresh succeeded; retrying " + method + " " + safeLogPath(path))
                    return requestInternal(
                        path, method, body, authorized,
                        retried = true,
                        expectedGeneration = sessionAtStart.generation)
                }
            }
            if (authorized && e.status == 401 && sessionState.generation == sessionAtStart.generation) {
                clearSession()
                onUnauthorized?.invoke()
            }
            throw e
        } catch (e: java.net.SocketTimeoutException) {
            ApiLog.record(method + " " + safeLogPath(path) + " -> таймаут после " + (System.currentTimeMillis() - startedAt) + " ms")
            throw ApiError(0, "таймаут: " + baseUrl + " не ответил за 15 с. Сервер запущен (кнопка «Запустить» в приложении сервера) и не выгружен системой?")
        } catch (e: java.net.ConnectException) {
            ApiLog.record(method + " " + safeLogPath(path) + " -> соединение отклонено")
            throw ApiError(0, "соединение отклонено: на " + baseUrl + " никто не слушает. Сервер не запущен или остановлен")
        } catch (e: java.io.IOException) {
            ApiLog.record(method + " " + safeLogPath(path) + " -> network I/O error")
            throw ApiError(0, "сетевая ошибка: " + (e.message ?: "unknown"))
        }
    }

    @Synchronized
    private fun refreshSession(observed: SessionState): Boolean {
        val current = sessionState
        if (current.generation != observed.generation) return false
        // Another request from the same login generation already rotated it.
        if (current.accessToken != observed.accessToken && !current.accessToken.isNullOrBlank()) {
            return true
        }
        val currentRefreshToken = current.refreshToken?.takeIf { it.isNotBlank() } ?: return false
        return try {
            val (_, json) = doRequest(
                "/api/auth/refresh",
                "POST",
                JSONObject().put("refreshToken", currentRefreshToken),
                authorized = false)
            val newAccessToken = json.optString("accessToken")
            val newRefreshToken = json.optString("refreshToken")
            if (newAccessToken.isBlank()) {
                ApiLog.record("POST /api/auth/refresh -> response has no accessToken")
                false
            } else {
                val nextRefreshToken = newRefreshToken.takeIf { it.isNotBlank() } ?: currentRefreshToken
                synchronized(sessionLock) {
                    val latest = sessionState
                    if (latest.generation != observed.generation) return false
                    if (latest.accessToken != observed.accessToken && !latest.accessToken.isNullOrBlank()) {
                        return true
                    }
                    if (!SecureStore.setAll(mapOf(
                        "token" to newAccessToken,
                        "refreshToken" to nextRefreshToken
                    ))) {
                        // The server rotated its refresh token; if it cannot be
                        // committed locally, discard the session rather than
                        // retain credentials that will fail after process restart.
                        sessionState = SessionState(null, null, latest.generation + 1)
                        SecureStore.deleteAll(setOf("token", "refreshToken"))
                        onUnauthorized?.invoke()
                        throw ApiError(0, "Не удалось безопасно сохранить обновлённую сессию на устройстве.")
                    }
                    sessionState = SessionState(newAccessToken, nextRefreshToken, latest.generation)
                }
                ApiLog.record("POST /api/auth/refresh -> rotated session")
                true
            }
        } catch (error: ApiError) {
            // Сервер отклонил refresh-запрос как клиентскую ошибку (недействительный,
            // отозванный или просроченный токен, неактивный аккаунт). Временные
            // ошибки (таймаут, лимит запросов, 5xx, сеть) пробрасываем, чтобы
            // не разлогинивать пользователя при недоступности сервера.
            if (error.status in 400..499 && error.status != 408 && error.status != 429) {
                ApiLog.record("POST /api/auth/refresh -> refresh token rejected (HTTP " + error.status + ")")
                false
            } else {
                throw error
            }
        } catch (error: java.net.SocketTimeoutException) {
            throw ApiError(0, "Не удалось обновить сессию: сервер не ответил за 15 секунд.")
        } catch (error: java.net.ConnectException) {
            throw ApiError(0, "Не удалось обновить сессию: сервер недоступен.")
        } catch (error: java.io.IOException) {
            throw ApiError(0, "Не удалось обновить сессию: " + (error.message ?: "сетевая ошибка"))
        }
    }

    @Throws(ApiError::class)
    private fun doRequest(
        path: String,
        method: String,
        body: JSONObject?,
        authorized: Boolean,
        accessToken: String? = null
    ): Pair<Int, JSONObject> {
        val connection = URL(baseUrl + path).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            // Do not forward bearer credentials through an untrusted redirect.
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 15000
            connection.readTimeout = 15000
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            if (authorized) {
                accessToken?.let { connection.setRequestProperty("Authorization", "Bearer " + it) }
            }
            if (body != null) {
                connection.doOutput = true
                connection.outputStream.use { stream ->
                    stream.write(body.toString().toByteArray(Charsets.UTF_8))
                }
            }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            val json = if (text.isNotEmpty()) {
                try {
                    if (text.trimStart().startsWith("[")) {
                        // Некоторые REST endpoints (например /participants) возвращают
                        // массив верхнего уровня. Оборачиваем его, чтобы общий клиент
                        // не терял список участников при разборе ответа.
                        JSONObject().put("data", JSONArray(text))
                    } else {
                        JSONObject(text)
                    }
                } catch (e: Exception) {
                    JSONObject()
                }
            } else {
                JSONObject()
            }
            if (status !in 200..299) {
                // Сервер присылает причину в "error" (иногда в "message"):
                // без этого пользователь видит голое "HTTP 401" вместо причины.
                val message = json.optString("error").ifEmpty { json.optString("message") }.ifEmpty { "HTTP " + status }
                throw ApiError(status, message)
            }
            return Pair(status, json)
        } finally {
            connection.disconnect()
        }
    }

    fun health() {
        val json = request("/health", authorized = false)
        // Проверяем, что это действительно Loomed-сервер, а не чужой сервис,
        // случайно слушающий тот же порт (иначе «подключение» проходит
        // успешно, а вход потом непонятно почему падает).
        if (json.optString("status") != "ok") {
            ApiLog.record("GET /health -> на " + baseUrl + " отвечает не Loomed-сервер (нет status=ok)")
            throw ApiError(0, "на " + baseUrl + " отвечает не Loomed-сервер (нет status=ok)")
        }
    }

    fun login(email: String, password: String): UserProfile {
        val body = JSONObject().put("email", email).put("password", password)
        val json = request("/api/auth/login", "POST", body, authorized = false)
        val accessToken = json.optString("accessToken")
        if (accessToken.isEmpty()) {
            ApiLog.record("POST /api/auth/login -> в ответе нет accessToken")
            throw ApiError(0, "сервер не вернул accessToken")
        }
        setSession(accessToken, json.optString("refreshToken").takeIf { it.isNotBlank() })
        return parseUser(json.optJSONObject("user") ?: JSONObject())
    }

    fun me(): UserProfile = parseUser(request("/api/auth/me"))

    // Создать серверное QR-приглашение пациента. QR всегда содержит
    // одноразовый серверный токен /connect?token=..., а не устаревший JSON
    // с doctorId/clinicId.
    fun createInvite(expiresInDays: Int = 7): ChatInvite {
        val json = request(
            "/api/chats/invites",
            "POST",
            JSONObject().put("expiresInDays", expiresInDays))
        val doctor = json.optJSONObject("doctor") ?: JSONObject()
        val invite = ChatInvite(
            inviteUrl = json.optString("inviteUrl"),
            qrImage = json.optString("qrImage"),
            expiresAt = json.optString("expiresAt"),
            doctorName = doctor.optString("fullName"))
        if (invite.inviteUrl.isBlank() || invite.qrImage.isBlank()) {
            throw ApiError(0, "Сервер не вернул QR-приглашение. Проверьте FRONTEND_URL и повторите.")
        }
        ApiLog.record("POST /api/chats/invites -> invitation created; expires=" + invite.expiresAt)
        return invite
    }

    fun chats(limit: Int = 50): List<ChatSummary> {
        val rows = request("/api/chats?limit=" + limit).optJSONArray("data") ?: JSONArray()
        return (0 until rows.length()).map { index ->
            val row = rows.getJSONObject(index)
            ChatSummary(
                id = anyId(row.opt("id")) ?: "",
                chatId = anyId(row.opt("chatId")) ?: anyId(row.opt("id")) ?: "",
                title = strOrEmpty(row, "title").ifEmpty { strOrEmpty(row, "doctorName") },
                specialty = strOrEmpty(row, "specialty").ifEmpty { row.optJSONObject("doctor")?.let { strOrEmpty(it, "specialty") }.orEmpty() },
                lastMessageText = strOrEmpty(row, "lastMessageText"),
                lastMessageAt = strOrEmpty(row, "lastMessageAt"),
                doctorUserId = participantId(row.opt("doctor")),
                patientUserId = participantId(row.opt("patient")))
        }
    }

    // Страница истории (длинные чаты): rows — хронология, total — сколько
    // сообщений под выборкой курсора before (или всего чата без курсора);
    // клиенту остаётся remaining = max(0, total - rows.size).
    class MessagesPage(val rows: List<ChatMessage>, val total: Int)

    fun messagesPage(chatId: String, limit: Int = 50, before: String? = null): MessagesPage {
        var path = "/api/chats/" + chatId + "/messages?limit=" + limit
        if (before != null) {
            path += "&before=" + java.net.URLEncoder.encode(before, "UTF-8")
        }
        val json = request(path)
        val rows = json.optJSONArray("data") ?: JSONArray()
        val parsed = (0 until rows.length()).map { index ->
            val row = rows.getJSONObject(index)
            val metadata = row.optJSONObject("metadata") ?: JSONObject()
            val sender = row.optJSONObject("sender") ?: JSONObject()
            ChatMessage(
                id = anyId(row.opt("id")) ?: ("local-" + index),
                content = row.optString("content"),
                type = row.optString("type").ifEmpty { "text" },
                senderId = anyId(row.opt("senderId")) ?: "",
                senderFirstName = sender.optString("firstName"),
                createdAt = row.optString("createdAt"),
                e2eEnvelope = metadata.optJSONObject("e2e"))
        }
        val total = json.optJSONObject("pagination")?.optInt("total") ?: parsed.size
        return MessagesPage(parsed, total)
    }

    fun messages(chatId: String, limit: Int = 50): List<ChatMessage> = messagesPage(chatId, limit).rows

    // Отправка: при E2E content обязан быть пустым (шифр в envelope);
    // 402 PAYMENT_REQUIRED пробрасывается наверх как ApiError.
    fun send(chatId: String, content: String, envelope: E2EEnvelope? = null) {
        val body = JSONObject()
            .put("content", content)
            .put("type", "text")
            .put("clientType", "android")
        if (envelope != null) {
            body.put("envelope", envelope.json())
        }
        ApiLog.record("POST message target chatId=…" + chatId.takeLast(6))
        request("/api/chats/" + chatId + "/messages", "POST", body)
    }

    // Источник истины для шифрования: серверный список участников чата.
    // /participants возвращает массив верхнего уровня, который doRequest
    // нормализует в { data: [...] }.
    fun chatParticipants(chatId: String): List<String> {
        val rows = request("/api/chats/" + chatId + "/participants")
            .optJSONArray("data") ?: JSONArray()
        val ids = (0 until rows.length()).mapNotNull { index ->
            val row = rows.optJSONObject(index) ?: return@mapNotNull null
            anyId(row.opt("userId"))
                ?: anyId((row.optJSONObject("user") ?: JSONObject()).opt("id"))
        }.distinct()
        ApiLog.record("E2E participants loaded chat=" + chatId.takeLast(6) + " count=" + ids.size)
        return ids
    }

    fun chatKeys(chatId: String): List<ChatKey> {
        val rows = request("/api/chats/" + chatId + "/keys")
            .optJSONArray("data") ?: JSONArray()
        val usable = (0 until rows.length()).mapNotNull { index ->
            val row = rows.getJSONObject(index)
            val userId = anyId(row.opt("userId")) ?: return@mapNotNull null
            val keyId = row.optString("keyId")
            val publicKey = row.optString("publicKey")
            val algorithm = row.optString("algorithm").ifEmpty { "x25519-box" }
            // Этот Android-клиент формирует x25519-box envelope. Olm identity
            // keys нельзя подставлять в него даже если они тоже Curve25519.
            if (keyId.isEmpty() || publicKey.isEmpty() || algorithm != "x25519-box") {
                null
            } else {
                ChatKey(
                    userId = userId,
                    keyId = keyId,
                    publicKey = publicKey,
                    algorithm = algorithm,
                    deviceName = row.optString("deviceName"))
            }
        }
        ApiLog.record("E2E x25519-box keys loaded chat=" + chatId.takeLast(6) + " usable=" + usable.size + " total=" + rows.length())
        return usable
    }

    fun registerKey(keyId: String, publicKey: String) {
        registerX25519Key(keyId, publicKey)
        OlmChat.ensurePublished(this)
    }

    private fun registerX25519Key(keyId: String, publicKey: String) {
        request("/api/keys", "POST", JSONObject()
            .put("keyId", keyId)
            .put("publicKey", publicKey)
            .put("algorithm", "x25519-box")
            .put("deviceName", "android"))
    }

    // --- Olm (olm-v1): реестр ключей, публикация устройства, claim OTK ---

    // Отправка готового конверта olm-v1 (собирает OlmChat).
    fun sendEnvelope(chatId: String, envelope: JSONObject) {
        val body = JSONObject()
            .put("content", "")
            .put("type", "text")
            .put("clientType", "android")
            .put("envelope", envelope)
        ApiLog.record("POST message target chatId=…" + chatId.takeLast(6))
        request("/api/chats/" + chatId + "/messages", "POST", body)
    }

    // Все активные ключи чата (любой алгоритм) — для выбора olm-v1.
    fun allChatKeys(chatId: String): List<ChatKey> {
        val rows = request("/api/chats/" + chatId + "/keys")
            .optJSONArray("data") ?: JSONArray()
        return (0 until rows.length()).mapNotNull { index ->
            val row = rows.getJSONObject(index)
            if (!row.optBoolean("isActive", true)) return@mapNotNull null
            val userId = anyId(row.opt("userId")) ?: return@mapNotNull null
            val keyId = row.optString("keyId")
            val publicKey = row.optString("publicKey")
            if (keyId.isEmpty() || publicKey.isEmpty()) return@mapNotNull null
            ChatKey(
                userId = userId,
                keyId = keyId,
                publicKey = publicKey,
                algorithm = row.optString("algorithm").ifEmpty { "x25519-box" },
                deviceName = row.optString("deviceName"))
        }
    }

    fun olmChatKeys(chatId: String): List<OlmKey> {
        val rows = request("/api/chats/" + chatId + "/keys")
            .optJSONArray("data") ?: JSONArray()
        val usable = (0 until rows.length()).mapNotNull { index ->
            val row = rows.getJSONObject(index)
            val userId = anyId(row.opt("userId")) ?: return@mapNotNull null
            val keyId = row.optString("keyId")
            val publicKey = row.optString("publicKey")
            if (keyId.isEmpty() || publicKey.isEmpty() ||
                row.optString("algorithm") != "olm-v1") {
                null
            } else {
                OlmKey(userId = userId, keyId = keyId, publicKey = publicKey)
            }
        }
        ApiLog.record("E2E olm keys loaded chat=" + chatId.takeLast(6) +
            " usable=" + usable.size + " total=" + rows.length())
        return usable
    }

    fun registerOlmKey(keyId: String, identityKey: String, oneTimeKeys: List<String>) {
        val otks = JSONArray()
        for (otk in oneTimeKeys) otks.put(otk)
        request("/api/keys/olm", "POST", JSONObject()
            .put("keyId", keyId)
            .put("identityKey", identityKey)
            .put("oneTimeKeys", otks)
            .put("deviceName", "android"))
    }

    fun olmOtkCount(keyId: String): Int {
        val data = request("/api/keys/olm/" + keyId + "/otk-count")
            .optJSONObject("data") ?: JSONObject()
        return data.optInt("availableOneTimeKeys", 0)
    }

    // Атомарно забирает один нерасходованный OTK участника чата.
    // Ответ { data: { identityKey, oneTimeKey } }; NO_ONE_TIME_KEYS — ApiError 409.
    fun olmClaim(chatId: String, peerUserId: String, peerKeyId: String, claimId: String): OlmClaim {
        val data = request("/api/chats/" + chatId + "/olm-claim", "POST", JSONObject()
            .put("userId", peerUserId)
            .put("keyId", peerKeyId)
            .put("claimId", claimId))
            .optJSONObject("data") ?: JSONObject()
        val identityKey = data.optString("identityKey")
        val oneTimeKey = data.optString("oneTimeKey")
        if (identityKey.isEmpty() || oneTimeKey.isEmpty()) {
            throw ApiError(0, "olm: неполный ответ olm-claim")
        }
        return OlmClaim(identityKey = identityKey, oneTimeKey = oneTimeKey)
    }

    // ИИ (сервер /api/ai, зеркало web/src/services/aiClient.js и desktop):
    //   GET  /api/ai/models → { data: { enabled, provider, model, ... } }
    //   POST /api/ai/chat-summary { chatId?, messages: [{role,text}], locale, consent: true }
    //        → { data: { summary } }
    //   POST /api/ai/prescription-draft { text } (только врач) → { data: { draft } }
    // Открытый текст уходит на сервер только при явном согласии (consent=true).
    fun aiModels(): JSONObject =
        request("/api/ai/models").optJSONObject("data") ?: JSONObject()

    fun aiChatSummary(messages: JSONArray, chatId: String? = null, locale: String = "ru"): String {
        val body = JSONObject()
            .put("messages", messages)
            .put("locale", locale)
            .put("consent", true)
        if (!chatId.isNullOrBlank()) body.put("chatId", chatId)
        val data = request("/api/ai/chat-summary", "POST", body).optJSONObject("data") ?: JSONObject()
        return data.optString("summary")
    }

    fun aiPrescriptionDraft(text: String): JSONObject {
        val data = request("/api/ai/prescription-draft", "POST", JSONObject().put("text", text))
            .optJSONObject("data") ?: JSONObject()
        val draft = data.optJSONObject("draft")
            ?: throw ApiError(0, "ai: пустой черновик рецепта")
        return draft
    }

    internal fun parseUser(row: JSONObject): UserProfile = UserProfile(
        id = anyId(row.opt("id")) ?: "",
        email = row.optString("email"),
        firstName = row.optString("firstName"),
        lastName = row.optString("lastName"),
        role = row.optString("role"))

    // Участник чата приходит как { userId } или { user: { id } } —
    // зеркально chatParticipants() desktop-клиента.
    private fun participantId(value: Any?): String? {
        val row = value as? JSONObject ?: return null
        anyId(row.opt("userId"))?.let { return it }
        return anyId((row.optJSONObject("user") ?: JSONObject()).opt("id"))
    }
}

