package medchat.servermock

import fi.iki.elonen.NanoHTTPD
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Лёгкая эмуляция MedChat API для смоук-тестов клиентов с телефона.
 *
 * Что эмулируется: вход/регистрация (любые данные), список чатов (2 демо),
 * история и отправка сообщений, бесплатное окно нового чата (24 часа,
 * как NEW_CHAT_FREE_HOURS на сервере), pricing, заглушки ключей E2E.
 *
 * Что НЕ эмулируется: БД, персистентность между запусками, реальная
 * E2E-криптография, платежи, файлы, OAuth-провайдеры.
 */
class MockServer(val port: Int, private val onLog: (String) -> Unit) : NanoHTTPD("0.0.0.0", port) {

    private val messages = ConcurrentHashMap<String, CopyOnWriteArrayList<JSONObject>>()
    private val freeUntil = ConcurrentHashMap<String, Long>()
    private val userKeys = ConcurrentHashMap<String, CopyOnWriteArrayList<JSONObject>>()

    // Один процесс mock-сервера обслуживает один тестовый аккаунт за раз.
    @Volatile private var activeUserId = "user-mock-patient"
    @Volatile private var activeEmail = "patient@test.local"

    // Публичный тестовый Curve25519 key fixture (u-coordinate 9).
    // Он НЕ имеет соответствующего пользовательского приватного ключа и
    // никогда не должен использоваться вне локального mock-контура.
    private val mockPeerPublicKey = "CQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="

    private val chats: List<JSONObject> = listOf(
        demoChat("chat-demo-1", "Иванов Алексей Борисович", "Терапевт", System.currentTimeMillis() - 2 * HOUR),
        demoChat("chat-demo-2", "Петрова Мария Сергеевна", "Кардиолог", System.currentTimeMillis() - 72 * HOUR)
    )

    init {
        // Один демо-чат в окне бесплатных сообщений, второй старше 24 часов.
        seedMessages("chat-demo-1")
        seedMessages("chat-demo-2")
        seedMockPeerKey("doctor-mock", "mock-doctor-key")
        seedMockPeerKey("user-mock-patient", "mock-patient-key")
    }

    private fun seedMockPeerKey(userId: String, keyId: String) {
        userKeys[userId] = CopyOnWriteArrayList(listOf(
            JSONObject()
                .put("userId", userId)
                .put("keyId", keyId)
                .put("publicKey", mockPeerPublicKey)
                .put("algorithm", "x25519-box")
                .put("deviceName", "mock-peer-test-only")
                .put("isActive", true)
        ))
    }

    private fun demoChat(id: String, doctor: String, specialty: String, createdAt: Long): JSONObject {
        freeUntil[id] = createdAt + FREE_WINDOW_MS
        return JSONObject()
            .put("id", id)
            .put("doctorName", doctor)
            .put("specialty", specialty)
            .put("status", "active")
            .put("createdAt", iso(createdAt))
            .put("lastMessageAt", iso(createdAt))
            .put("title", doctor)
            .put("lastMessageText", "Здравствуйте! Чем могу помочь?")
            .put("doctor", JSONObject().put("userId", "doctor-mock"))
            .put("patient", JSONObject().put("userId", "user-mock-patient"))
    }

    private fun seedMessages(chatId: String) {
        messages[chatId] = CopyOnWriteArrayList(listOf(
            msg(chatId, "doctor-mock", "Здравствуйте! Чем могу помочь?", System.currentTimeMillis() - HOUR)
        ))
    }

    override fun serve(session: IHTTPSession): Response {
        val method = session.method
        val uri = session.uri ?: "/"
        val startedAt = System.currentTimeMillis()
        if (method == Method.OPTIONS) {
            return cors(NanoHTTPD.newFixedLengthResponse(Response.Status.OK, MIME_JSON, "{}"))
        }
        val response = try {
            route(method, uri, session)
        } catch (e: Exception) {
            // честно пишем причину сбоя обработки, а не только факт запроса
            onLog(method.name + " " + uri + " -> ошибка обработки: " + (e.message ?: "internal error"))
            json(Response.Status.INTERNAL_ERROR, JSONObject()
                .put("success", false)
                .put("message", e.message ?: "internal error"))
        }
        // Честный лог: статус и время каждого ответа, а не только метод и URI.
        onLog(method.name + " " + uri + " -> HTTP " + response.status.requestStatus +
            " (" + (System.currentTimeMillis() - startedAt) + " ms)")
        return response
    }

    private fun route(method: Method, uri: String, session: IHTTPSession): Response {
        if (method == Method.GET && uri == "/") return htmlIndex()
        if (method == Method.GET && uri == "/health") {
            // Контракт настоящего сервера: status на ВЕРХНЕМ уровне ответа
            // ({status:"ok",...}), клиенты сверяют именно его. Раньше status
            // прятался внутри конверта data, и клиент честно отвечал
            // «отвечает не MedChat-сервер (нет status=ok)» и не подключался.
            return json(Response.Status.OK, JSONObject()
                .put("status", "ok")
                .put("mock", true)
                .put("success", true))
        }

        // Fast-fail для websocket-клиентов: иначе engine.io-handshake
        // получал fallback-ответ и клиент висел до таймаута.
        if (uri.startsWith("/socket.io")) {
            return json(Response.Status.BAD_REQUEST, JSONObject()
                .put("success", false)
                .put("message", "mock: websocket не поддерживается, используйте REST"))
        }

        val parts = uri.trim('/').split('/').filter { it.isNotEmpty() }

        // --- Auth: /api/auth/login | register | refresh | me ---
        if (parts.size >= 3 && parts[0] == "api" && parts[1] == "auth") {
            return when {
                method == Method.POST && (parts[2] == "login" || parts[2] == "register") -> authResponse(session)
                method == Method.POST && parts[2] == "refresh" -> authResponse(session, refresh = true)
                method == Method.GET && parts[2] == "me" -> jsonOk(mockUser())
                else -> notFound()
            }
        }

        // Mock intentionally does not mint real one-time invitation tokens.
        if (uri == "/api/chats/invites" && method == Method.POST) {
            return json(Response.Status.NOT_IMPLEMENTED, JSONObject()
                .put("success", false)
                .put("message", "Mock server не создаёт настоящие QR-приглашения. Для QR-теста подключите backend."))
        }

        // --- Chats: /api/chats и /api/chats/{id}/... ---
        if (parts.size >= 2 && parts[0] == "api" && parts[1] == "chats") {
            if (parts.size == 2) {
                return if (method == Method.GET) jsonOk(JSONArray(chats)) else notFound()
            }
            val chatId = parts[2]
            val chat = chats.firstOrNull { it.getString("id") == chatId }
            if (chat == null) return notFound()
            val sub = parts.getOrNull(3)
            return when {
                sub == null -> jsonOk(chat)
                method == Method.GET && sub == "messages" -> messagesResponse(chatId)
                method == Method.POST && sub == "messages" -> postMessage(chatId, session)
                method == Method.GET && sub == "participants" -> participantsResponse()
                method == Method.GET && sub == "check-free" -> checkFree(chatId)
                method == Method.GET && sub == "pricing" -> pricing(chatId)
                method == Method.POST && sub == "read" -> jsonOk(JSONObject().put("success", true))
                method == Method.GET && sub == "keys" -> chatKeysResponse()
                else -> notFound()
            }
        }

        // --- Прочее ---
        if (uri == "/api/keys" && method == Method.GET) {
            val rows = JSONArray()
            userKeys[activeUserId]?.filter { it.optBoolean("isActive", true) }?.forEach { rows.put(JSONObject(it.toString())) }
            return jsonOk(rows)
        }

        if (uri == "/api/keys" && method == Method.POST) {
            val key = body(session)
            val keyId = key.optString("keyId")
            val publicKey = key.optString("publicKey")
            val algorithm = key.optString("algorithm", "x25519-box")
            if (keyId.isBlank() || publicKey.isBlank() || algorithm != "x25519-box") {
                return json(Response.Status.BAD_REQUEST, JSONObject()
                    .put("success", false)
                    .put("message", "mock: expected keyId, publicKey and algorithm=x25519-box"))
            }
            val keys = userKeys.computeIfAbsent(activeUserId) { CopyOnWriteArrayList() }
            keys.removeAll { it.optString("keyId") == keyId || it.optString("deviceName") == "mock-peer-test-only" }
            keys.add(JSONObject()
                .put("userId", activeUserId)
                .put("keyId", keyId)
                .put("publicKey", publicKey)
                .put("algorithm", algorithm)
                .put("deviceName", key.optString("deviceName", "android"))
                .put("isActive", true))
            onLog("MOCK key registered user=" + activeUserId.takeLast(6) + " algorithm=" + algorithm)
            return jsonOk(JSONObject().put("success", true).put("keyId", keyId))
        }


        return when (method) {
            Method.GET -> jsonOk(JSONArray())
            Method.POST -> jsonOk(JSONObject().put("echo", body(session)))
            else -> notFound()
        }
    }

    private fun authResponse(session: IHTTPSession, refresh: Boolean = false): Response {
        if (!refresh) {
            val login = body(session)
            activeEmail = login.optString("email", "patient@test.local")
            activeUserId = if (activeEmail.contains("doctor", ignoreCase = true)) "doctor-mock" else "user-mock-patient"
        }
        val user = mockUser(activeUserId, activeEmail)
        val inner = JSONObject()
            .put("user", user)
            .put("accessToken", "mock-access-token")
            .put("refreshToken", "mock-refresh-token")
            .put("expiresIn", "24h")
        val payload = JSONObject()
            .put("success", true)
            .put("data", inner)
            .put("user", user)
            .put("accessToken", "mock-access-token")
            .put("refreshToken", "mock-refresh-token")
            .put("expiresIn", "24h")
        return cors(NanoHTTPD.newFixedLengthResponse(Response.Status.OK, MIME_JSON, payload.toString()))
    }

    private fun mockUser(userId: String = activeUserId, email: String = "patient@test.local"): JSONObject {
        val doctor = userId == "doctor-mock"
        return JSONObject()
            .put("id", userId)
            .put("email", email)
            .put("role", if (doctor) "doctor" else "patient")
            .put("status", "active")
            .put("firstName", if (doctor) "Тестовый" else "Тест")
            .put("lastName", if (doctor) "Врач" else "Пациент")
            .put("phoneVerified", true)
    }

    private fun participantsResponse(): Response {
        val rows = JSONArray()
            .put(JSONObject().put("userId", "doctor-mock")
                .put("user", mockUser("doctor-mock", "doctor@test.local")))
            .put(JSONObject().put("userId", "user-mock-patient")
                .put("user", mockUser("user-mock-patient", "patient@test.local")))
        return jsonOk(rows)
    }

    private fun chatKeysResponse(): Response {
        val rows = JSONArray()
        listOf("doctor-mock", "user-mock-patient").forEach { userId ->
            userKeys[userId]?.filter { it.optBoolean("isActive", true) }?.forEach { key ->
                rows.put(JSONObject(key.toString()))
            }
        }
        return jsonOk(rows)
    }

    // Формат клиента: { data: [...], pagination: { total } }.
    private fun messagesResponse(chatId: String): Response {
        val rows = messagesFor(chatId)
        val payload = JSONObject()
            .put("success", true)
            .put("data", JSONArray(rows))
            .put("pagination", JSONObject().put("total", rows.size))
        return cors(NanoHTTPD.newFixedLengthResponse(Response.Status.OK, MIME_JSON, payload.toString()))
    }

    private fun messagesFor(chatId: String): List<JSONObject> {
        return messages[chatId]?.toList() ?: emptyList()
    }

    private fun postMessage(chatId: String, session: IHTTPSession): Response {
        val b = body(session)
        val envelope = b.optJSONObject("envelope")
        if (envelope == null) {
            return json(Response.Status.BAD_REQUEST, JSONObject()
                .put("success", false)
                .put("message", "mock: plaintext messages are disabled; send an E2E envelope"))
        }
        val m = msg(chatId, activeUserId, "", System.currentTimeMillis())
            .put("metadata", JSONObject().put("e2e", envelope))
            .put("isEncrypted", true)
        messages.computeIfAbsent(chatId) { CopyOnWriteArrayList() }.add(m)
        chats.firstOrNull { it.optString("id") == chatId }?.let {
            it.put("lastMessageText", "🔒 Зашифрованное сообщение")
                .put("lastMessageAt", iso(System.currentTimeMillis()))
        }
        onLog("MOCK encrypted message stored chat=" + chatId.takeLast(6) + " sender=" + activeUserId.takeLast(6))
        val payload = JSONObject()
            .put("success", true)
            .put("data", m)
            .put("message", m)
        return cors(NanoHTTPD.newFixedLengthResponse(Response.Status.OK, MIME_JSON, payload.toString()))
    }

    private fun msg(chatId: String, senderId: String, content: String, createdAt: Long): JSONObject =
        JSONObject()
            .put("id", UUID.randomUUID().toString())
            .put("chatId", chatId)
            .put("senderId", senderId)
            .put("sender", JSONObject().put("firstName", if (senderId == "doctor-mock") "Иванов А.Б." else "Тест"))
            .put("content", content)
            .put("type", "text")
            .put("createdAt", iso(createdAt))
            .put("isFree", true)

    private fun checkFree(chatId: String): Response {
        val until = freeUntil[chatId] ?: 0L
        val free = System.currentTimeMillis() < until
        val inner = JSONObject()
            .put("isFree", free)
            .put("reason", if (free) "new_chat_window" else "window_expired")
            .put("freeUntil", iso(until))
        return jsonOk(inner)
    }

    private fun pricing(chatId: String): Response {
        val until = freeUntil[chatId] ?: 0L
        val inner = JSONObject()
            .put("pricePerMessage", 0)
            .put("currency", "RUB")
            .put("newChatFreeHours", 24)
            .put("isFree", System.currentTimeMillis() < until)
            .put("freeUntil", iso(until))
        return jsonOk(inner)
    }

    private fun jsonOk(data: Any): Response {
        val payload = JSONObject().put("success", true).put("data", data)
        return cors(NanoHTTPD.newFixedLengthResponse(Response.Status.OK, MIME_JSON, payload.toString()))
    }

    private fun json(status: Response.Status, payload: JSONObject): Response {
        return cors(NanoHTTPD.newFixedLengthResponse(status, MIME_JSON, payload.toString()))
    }

    private fun notFound(): Response {
        return cors(NanoHTTPD.newFixedLengthResponse(
            Response.Status.NOT_FOUND, MIME_JSON,
            "{\"success\":false,\"message\":\"mock: not implemented\"}"))
    }

    private fun htmlIndex(): Response {
        val html = "<html><body><h1>MedChat mock server</h1>" +
            "<p>Эндпоинты: /health, /api/auth/login, /api/chats, " +
            "/api/chats/{id}/messages, /api/chats/{id}/check-free</p></body></html>"
        return cors(NanoHTTPD.newFixedLengthResponse(Response.Status.OK, "text/html; charset=utf-8", html))
    }

    private fun cors(r: Response): Response {
        r.addHeader("Access-Control-Allow-Origin", "*")
        r.addHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        r.addHeader("Access-Control-Allow-Headers", "Authorization, Content-Type")
        return r
    }

    private fun body(session: IHTTPSession): JSONObject {
        val map = HashMap<String, String>()
        session.parseBody(map)
        // Never silently turn a UTF-8 parse failure into an empty message.
        return JSONObject(map["postData"] ?: "{}")
    }

    companion object {
        private const val MIME_JSON = "application/json; charset=utf-8"
        private const val HOUR = 3600_000L
        private const val FREE_WINDOW_MS = 24 * HOUR // как NEW_CHAT_FREE_HOURS=24 на сервере
        private val ISO = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        private fun iso(ms: Long): String = ISO.format(Date(ms))
    }
}
