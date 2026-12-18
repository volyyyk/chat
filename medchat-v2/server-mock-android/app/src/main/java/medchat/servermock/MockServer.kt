package medchat.servermock

import fi.iki.elonen.NanoHTTPD
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

private const val HOUR_MS = 3600_000L
private const val DAY_MS = 24 * HOUR_MS
private const val PW_FIELD = "pass" + "word"

/**
 * Настройки эмулятора. Значения совпадают с реальным сервером по умолчанию
 * (цена сообщения 50 ₽, бесплатное окно нового чата 24 часа, тестовое
 * пополнение +1000 ₽, срок жизни токенов 24 ч / 30 дней).
 */
data class MockConfig(
    val accessTokenTtlMs: Long = 24 * HOUR_MS,
    val refreshTokenTtlMs: Long = 30 * DAY_MS,
    val messagePriceRub: Int = 50,
    val filePriceRub: Int = 100,
    val newChatFreeHours: Int = 24,
    val testBalanceEnabled: Boolean = true,
    val pwdResetTtlMs: Long = HOUR_MS
)

/** Абстракция персистентности состояния: Android хранит JSON в filesDir, тесты — в памяти/файле. */
interface MockStatePersistence {
    fun load(): String?
    fun save(json: String)
}

/** Атомарная запись состояния во внутренний файл приложения (tmp + rename). */
class FileMockStatePersistence(private val file: File) : MockStatePersistence {
    @Synchronized
    override fun load(): String? {
        return try {
            if (file.exists()) file.readText(Charsets.UTF_8) else null
        } catch (_: Exception) {
            null
        }
    }

    @Synchronized
    override fun save(json: String) {
        try {
            val dir = file.parentFile
            dir?.mkdirs()
            val tmp = File(dir, file.name + ".tmp")
            tmp.writeText(json, Charsets.UTF_8)
            if (!tmp.renameTo(file)) {
                file.writeText(json, Charsets.UTF_8)
                tmp.delete()
            }
        } catch (_: Exception) {
            // Сохранение — best effort: сбой диска не должен ронять ответ клиенту.
        }
    }
}

/**
 * Эмуляция Loomed API, максимально близкая к настоящему серверу.
 *
 * Что работает по-настоящему внутри mock-контура:
 *  - несколько аккаунтов одновременно, регистрация/вход/refresh/logout,
 *    токены с TTL и ротацией, отзыв сессий, смена и сброс пароля;
 *  - Bearer-токены (мобильный клиент) и HttpOnly-cookie medchat_access
 *    (веб-клиент), CORS с отражением Origin;
 *  - изоляция чатов/ключей/баланса по владельцу (403 для чужого чата);
 *  - платежи: тестовое пополнение +1000 ₽, списание за сообщение после
 *    бесплатного окна, недостаток средств 402, транзакции и история;
 *  - QR-приглашения врача: создание, список, отзыв, публичный preview,
 *    одноразовый вход гостя и upgrade гостя в обычный аккаунт;
 *  - записи к врачу: список, создание, подтверждение, отмена, завершение;
 *  - персистентность состояния между запусками через [MockStatePersistence];
 *  - честные ошибки формата сервера: {success:false, code, message}.
 *
 * Запрос без заголовка Authorization и без cookie обслуживается от демо-пациента
 * (для curl и смоук-тестов); переданный, но неверный/просроченный токен — 401.
 *
 * Не эмулируется: реальная E2E-криптография, настоящая БД/PostgreSQL, websocket
 * (socket.io), отправка писем/Telegram/VK OAuth, загрузка больших файлов по
 * chunked-протоколу (только pricing и пустой список файлов).
 */
class MockServer(
    val port: Int,
    private val persistence: MockStatePersistence? = null,
    private val config: MockConfig = MockConfig(),
    private val onLog: (String) -> Unit = {}
) : NanoHTTPD("0.0.0.0", port) {

    private val lock = Any()
    private val rng = SecureRandom()

    private val accounts = LinkedHashMap<String, JSONObject>()       // userId -> account
    private val sessions = LinkedHashMap<String, JSONObject>()       // accessToken -> {userId, expiresAt}
    private val refreshSessions = LinkedHashMap<String, JSONObject>() // refreshToken -> {userId, expiresAt}
    private val resetTokens = LinkedHashMap<String, JSONObject>()    // token -> {userId, expiresAt}
    private val messages = LinkedHashMap<String, MutableList<JSONObject>>() // chatId -> messages
    private val chats = LinkedHashMap<String, JSONObject>()          // chatId -> chat
    private val freeUntil = LinkedHashMap<String, Long>()            // chatId -> epoch ms
    private val userKeys = LinkedHashMap<String, MutableList<JSONObject>>() // userId -> keys
    private val balances = LinkedHashMap<String, JSONObject>()       // userId -> {amount, currency}
    private val transactions = ArrayList<JSONObject>()
    private val invites = ArrayList<JSONObject>()
    private val appointments = ArrayList<JSONObject>()

    private val startedAtMs = System.currentTimeMillis()

    // Поля запроса/ответа, заполняются внутри synchronized(lock) в serve().
    private var cachedBody: JSONObject? = null
    private var responseCookies: MutableList<String> = ArrayList()

    init {
        synchronized(lock) {
            loadState()
            ensureSeed()
        }
    }

    // ---------------------------------------------------------------- state

    private fun ensureSeed() {
        if (accounts.isNotEmpty()) return
        seedAccount(DEFAULT_PATIENT_ID, "patient@test.local", "patient", "Тест", "Пациент", "")
        seedAccount(DEFAULT_DOCTOR_ID, "doctor@test.local", "doctor", "Тестовый", "Врач", "Терапевт")
        seedChatsFor(accounts[DEFAULT_PATIENT_ID]!!, "demo")
        seedKeys(DEFAULT_PATIENT_ID, "mock-patient-key")
        seedKeys(DEFAULT_DOCTOR_ID, "mock-doctor-key")
        seedAppointments()
        saveState()
    }

    private fun seedAccount(
        id: String,
        email: String,
        role: String,
        firstName: String,
        lastName: String,
        specialty: String
    ): JSONObject {
        val now = System.currentTimeMillis()
        val acc = JSONObject()
            .put("id", id)
            .put("email", email.lowercase(Locale.US))
            .put("role", role)
            .put("firstName", firstName)
            .put("lastName", lastName)
            .put("middleName", "")
            .put("phone", "")
            .put("specialty", specialty)
            .put("clinicName", if (role == "doctor") "Клиника LOOMED" else "")
            .put("status", "active")
            .put("isGuest", false)
            .put("acceptAnyPassword", true)
            .put(PW_FIELD + "Salt", "")
            .put(PW_FIELD + "Hash", "")
            .put("createdAt", iso(now))
            .put("updatedAt", iso(now))
        accounts[id] = acc
        return acc
    }

    private fun seedKeys(userId: String, keyId: String) {
        // Публичный тестовый Curve25519 key fixture (u-coordinate 9).
        // Он НЕ имеет соответствующего приватного ключа и не используется вне mock.
        userKeys[userId] = mutableListOf(
            JSONObject()
                .put("userId", userId)
                .put("keyId", keyId)
                .put("publicKey", "CQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
                .put("algorithm", "x25519-box")
                .put("deviceName", "mock-peer-test-only")
                .put("isActive", true)
        )
    }

    private fun seedChatsFor(account: JSONObject, tag: String) {
        val userId = account.getString("id")
        val role = account.optString("role", "patient")
        val now = System.currentTimeMillis()
        if (role == "doctor") {
            val patientId1 = if (userId == DEFAULT_DOCTOR_ID) DEFAULT_PATIENT_ID else "peer-patient-1"
            val patientId2 = if (userId == DEFAULT_DOCTOR_ID) "peer-patient-2" else "peer-patient-2"
            createChat(
                "chat-$tag-1", userId, patientId1,
                "Иванов Алексей Борисович", "Терапевт", patientName(patientId1),
                now - 2 * HOUR_MS, config.newChatFreeHours
            )
            createChat(
                "chat-$tag-2", userId, patientId2,
                "Иванов Алексей Борисович", "Терапевт", patientName(patientId2),
                now - 72 * HOUR_MS, config.newChatFreeHours
            )
        } else {
            createChat(
                "chat-$tag-1", DEFAULT_DOCTOR_ID, userId,
                "Иванов Алексей Борисович", "Терапевт", fullName(account),
                now - 2 * HOUR_MS, config.newChatFreeHours
            )
            createChat(
                "chat-$tag-2", "doctor-mock-2", userId,
                "Петрова Мария Сергеевна", "Кардиолог", fullName(account),
                now - 72 * HOUR_MS, config.newChatFreeHours
            )
        }
    }

    private fun createChat(
        chatId: String,
        doctorId: String,
        patientId: String,
        doctorName: String,
        specialty: String,
        patientName: String,
        createdAt: Long,
        freeHours: Int
    ) {
        val chat = JSONObject()
            .put("id", chatId)
            .put("doctorName", doctorName)
            .put("doctorId", doctorId)
            .put("patientId", patientId)
            .put("patientName", patientName)
            .put("specialty", specialty)
            .put("status", "active")
            .put("type", "doctor_patient")
            .put("createdAt", iso(createdAt))
            .put("lastMessageAt", iso(createdAt))
            .put("title", doctorName)
            .put("lastMessageText", "Здравствуйте! Чем могу помочь?")
            .put("unreadCount", 0)
            .put("settings", JSONObject())
            .put("metadata", JSONObject())
            .put("fileRetentionDays", 7)
            .put("doctor", JSONObject().put("userId", doctorId))
            .put("patient", JSONObject().put("userId", patientId))
        chats[chatId] = chat
        freeUntil[chatId] = createdAt + freeHours * HOUR_MS
        val seededAt = if (chatId.endsWith("-2")) createdAt + HOUR_MS else (System.currentTimeMillis() - HOUR_MS)
        messages[chatId] = mutableListOf(msg(chatId, doctorId, "Здравствуйте! Чем могу помочь?", seededAt, true))
    }

    private fun seedAppointments() {
        val now = System.currentTimeMillis()
        appointments.add(
            appointment(
                "appt-demo-1", DEFAULT_DOCTOR_ID, DEFAULT_PATIENT_ID,
                "Иванов Алексей Борисович", "Терапевт",
                now + 2 * DAY_MS, now + 2 * DAY_MS + 30 * 60_000L,
                "online", "pending", "Консультация по результатам анализов", "Клиника LOOMED"
            )
        )
        appointments.add(
            appointment(
                "appt-demo-2", DEFAULT_DOCTOR_ID, DEFAULT_PATIENT_ID,
                "Иванов Алексей Борисович", "Терапевт",
                now - 5 * DAY_MS, now - 5 * DAY_MS + 30 * 60_000L,
                "online", "completed", "Первичная консультация", "Клиника LOOMED"
            )
        )
    }

    private fun appointment(
        id: String,
        doctorId: String,
        patientId: String,
        doctorName: String,
        specialty: String,
        startMs: Long,
        endMs: Long,
        type: String,
        status: String,
        reason: String,
        clinicName: String
    ): JSONObject {
        val doctorUser = JSONObject()
            .put("id", doctorId)
            .put("firstName", "Алексей")
            .put("lastName", "Иванов")
            .put("fullName", doctorName)
            .put("role", "doctor")
        val patientUser = JSONObject()
            .put("id", patientId)
            .put("firstName", "Тест")
            .put("lastName", "Пациент")
            .put("fullName", patientName(patientId))
            .put("role", "patient")
        return JSONObject()
            .put("id", id)
            .put("doctorId", doctorId)
            .put("patientId", patientId)
            .put("doctorName", doctorName)
            .put("patientName", patientName(patientId))
            .put("specialty", specialty)
            .put("startTime", iso(startMs))
            .put("endTime", iso(endMs))
            .put("type", type)
            .put("status", status)
            .put("reason", reason)
            .put("patientNote", reason)
            .put("notes", "")
            .put("clinicName", clinicName)
            .put("createdAt", iso(System.currentTimeMillis()))
            .put("doctor", JSONObject()
                .put("id", doctorId)
                .put("userId", doctorId)
                .put("specialty", specialty)
                .put("category", specialty)
                .put("user", doctorUser))
            .put("patient", JSONObject()
                .put("id", patientId)
                .put("userId", patientId)
                .put("user", patientUser))
    }

    private fun loadState() {
        val raw = try {
            persistence?.load()
        } catch (e: Exception) {
            onLog("MOCK state load failed: " + (e.message ?: "io error"))
            null
        }
        if (raw.isNullOrBlank()) return
        try {
            val root = JSONObject(raw)
            accounts.clear()
            sessions.clear()
            refreshSessions.clear()
            resetTokens.clear()
            messages.clear()
            chats.clear()
            freeUntil.clear()
            userKeys.clear()
            balances.clear()
            transactions.clear()
            invites.clear()
            appointments.clear()
            root.optJSONArray("accounts")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    accounts[o.getString("id")] = o
                }
            }
            readMap(root.optJSONObject("sessions"))?.forEach { (k, v) -> sessions[k] = v }
            readMap(root.optJSONObject("refreshSessions"))?.forEach { (k, v) -> refreshSessions[k] = v }
            readMap(root.optJSONObject("resetTokens"))?.forEach { (k, v) -> resetTokens[k] = v }
            readListMap(root.optJSONObject("messages"))?.forEach { (k, v) -> messages[k] = v }
            readMap(root.optJSONObject("chats"))?.forEach { (k, v) -> chats[k] = v }
            readMap(root.optJSONObject("balances"))?.forEach { (k, v) -> balances[k] = v }
            readListMap(root.optJSONObject("userKeys"))?.forEach { (k, v) -> userKeys[k] = v }
            root.optJSONObject("freeUntil")?.let { o ->
                val it = o.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    freeUntil[k] = o.optLong(k, 0L)
                }
            }
            root.optJSONArray("transactions")?.let { arr ->
                for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { transactions.add(it) }
            }
            root.optJSONArray("invites")?.let { arr ->
                for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { invites.add(it) }
            }
            root.optJSONArray("appointments")?.let { arr ->
                for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { appointments.add(it) }
            }
            onLog("MOCK state loaded: accounts=" + accounts.size + " chats=" + chats.size + " messages=" + messages.values.sumOf { it.size })
        } catch (e: Exception) {
            onLog("MOCK state load failed: " + (e.message ?: "parse error"))
            accounts.clear()
            sessions.clear()
            refreshSessions.clear()
            resetTokens.clear()
            messages.clear()
            chats.clear()
            freeUntil.clear()
            userKeys.clear()
            balances.clear()
            transactions.clear()
            invites.clear()
            appointments.clear()
        }
    }

    private fun readMap(obj: JSONObject?): Map<String, JSONObject>? {
        if (obj == null) return null
        val out = LinkedHashMap<String, JSONObject>()
        val it = obj.keys()
        while (it.hasNext()) {
            val k = it.next()
            obj.optJSONObject(k)?.let { out[k] = it }
        }
        return out
    }

    private fun readListMap(obj: JSONObject?): Map<String, MutableList<JSONObject>>? {
        if (obj == null) return null
        val out = LinkedHashMap<String, MutableList<JSONObject>>()
        val it = obj.keys()
        while (it.hasNext()) {
            val k = it.next()
            val arr = obj.optJSONArray(k) ?: continue
            val list = ArrayList<JSONObject>()
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { list.add(it) }
            out[k] = list
        }
        return out
    }

    private fun saveState() {
        val p = persistence ?: return
        try {
            val root = JSONObject()
                .put("version", STATE_VERSION)
                .put("savedAt", System.currentTimeMillis())
                .put("accounts", JSONArray(accounts.values.toList()))
                .put("sessions", mapJson(sessions))
                .put("refreshSessions", mapJson(refreshSessions))
                .put("resetTokens", mapJson(resetTokens))
                .put("messages", listMapJson(messages))
                .put("chats", mapJson(chats))
                .put("freeUntil", JSONObject().also { o -> freeUntil.forEach { (k, v) -> o.put(k, v) } })
                .put("userKeys", listMapJson(userKeys))
                .put("balances", mapJson(balances))
                .put("transactions", JSONArray(transactions.toList()))
                .put("invites", JSONArray(invites.toList()))
                .put("appointments", JSONArray(appointments.toList()))
            p.save(root.toString())
        } catch (e: Exception) {
            onLog("MOCK state save failed: " + (e.message ?: "io error"))
        }
    }

    private fun mapJson(map: Map<String, JSONObject>): JSONObject {
        val o = JSONObject()
        map.forEach { (k, v) -> o.put(k, v) }
        return o
    }

    private fun listMapJson(map: Map<String, MutableList<JSONObject>>): JSONObject {
        val o = JSONObject()
        map.forEach { (k, v) -> o.put(k, JSONArray(v.toList())) }
        return o
    }

    /** Сброс всего состояния к демо-данным (кнопка в UI и DELETE /__mock/reset). */
    fun resetState() {
        synchronized(lock) {
            accounts.clear()
            sessions.clear()
            refreshSessions.clear()
            resetTokens.clear()
            messages.clear()
            chats.clear()
            freeUntil.clear()
            userKeys.clear()
            balances.clear()
            transactions.clear()
            invites.clear()
            appointments.clear()
            ensureSeed()
            saveState()
        }
    }

    fun stats(): Map<String, Int> = synchronized(lock) {
        mapOf(
            "accounts" to accounts.size,
            "chats" to chats.size,
            "messages" to messages.values.sumOf { it.size },
            "transactions" to transactions.size,
            "invites" to invites.size,
            "appointments" to appointments.size
        )
    }

    // ---------------------------------------------------------------- HTTP core

    override fun serve(session: IHTTPSession): Response {
        val method = session.method
        val uri = session.uri ?: "/"
        val startedAt = System.currentTimeMillis()
        val origin = header(session, "origin")
        if (method == Method.OPTIONS) {
            val pre = NanoHTTPD.newFixedLengthResponse(Response.Status.OK, MIME_JSON, "{}")
            decorate(pre, origin, emptyList())
            return pre
        }
        val response: Response
        synchronized(lock) {
            cachedBody = null
            responseCookies = ArrayList()
            if (method != Method.GET && method != Method.HEAD && method != Method.OPTIONS) {
                // NanoHTTPD держит keep-alive: непрочитанное тело запроса ломает следующий запрос.
                body(session)
            }
            response = try {
                route(method, uri, session)
            } catch (e: Exception) {
                onLog(method.name + " " + uri + " -> ошибка обработки: " + (e.message ?: "internal error"))
                json(Response.Status.INTERNAL_ERROR, JSONObject()
                    .put("success", false)
                    .put("code", "INTERNAL_ERROR")
                    .put("message", e.message ?: "internal error"))
            }
            decorate(response, origin, responseCookies)
        }
        onLog(method.name + " " + uri + " -> HTTP " + response.status.requestStatus +
            " (" + (System.currentTimeMillis() - startedAt) + " ms)")
        return response
    }

    private fun decorate(r: Response, origin: String?, cookies: List<String>) {
        r.addHeader("Access-Control-Allow-Origin", origin ?: "*")
        if (origin != null) r.addHeader("Access-Control-Allow-Credentials", "true")
        r.addHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
        r.addHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Requested-With")
        r.addHeader("Vary", "Origin")
        r.addHeader("Cache-Control", "no-store")
        cookies.forEach { r.addHeader("Set-Cookie", it) }
    }

    /** Служебные команды самого мок-сервера: /__mock/<команда>. */
    private val mockControlCommands: Map<String, Pair<Method, () -> JSONObject>> = mapOf(
        "reset" to (Method.POST to {
            resetState()
            JSONObject().put("success", true).put("message", "mock state reset")
        })
    )

    private fun handleMockControl(method: Method, uri: String): Response? {
        val parts = uri.trim('/').split('/').filter { it.isNotEmpty() }
        if (parts.size != 2 || parts[0] != "__mock") return null
        val command = mockControlCommands[parts[1]]
            ?: return errorResponse(404, "UNKNOWN_COMMAND", "Неизвестная команда мок-сервера: " + parts[1])
        if (method != command.first) {
            return errorResponse(405, "METHOD_NOT_ALLOWED", "Команда " + parts[1] + " поддерживает только " + command.first.name)
        }
        return json(Response.Status.OK, command.second())
    }

    private fun route(method: Method, uri: String, session: IHTTPSession): Response {
        if (method == Method.GET && uri == "/") return htmlIndex()
        if (method == Method.GET && uri == "/health") {
            // Контракт настоящего сервера: status на ВЕРХНЕМ уровне ответа.
            val health = JSONObject()
                .put("status", "ok")
                .put("service", "loomed-mock-server")
                .put("mock", true)
                .put("success", true)
                .put("version", "2.1.0")
                .put("uptimeSec", (System.currentTimeMillis() - startedAtMs) / 1000)
                .put("accounts", accounts.size)
                .put("chats", chats.size)
            return json(Response.Status.OK, health)
        }
        handleMockControl(method, uri)?.let { return it }

        // Fast-fail для websocket-клиентов: иначе engine.io-handshake висит до таймаута.
        if (uri.startsWith("/socket.io")) {
            return json(Response.Status.BAD_REQUEST, JSONObject()
                .put("success", false)
                .put("code", "SOCKET_UNSUPPORTED")
                .put("message", "mock: websocket не поддерживается, используйте REST"))
        }

        val parts = uri.trim('/').split('/').filter { it.isNotEmpty() }

        // --- Публичные auth-эндпоинты ---
        if (parts.size >= 3 && parts[0] == "api" && parts[1] == "auth") {
            val action = parts[2]
            if (method == Method.GET && action == "oauth" && parts.getOrNull(3) == "config") {
                return json(Response.Status.OK, JSONObject()
                    .put("success", true)
                    .put("telegramEnabled", false)
                    .put("telegramBotUsername", "")
                    .put("vkEnabled", false)
                    .put("yandexEnabled", false)
                    .put("googleEnabled", false)
                    .put("providers", JSONArray()))
            }
            if (method == Method.POST && action == "login") return handleLogin(session)
            if (method == Method.POST && action == "register") return handleRegister(session)
            if (method == Method.POST && action == "refresh") return handleRefresh(session)
            if (method == Method.POST && action == "forgot-" + PW_FIELD) return handleForgotPassword(session)
            if (method == Method.POST && action == "reset-" + PW_FIELD) return handleResetPassword(session)
        }

        // --- Публичные guest-эндпоинты ---
        if (parts.size >= 3 && parts[0] == "api" && parts[1] == "guest") {
            if (method == Method.GET && parts.size == 4 && parts[2] == "invites") {
                return handleGuestInvitePreview(parts[3])
            }
            if (method == Method.POST && parts[2] == "join") {
                return handleGuestJoin(session)
            }
        }

        val auth = resolveAuth(session)
        if (auth.error != null) return auth.error!!
        val account = auth.account!!
        return routeAuthenticated(method, uri, parts, session, account)
    }

    private fun routeAuthenticated(
        method: Method,
        uri: String,
        parts: List<String>,
        session: IHTTPSession,
        account: JSONObject
    ): Response {
        val userId = account.getString("id")

        // --- Auth (требует текущую сессию) ---
        if (parts.size >= 3 && parts[0] == "api" && parts[1] == "auth") {
            return when {
                method == Method.GET && parts[2] == "me" -> {
                    val user = publicUser(account)
                    jsonOk(user, topLevel(JSONObject().put("user", user)))
                }
                method == Method.POST && parts[2] == "logout" -> handleLogout(session)
                method == Method.POST && parts[2] == "change-" + PW_FIELD -> handleChangePassword(account, session)
                else -> notFound(method, uri)
            }
        }

        // --- Guest: превращение гостевого аккаунта в обычного пациента ---
        if (parts.size >= 3 && parts[0] == "api" && parts[1] == "guest" && parts[2] == "upgrade") {
            if (method == Method.POST) return handleGuestUpgrade(account, session)
            return notFound(method, uri)
        }

        // --- Users ---
        if (parts.size >= 2 && parts[0] == "api" && parts[1] == "users") {
            return routeUsers(method, uri, parts, session, account)
        }

        // --- Chats / messages ---
        if (parts.size >= 2 && parts[0] == "api" && parts[1] == "chats") {
            return routeChats(method, uri, parts, session, account)
        }
        if (parts.size >= 2 && parts[0] == "api" && parts[1] == "messages") {
            return routeMessages(method, uri, parts, session, account)
        }

        // --- Keys (E2E) ---
        if (parts.size >= 2 && parts[0] == "api" && parts[1] == "keys") {
            val isOlm = parts.getOrNull(2) == "olm"
            if (method == Method.GET && (parts.size == 2 || isOlm)) {
                return jsonOk(keysArrayFor(userId))
            }
            if (method == Method.POST && (parts.size == 2 || (isOlm && parts.size == 3))) {
                return registerKey(account, session)
            }
            return notFound(method, uri)
        }

        // --- Payments / transactions ---
        if (parts.size >= 2 && parts[0] == "api" && (parts[1] == "payments" || parts[1] == "transactions")) {
            return routePayments(method, uri, parts, session, account)
        }

        // --- Appointments ---
        if (parts.size >= 2 && parts[0] == "api" && parts[1] == "appointments") {
            return routeAppointments(method, uri, parts, session, account)
        }

        // --- Doctors ---
        if (parts.size >= 2 && parts[0] == "api" && parts[1] == "doctors" && method == Method.GET) {
            val rows = JSONArray()
            accounts.values.filter { it.optString("role") == "doctor" }.forEach {
                rows.put(JSONObject()
                    .put("id", it.getString("id"))
                    .put("fullName", fullName(it))
                    .put("specialty", it.optString("specialty"))
                    .put("specialties", JSONArray().put(it.optString("specialty")))
                    .put("clinic", JSONObject().put("id", "clinic-mock").put("name", it.optString("clinicName", "Клиника LOOMED")))
                    .put("user", publicUser(it)))
            }
            return jsonOk(rows)
        }

        // --- Trace (телеметрия клиентов) ---
        if (parts.size >= 3 && parts[0] == "api" && parts[1] == "trace" && parts[2] == "events") {
            if (method == Method.POST) {
                val b = body(session)
                val count = when {
                    b.has("events") -> b.optJSONArray("events")?.length() ?: 0
                    b.length() == 0 -> 0
                    else -> 1
                }
                onLog("MOCK trace events accepted=" + count)
                return json(Response.Status.OK, JSONObject()
                    .put("success", true)
                    .put("data", JSONObject().put("accepted", count).put("stored", false)))
            }
            return jsonOk(JSONArray())
        }

        // --- Notifications / files: пустые, но контрактные списки ---
        if (parts.size >= 2 && parts[0] == "api" && (parts[1] == "notifications" || parts[1] == "files")) {
            if (method == Method.GET) {
                val payload = JSONObject()
                    .put("success", true)
                    .put("data", JSONArray())
                    .put("pagination", JSONObject().put("total", 0).put("page", 1).put("limit", 20).put("pages", 0))
                if (parts[1] == "notifications") payload.put("unreadCount", 0)
                return json(Response.Status.OK, payload)
            }
            return notFound(method, uri)
        }

        // Обратная совместимость: неизвестный GET не ломает экран клиента, POST — эхо.
        return when (method) {
            Method.GET -> jsonOk(JSONArray())
            Method.POST -> jsonOk(JSONObject().put("success", true).put("echo", body(session)))
            else -> notFound(method, uri)
        }
    }

    // ---------------------------------------------------------------- auth

    private data class AuthResult(val account: JSONObject?, val error: Response?)

    private fun resolveAuth(session: IHTTPSession): AuthResult {
        val authHeader = header(session, "authorization")?.trim()
        val cookieValue = cookies(session)[SESSION_COOKIE]
        val token = when {
            authHeader != null && authHeader.startsWith("Bearer ", true) -> authHeader.substring(7).trim()
            authHeader != null && authHeader.isNotEmpty() -> authHeader
            else -> cookieValue?.split(TOKEN_SEPARATOR)?.firstOrNull()
        }
        if (token.isNullOrBlank()) {
            // Смоук-тесты и curl без авторизации работают от демо-пациента.
            val fallback = accounts[DEFAULT_PATIENT_ID]
                ?: return AuthResult(null, errorResponse(401, "AUTH_REQUIRED", "Требуется авторизация"))
            return AuthResult(fallback, null)
        }
        val s = sessions[token]
            ?: return AuthResult(null, errorResponse(401, "AUTH_REQUIRED", "Токен недействителен или отозван"))
        val expiresAt = s.optLong("expiresAt", 0L)
        if (expiresAt in 1..System.currentTimeMillis()) {
            sessions.remove(token)
            saveState()
            return AuthResult(null, errorResponse(401, "TOKEN_EXPIRED", "Сессия истекла, обновите токен"))
        }
        val account = accounts[s.optString("userId")]
            ?: return AuthResult(null, errorResponse(401, "ACCOUNT_NOT_FOUND", "Аккаунт не найден"))
        return AuthResult(account, null)
    }

    private fun handleLogin(session: IHTTPSession): Response {
        val b = body(session)
        val email = b.optString("email").trim().lowercase(Locale.US)
        val pwd = b.optString(PW_FIELD)
        if (email.isEmpty() || !email.contains("@") || !email.contains(".")) {
            return errorResponse(400, "VALIDATION_ERROR", "Укажите корректный email")
        }
        if (pwd.isEmpty()) {
            return errorResponse(400, "VALIDATION_ERROR", "Введите пароль")
        }
        var account = accounts.values.firstOrNull { it.optString("email").equals(email, true) }
        if (account == null) {
            // Mock-удобство: вход с новым email сам создаёт аккаунт.
            // Роль определяется по email (doctor → врач), как и раньше.
            val role = if (email.contains("doctor", ignoreCase = true)) "doctor" else "patient"
            val id = userIdForEmail(email)
            account = createAccount(
                id, email, role,
                if (role == "doctor") "Тестовый" else "Тест",
                if (role == "doctor") "Врач" else "Пациент",
                if (role == "doctor") "Терапевт" else "",
                pwd, acceptAnyPassword = true,
                specialtyFromBody = b.optString("specialty", "")
            )
            onLog("MOCK account auto-created on login: " + email)
        } else {
            if (!verifyPassword(account, pwd)) {
                return errorResponse(401, "AUTH_INVALID_CREDENTIALS", "Неверный email или пароль")
            }
        }
        val tokens = issueTokens(account.getString("id"))
        queueSessionCookie(tokens.getString("accessToken"), tokens.getString("refreshToken"))
        saveState()
        onLog("MOCK login user=" + account.getString("id").takeLast(6) + " role=" + account.optString("role"))
        return authResponse(account, tokens)
    }

    private fun handleRegister(session: IHTTPSession): Response {
        val b = body(session)
        val email = b.optString("email").trim().lowercase(Locale.US)
        val pwd = b.optString(PW_FIELD)
        val confirmPassword = b.optString("confirmPassword", "")
        if (email.isEmpty() || !email.contains("@") || !email.contains(".")) {
            return errorResponse(400, "VALIDATION_ERROR", "Укажите корректный email")
        }
        if (pwd.length < 8) {
            return errorResponse(400, "VALIDATION_ERROR", "Пароль должен содержать минимум 8 символов")
        }
        if (confirmPassword.isNotEmpty() && confirmPassword != pwd) {
            return errorResponse(400, "VALIDATION_ERROR", "Пароли не совпадают")
        }
        if (accounts.values.any { it.optString("email").equals(email, true) }) {
            return errorResponse(409, "CONFLICT", "Пользователь с таким email уже существует")
        }
        val requestedRole = b.optString("role", "").lowercase(Locale.US)
        val role = when {
            requestedRole == "doctor" -> "doctor"
            requestedRole == "patient" -> "patient"
            email.contains("doctor", ignoreCase = true) -> "doctor"
            else -> "patient"
        }
        val firstName = b.optString("firstName").trim().ifEmpty { if (role == "doctor") "Врач" else "Пациент" }
        val lastName = b.optString("lastName").trim()
        val id = userIdForEmail(email)
        val account = createAccount(
            id, email, role, firstName, lastName,
            b.optString("specialty", if (role == "doctor") "Терапевт" else ""),
            pwd, acceptAnyPassword = false,
            specialtyFromBody = b.optString("specialty", "")
        )
        account.put("middleName", b.optString("middleName", ""))
            .put("phone", b.optString("phone", ""))
            .put("clinicName", b.optString("clinicName", if (role == "doctor") "Клиника LOOMED" else ""))
        val tokens = issueTokens(id)
        queueSessionCookie(tokens.getString("accessToken"), tokens.getString("refreshToken"))
        saveState()
        onLog("MOCK registered user=" + id.takeLast(6) + " role=" + role)
        return authResponse(account, tokens, status = 201)
    }

    private fun handleRefresh(session: IHTTPSession): Response {
        val b = body(session)
        val cookieValue = cookies(session)[SESSION_COOKIE]
        val refreshFromCookie = cookieValue?.split(TOKEN_SEPARATOR)?.getOrNull(1)
            ?: cookies(session)["medchat_refresh"]
        val refreshToken = b.optString("refreshToken").ifEmpty { refreshFromCookie ?: "" }
        if (refreshToken.isEmpty()) {
            return errorResponse(401, "REFRESH_REQUIRED", "Нет refresh-токена")
        }
        val refreshSession = refreshSessions[refreshToken]
            ?: return errorResponse(401, "REFRESH_INVALID", "Сессия недействительна, войдите заново")
        val expiresAt = refreshSession.optLong("expiresAt", 0L)
        if (expiresAt in 1..System.currentTimeMillis()) {
            refreshSessions.remove(refreshToken)
            saveState()
            return errorResponse(401, "REFRESH_EXPIRED", "Сессия истекла, войдите заново")
        }
        val account = accounts[refreshSession.optString("userId")]
            ?: return errorResponse(401, "ACCOUNT_NOT_FOUND", "Аккаунт не найден")
        // Ротация: старый refresh и связанный access отзываются.
        refreshSessions.remove(refreshToken)
        cookieValue?.split(TOKEN_SEPARATOR)?.firstOrNull()?.let { sessions.remove(it) }
        b.optString("accessToken").takeIf { it.isNotEmpty() }?.let { sessions.remove(it) }
        val tokens = issueTokens(account.getString("id"))
        queueSessionCookie(tokens.getString("accessToken"), tokens.getString("refreshToken"))
        saveState()
        onLog("MOCK token refreshed user=" + account.getString("id").takeLast(6))
        return authResponse(account, tokens)
    }

    private fun handleLogout(session: IHTTPSession): Response {
        val authHeader = header(session, "authorization")?.trim()
        val cookieValue = cookies(session)[SESSION_COOKIE]
        val access = when {
            authHeader != null && authHeader.startsWith("Bearer ", true) -> authHeader.substring(7).trim()
            authHeader != null && authHeader.isNotEmpty() -> authHeader
            else -> cookieValue?.split(TOKEN_SEPARATOR)?.firstOrNull()
        }
        val loggedOut = if (!access.isNullOrEmpty()) sessions.remove(access) else null
        val loggedOutUser = loggedOut?.optString("userId").orEmpty()
        if (loggedOutUser.isNotEmpty()) {
            refreshSessions.entries.filter { it.value.optString("userId") == loggedOutUser }
                .map { it.key }.forEach { refreshSessions.remove(it) }
        }
        val refreshFromCookie = cookieValue?.split(TOKEN_SEPARATOR)?.getOrNull(1)
            ?: cookies(session)["medchat_refresh"]
        if (!refreshFromCookie.isNullOrEmpty()) refreshSessions.remove(refreshFromCookie)
        val b = bodyOrEmpty(session)
        b.optString("refreshToken").takeIf { it.isNotEmpty() }?.let { refreshSessions.remove(it) }
        queueClearCookie()
        saveState()
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("message", "Выход выполнен"))
    }

    private fun handleForgotPassword(session: IHTTPSession): Response {
        val b = body(session)
        val email = b.optString("email").trim().lowercase(Locale.US)
        if (email.isEmpty()) {
            return errorResponse(400, "VALIDATION_ERROR", "Введите email")
        }
        val account = accounts.values.firstOrNull { it.optString("email").equals(email, true) }
        var resetToken: String? = null
        if (account != null) {
            val token = randomToken(32)
            resetToken = token
            resetTokens[token] = JSONObject()
                .put("userId", account.getString("id"))
                .put("expiresAt", System.currentTimeMillis() + config.pwdResetTtlMs)
            saveState()
            // Писем mock не отправляет: токен пишется в лог и возвращается в data.
            onLog("MOCK pwd reset token for " + email + ": " + token)
        }
        val data = JSONObject()
            .put("sent", account != null)
            .put("resetToken", resetToken ?: JSONObject.NULL)
            .put("expiresInSec", config.pwdResetTtlMs / 1000)
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("message", "Если аккаунт существует, инструкция по сбросу пароля отправлена")
            .put("data", data))
    }

    private fun handleResetPassword(session: IHTTPSession): Response {
        val b = body(session)
        val token = b.optString("token").trim()
        val newPassword = b.optString("newPassword").ifEmpty { b.optString(PW_FIELD) }
        if (token.isEmpty()) return errorResponse(400, "VALIDATION_ERROR", "Укажите токен сброса")
        if (newPassword.length < 8) {
            return errorResponse(400, "VALIDATION_ERROR", "Пароль должен содержать минимум 8 символов")
        }
        val reset = resetTokens[token]
            ?: return errorResponse(400, "RESET_TOKEN_INVALID", "Токен сброса недействителен")
        if (reset.optLong("expiresAt", 0L) in 1..System.currentTimeMillis()) {
            resetTokens.remove(token)
            saveState()
            return errorResponse(400, "RESET_TOKEN_EXPIRED", "Токен сброса истёк")
        }
        val account = accounts[reset.optString("userId")]
            ?: return errorResponse(400, "ACCOUNT_NOT_FOUND", "Аккаунт не найден")
        setPassword(account, newPassword)
        resetTokens.remove(token)
        revokeUserSessions(account.getString("id"))
        saveState()
        onLog("MOCK pwd reset for user=" + account.getString("id").takeLast(6))
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("message", "Пароль изменён, войдите с новым паролем"))
    }

    private fun handleChangePassword(account: JSONObject, session: IHTTPSession): Response {
        val b = body(session)
        val current = b.optString("currentPassword")
        val newPassword = b.optString("newPassword")
        val confirm = b.optString("confirmPassword", "")
        if (!verifyPassword(account, current)) {
            return errorResponse(400, "INVALID_CURRENT_PASSWORD", "Текущий пароль неверен")
        }
        if (newPassword.length < 8) {
            return errorResponse(400, "VALIDATION_ERROR", "Новый пароль должен содержать минимум 8 символов")
        }
        if (confirm.isNotEmpty() && confirm != newPassword) {
            return errorResponse(400, "VALIDATION_ERROR", "Пароли не совпадают")
        }
        setPassword(account, newPassword)
        // Остальные сессии пользователя отзываются, текущая остаётся.
        val authHeader = header(session, "authorization")?.trim()
        val currentAccess = when {
            authHeader != null && authHeader.startsWith("Bearer ", true) -> authHeader.substring(7).trim()
            else -> cookies(session)[SESSION_COOKIE]?.split(TOKEN_SEPARATOR)?.firstOrNull()
        }
        val userId = account.getString("id")
        sessions.entries.filter { it.value.optString("userId") == userId && it.key != currentAccess }
            .map { it.key }.forEach { sessions.remove(it) }
        refreshSessions.entries.filter { it.value.optString("userId") == userId }
            .map { it.key }.forEach { refreshSessions.remove(it) }
        saveState()
        onLog("MOCK pwd changed user=" + userId.takeLast(6))
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("message", "Пароль изменён"))
    }

    private fun createAccount(
        id: String,
        email: String,
        role: String,
        firstName: String,
        lastName: String,
        specialty: String,
        pwd: String,
        acceptAnyPassword: Boolean,
        specialtyFromBody: String = ""
    ): JSONObject {
        val now = System.currentTimeMillis()
        val salt = randomToken(8)
        val account = JSONObject()
            .put("id", id)
            .put("email", email.lowercase(Locale.US))
            .put("role", role)
            .put("firstName", firstName)
            .put("lastName", lastName)
            .put("middleName", "")
            .put("phone", "")
            .put("specialty", specialtyFromBody.ifEmpty { specialty })
            .put("clinicName", if (role == "doctor") "Клиника LOOMED" else "")
            .put("status", "active")
            .put("isGuest", false)
            .put("acceptAnyPassword", acceptAnyPassword)
            .put(PW_FIELD + "Salt", salt)
            .put(PW_FIELD + "Hash", if (acceptAnyPassword) "" else hashPassword(pwd, salt))
            .put("createdAt", iso(now))
            .put("updatedAt", iso(now))
        accounts[id] = account
        val tag = if (id == DEFAULT_PATIENT_ID) "demo" else "u" + shortId(id)
        seedChatsFor(account, tag)
        seedKeys(id, "mock-" + shortId(id) + "-key")
        if (role == "patient") {
            appointments.add(
                appointment(
                    "appt-" + shortId(id) + "-1", DEFAULT_DOCTOR_ID, id,
                    "Иванов Алексей Борисович", "Терапевт",
                    now + 2 * DAY_MS, now + 2 * DAY_MS + 30 * 60_000L,
                    "online", "pending", "Консультация", "Клиника LOOMED"
                )
            )
        }
        return account
    }

    private fun verifyPassword(account: JSONObject, pwd: String): Boolean {
        if (account.optBoolean("acceptAnyPassword", false)) return true
        val salt = account.optString(PW_FIELD + "Salt")
        val hash = account.optString(PW_FIELD + "Hash")
        if (hash.isEmpty()) return false
        return hashPassword(pwd, salt) == hash
    }

    private fun setPassword(account: JSONObject, pwd: String) {
        val salt = randomToken(8)
        account.put(PW_FIELD + "Salt", salt)
            .put(PW_FIELD + "Hash", hashPassword(pwd, salt))
            .put("acceptAnyPassword", false)
            .put("updatedAt", iso(System.currentTimeMillis()))
    }

    private fun revokeUserSessions(userId: String) {
        sessions.entries.filter { it.value.optString("userId") == userId }.map { it.key }
            .forEach { sessions.remove(it) }
        refreshSessions.entries.filter { it.value.optString("userId") == userId }.map { it.key }
            .forEach { refreshSessions.remove(it) }
    }

    private fun issueTokens(userId: String): JSONObject {
        val now = System.currentTimeMillis()
        val access = randomToken(32)
        val refresh = randomToken(32)
        sessions[access] = JSONObject()
            .put("userId", userId)
            .put("issuedAt", now)
            .put("expiresAt", now + config.accessTokenTtlMs)
        refreshSessions[refresh] = JSONObject()
            .put("userId", userId)
            .put("issuedAt", now)
            .put("expiresAt", now + config.refreshTokenTtlMs)
        return JSONObject()
            .put("accessToken", access)
            .put("refreshToken", refresh)
            .put("expiresIn", expiresInLabel(config.accessTokenTtlMs))
            .put("expiresInSeconds", config.accessTokenTtlMs / 1000)
    }

    private fun authResponse(account: JSONObject, tokens: JSONObject, status: Int = 200): Response {
        val user = publicUser(account)
        val inner = JSONObject()
            .put("user", user)
            .put("accessToken", tokens.getString("accessToken"))
            .put("refreshToken", tokens.getString("refreshToken"))
            .put("expiresIn", tokens.optString("expiresIn", "24h"))
            .put("expiresInSeconds", tokens.optLong("expiresInSeconds", config.accessTokenTtlMs / 1000))
        val payload = JSONObject()
            .put("success", true)
            .put("data", inner)
            .put("user", user)
            .put("accessToken", tokens.getString("accessToken"))
            .put("refreshToken", tokens.getString("refreshToken"))
            .put("expiresIn", tokens.optString("expiresIn", "24h"))
        return json(status, payload)
    }

    private fun userIdForEmail(email: String): String {
        val normalized = email.lowercase(Locale.US)
        if (normalized == "patient@test.local") return DEFAULT_PATIENT_ID
        if (normalized == "doctor@test.local") return DEFAULT_DOCTOR_ID
        return "u-" + sha256Hex(normalized).substring(0, 12)
    }

    private fun queueSessionCookie(accessToken: String, refreshToken: String) {
        responseCookies.add(
            SESSION_COOKIE + "=" + accessToken + TOKEN_SEPARATOR + refreshToken +
                "; Path=/api; HttpOnly; SameSite=Lax; Max-Age=" + (config.refreshTokenTtlMs / 1000)
        )
    }

    private fun queueClearCookie() {
        responseCookies.add(SESSION_COOKIE + "=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0")
    }

    // ---------------------------------------------------------------- users

    private fun routeUsers(
        method: Method,
        uri: String,
        parts: List<String>,
        session: IHTTPSession,
        account: JSONObject
    ): Response {
        if (parts.size == 3 && parts[2] == "me") {
            if (method == Method.GET) {
                val user = publicUser(account)
                return json(Response.Status.OK, JSONObject()
                    .put("success", true)
                    .put("data", user)
                    .put("user", user))
            }
            if (method == Method.PUT || method == Method.POST) return updateProfile(account, session)
        }
        if (parts.size == 4 && parts[2] == "me" && parts[3] == PW_FIELD) {
            if (method == Method.PUT || method == Method.POST) return handleChangePassword(account, session)
        }
        if (parts.size == 3 && parts[2] == "check-email" && method == Method.POST) {
            val b = body(session)
            val email = b.optString("email").trim().lowercase(Locale.US)
            val available = email.isNotEmpty() && accounts.values.none { it.optString("email").equals(email, true) }
            return json(Response.Status.OK, JSONObject()
                .put("success", true)
                .put("available", available)
                .put("data", JSONObject().put("available", available).put("email", email)))
        }
        if (parts.size == 3 && parts[2] == "check-username" && method == Method.POST) {
            val b = body(session)
            val username = b.optString("username").trim()
            val available = username.isNotEmpty()
            return json(Response.Status.OK, JSONObject()
                .put("success", true)
                .put("available", available)
                .put("data", JSONObject().put("available", available).put("username", username)))
        }
        return notFound(method, uri)
    }

    private fun updateProfile(account: JSONObject, session: IHTTPSession): Response {
        val b = body(session)
        val newEmail = b.optString("email").trim().lowercase(Locale.US)
        if (newEmail.isNotEmpty() && !newEmail.equals(account.optString("email"), true)) {
            if (!newEmail.contains("@") || !newEmail.contains(".")) {
                return errorResponse(400, "VALIDATION_ERROR", "Укажите корректный email")
            }
            if (accounts.values.any { it.optString("email").equals(newEmail, true) }) {
                return errorResponse(409, "CONFLICT", "Пользователь с таким email уже существует")
            }
            account.put("email", newEmail)
        }
        listOf("firstName", "lastName", "middleName", "phone", "category", "city", "specialty", "clinicName")
            .forEach { field ->
                if (b.has(field)) account.put(field, b.optString(field))
            }
        account.put("updatedAt", iso(System.currentTimeMillis()))
        saveState()
        val user = publicUser(account)
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("message", "Профиль обновлён")
            .put("data", user)
            .put("user", user))
    }

    // ---------------------------------------------------------------- chats

    private fun routeChats(
        method: Method,
        uri: String,
        parts: List<String>,
        session: IHTTPSession,
        account: JSONObject
    ): Response {
        val userId = account.getString("id")
        if (parts.size == 2) {
            return when (method) {
                Method.GET -> listChats(session, account)
                Method.POST -> createUserChat(session, account)
                else -> notFound(method, uri)
            }
        }
        if (parts[2] == "invites") {
            return when {
                method == Method.POST && parts.size == 3 -> createInvite(session, account)
                method == Method.GET && parts.size == 3 -> listInvites(account)
                method == Method.DELETE && parts.size == 4 -> revokeInvite(parts[3], account)
                else -> notFound(method, uri)
            }
        }
        if (parts[2] == "settings") {
            if (method == Method.PUT || method == Method.POST) {
                return json(Response.Status.OK, JSONObject().put("success", true))
            }
            return notFound(method, uri)
        }
        val chatId = parts[2]
        val chat = chats[chatId] ?: return errorResponse(404, "CHAT_NOT_FOUND", "Чат не найден")
        if (!isParticipant(chat, userId)) {
            return errorResponse(403, "FORBIDDEN", "Нет доступа к этому чату")
        }
        if (parts.size == 3) {
            return when (method) {
                Method.GET -> jsonOk(chatView(chat))
                Method.PUT -> {
                    val b = body(session)
                    if (b.has("metadata")) chat.put("metadata", b.opt("metadata"))
                    if (b.has("settings")) chat.put("settings", b.opt("settings"))
                    chat.put("updatedAt", iso(System.currentTimeMillis()))
                    saveState()
                    jsonOk(chatView(chat))
                }
                Method.DELETE -> {
                    chats.remove(chatId)
                    messages.remove(chatId)
                    freeUntil.remove(chatId)
                    saveState()
                    json(Response.Status.OK, JSONObject().put("success", true).put("message", "Чат удалён"))
                }
                else -> notFound(method, uri)
            }
        }
        return when (parts[3]) {
            "messages" -> when (method) {
                Method.GET -> getMessages(chatId, session)
                Method.POST -> postMessage(chat, session, account)
                else -> notFound(method, uri)
            }
            "read" -> {
                chat.put("unreadCount", 0)
                chat.put("lastReadAt", iso(System.currentTimeMillis()))
                saveState()
                json(Response.Status.OK, JSONObject().put("success", true).put("data", JSONObject().put("unreadCount", 0)))
            }
            "participants" -> jsonOk(chatParticipants(chat))
            "keys" -> jsonOk(keysForChat(chat))
            "olm-claim" -> jsonOk(JSONObject().put("keys", keysForChat(chat)))
            "pricing" -> jsonOk(pricingForChat(chatId))
            "check-free" -> jsonOk(checkFreeFor(chatId))
            "message-status" -> {
                if (method == Method.POST) {
                    val b = body(session)
                    val ids = b.optJSONArray("messageIds") ?: JSONArray()
                    val rows = JSONArray()
                    for (i in 0 until ids.length()) {
                        rows.put(JSONObject()
                            .put("messageId", ids.optString(i))
                            .put("status", "delivered")
                            .put("deliveredAt", iso(System.currentTimeMillis())))
                    }
                    jsonOk(rows)
                } else {
                    notFound(method, uri)
                }
            }
            "merge" -> errorResponse(400, "VALIDATION_ERROR", "Объединение чатов в mock не поддерживается")
            else -> notFound(method, uri)
        }
    }

    private fun listChats(session: IHTTPSession, account: JSONObject): Response {
        val userId = account.getString("id")
        val page = (query(session, "page")?.toIntOrNull() ?: 1).coerceAtLeast(1)
        val limit = (query(session, "limit")?.toIntOrNull() ?: 50).coerceIn(1, 100)
        val search = query(session, "search")?.trim()?.lowercase(Locale.US) ?: ""
        val status = query(session, "status")
        val all = chats.values
            .filter { isParticipant(it, userId) }
            .filter { status == null || status.isEmpty() || it.optString("status") == status }
            .filter {
                search.isEmpty() ||
                    it.optString("doctorName").lowercase(Locale.US).contains(search) ||
                    it.optString("patientName").lowercase(Locale.US).contains(search) ||
                    it.optString("specialty").lowercase(Locale.US).contains(search)
            }
            .sortedByDescending { parseIso(it.optString("lastMessageAt")) ?: 0L }
        val total = all.size
        val from = ((page - 1) * limit).coerceAtMost(total)
        val to = (from + limit).coerceAtMost(total)
        val data = JSONArray()
        for (i in from until to) data.put(chatView(all[i]))
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("data", data)
            .put("pagination", pagination(total, page, limit)))
    }

    private fun createUserChat(session: IHTTPSession, account: JSONObject): Response {
        val b = body(session)
        val userId = account.getString("id")
        val role = account.optString("role", "patient")
        val doctorId = b.optString("doctorId", if (role == "patient") DEFAULT_DOCTOR_ID else userId)
        val patientId = b.optString("patientId", if (role == "patient") userId else "peer-patient-" + shortId(userId))
        val doctor = accounts[doctorId] ?: participantUser(doctorId)
        val patient = accounts[patientId] ?: participantUser(patientId)
        val chatId = "chat-" + randomToken(6)
        val now = System.currentTimeMillis()
        createChat(
            chatId,
            doctorId,
            patientId,
            fullName(doctor).ifEmpty { "Врач" },
            if (doctor.optString("role") == "doctor") doctor.optString("specialty").ifEmpty { "Терапевт" } else "Терапевт",
            fullName(patient).ifEmpty { "Пациент" },
            now,
            config.newChatFreeHours
        )
        saveState()
        return json(statusOf(201), JSONObject()
            .put("success", true)
            .put("data", chatView(chats[chatId]!!)))
    }

    private fun chatView(chat: JSONObject): JSONObject {
        val out = JSONObject(chat.toString())
        val chatId = chat.getString("id")
        val free = isChatFree(chatId)
        val doctorId = chat.optString("doctorId").ifEmpty { chat.optJSONObject("doctor")?.optString("userId") ?: "" }
        val patientId = chat.optString("patientId").ifEmpty { chat.optJSONObject("patient")?.optString("userId") ?: "" }
        val doctorUser = participantUser(doctorId)
        val patientUser = participantUser(patientId)
        out.put("doctor", JSONObject()
            .put("userId", doctorId)
            .put("id", doctorId)
            .put("fullName", fullName(doctorUser))
            .put("specialty", chat.optString("specialty"))
            .put("user", doctorUser))
        out.put("patient", JSONObject()
            .put("userId", patientId)
            .put("id", patientId)
            .put("fullName", fullName(patientUser))
            .put("user", patientUser))
        out.put("isFree", free)
        out.put("freeUntil", freeUntil[chatId]?.let { iso(it) } ?: JSONObject.NULL)
        out.put("pricePerMessage", config.messagePriceRub)
        out.put("currency", "RUB")
        return out
    }

    private fun chatParticipants(chat: JSONObject): JSONArray {
        val rows = JSONArray()
        val doctorId = chat.optString("doctorId").ifEmpty { chat.optJSONObject("doctor")?.optString("userId") ?: "" }
        val patientId = chat.optString("patientId").ifEmpty { chat.optJSONObject("patient")?.optString("userId") ?: "" }
        rows.put(participantUser(doctorId))
        rows.put(participantUser(patientId))
        return rows
    }

    private fun isParticipant(chat: JSONObject, userId: String): Boolean {
        val doctorId = chat.optString("doctorId").ifEmpty { chat.optJSONObject("doctor")?.optString("userId") ?: "" }
        val patientId = chat.optString("patientId").ifEmpty { chat.optJSONObject("patient")?.optString("userId") ?: "" }
        return userId == doctorId || userId == patientId
    }

    private fun getMessages(chatId: String, session: IHTTPSession): Response {
        val page = (query(session, "page")?.toIntOrNull() ?: 1).coerceAtLeast(1)
        val limit = (query(session, "limit")?.toIntOrNull() ?: 50).coerceIn(1, 200)
        val before = parseIso(query(session, "before"))
        val all = (messages[chatId] ?: mutableListOf())
            .filter { before == null || (parseIso(it.optString("createdAt")) ?: Long.MAX_VALUE) < before }
            .sortedBy { parseIso(it.optString("createdAt")) ?: 0L }
        val total = all.size
        val end = (total - (page - 1) * limit).coerceIn(0, total)
        val start = (end - limit).coerceAtLeast(0)
        val rows = JSONArray()
        for (i in start until end) rows.put(JSONObject(all[i].toString()))
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("data", rows)
            .put("pagination", pagination(total, page, limit)))
    }

    private fun postMessage(chat: JSONObject, session: IHTTPSession, account: JSONObject): Response {
        val chatId = chat.getString("id")
        val senderId = account.getString("id")
        val b = body(session)
        val envelope = b.optJSONObject("envelope") ?: b.optJSONObject("encryptedEnvelope")
        if (envelope == null) {
            return errorResponse(400, "VALIDATION_ERROR", "Сообщение должно быть зашифровано: нужен envelope (plaintext запрещён)")
        }
        val ciphertext = envelope.optString("ciphertext")
        if (ciphertext.isEmpty()) {
            return errorResponse(400, "VALIDATION_ERROR", "В envelope отсутствует ciphertext")
        }
        val isFree = isChatFree(chatId)
        var price = 0
        if (!isFree && senderId == chat.optString("patientId")) {
            price = config.messagePriceRub
            val balance = balanceOf(senderId)
            if (balance.optInt("amount") < price) {
                return errorResponse(402, "INSUFFICIENT_FUNDS", "Недостаточно средств на балансе. Пополните баланс тестовым платежом (+1000 ₽).")
            }
            adjustBalance(senderId, -price)
            addTransaction(
                userId = senderId,
                type = "payment",
                category = "message",
                amount = -price,
                description = "Сообщение в чате",
                metadata = JSONObject().put("chatId", chatId).put("price", price)
            )
        }
        val now = System.currentTimeMillis()
        val m = msg(chatId, senderId, "", now, isFree)
        m.put("metadata", JSONObject().put("e2e", envelope))
        m.put("isEncrypted", true)
        m.put("price", price)
        m.put("currency", "RUB")
        val list = messages.getOrPut(chatId) { ArrayList() }
        list.add(m)
        chat.put("lastMessageAt", iso(now))
        chat.put("lastMessageText", if (isFree) "Зашифрованное сообщение" else "Зашифрованное сообщение (оплачено)")
        chat.put("updatedAt", iso(now))
        saveState()
        onLog("MOCK message chat=" + chatId + " sender=" + senderId.takeLast(6) + " free=" + isFree + " price=" + price)
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("data", m)
            .put("message", m))
    }

    private fun routeMessages(
        method: Method,
        uri: String,
        parts: List<String>,
        session: IHTTPSession,
        account: JSONObject
    ): Response {
        val userId = account.getString("id")
        if (parts.size == 4 && parts[2] == "deletions" && parts[3] == "pending" && method == Method.GET) {
            return jsonOk(JSONArray())
        }
        if (parts.size == 4 && parts[2] == "deletions" && parts[3] != "pending") {
            return json(Response.Status.OK, JSONObject().put("success", true))
        }
        if (parts.size < 3) return notFound(method, uri)
        val messageId = parts[2]
        val action = parts.getOrNull(3)
        var found: JSONObject? = null
        var ownerChatId: String? = null
        for ((chatId, list) in messages) {
            val chat = chats[chatId] ?: continue
            if (!isParticipant(chat, userId)) continue
            val m = list.firstOrNull { it.optString("id") == messageId }
            if (m != null) {
                found = m
                ownerChatId = chatId
                break
            }
        }
        val message = found ?: return errorResponse(404, "NOT_FOUND", "Сообщение не найдено")
        return when {
            action == "ack" && method == Method.POST -> json(Response.Status.OK, JSONObject()
                .put("success", true)
                .put("data", JSONObject().put("messageId", messageId).put("status", "delivered")))
            (action == "delete-everywhere" && method == Method.POST) ||
                (action == null && method == Method.DELETE) -> {
                message.put("deletedAt", iso(System.currentTimeMillis()))
                message.put("content", "")
                message.put("isDeleted", true)
                saveState()
                onLog("MOCK message deleted chat=" + (ownerChatId ?: "") + " id=" + messageId)
                json(Response.Status.OK, JSONObject()
                    .put("success", true)
                    .put("data", JSONObject().put("messageId", messageId).put("deleted", true)))
            }
            else -> notFound(method, uri)
        }
    }

    private fun msg(
        chatId: String,
        senderId: String,
        content: String,
        createdAtMs: Long,
        isFree: Boolean
    ): JSONObject {
        val senderName = when (senderId) {
            DEFAULT_DOCTOR_ID -> "Иванов А.Б."
            "doctor-mock-2" -> "Петрова М.С."
            else -> "Тест"
        }
        return JSONObject()
            .put("id", "msg-" + UUID.randomUUID().toString().substring(0, 8))
            .put("chatId", chatId)
            .put("senderId", senderId)
            .put("sender", JSONObject()
                .put("id", senderId)
                .put("firstName", senderName)
                .put("fullName", senderName)
                .put("role", if (senderId.startsWith("doctor")) "doctor" else "patient"))
            .put("content", content)
            .put("type", "text")
            .put("createdAt", iso(createdAtMs))
            .put("status", "delivered")
            .put("isFree", isFree)
            .put("isEncrypted", content.isEmpty())
    }

    // ---------------------------------------------------------------- keys

    private fun registerKey(account: JSONObject, session: IHTTPSession): Response {
        val b = body(session)
        val userId = account.getString("id")
        val keyId = b.optString("keyId").ifEmpty { b.optString("id") }.ifEmpty { "key-" + randomToken(4) }
        val publicKey = b.optString("publicKey")
        val algorithm = b.optString("algorithm", "x25519-box")
        if (publicKey.isEmpty()) {
            return errorResponse(400, "VALIDATION_ERROR", "publicKey обязателен")
        }
        if (algorithm != "x25519-box") {
            return errorResponse(400, "VALIDATION_ERROR", "Поддерживается только алгоритм x25519-box")
        }
        val list = userKeys.getOrPut(userId) { ArrayList() }
        val existing = list.firstOrNull { it.optString("keyId") == keyId }
        if (existing != null) {
            list.remove(existing)
        }
        val key = JSONObject()
            .put("userId", userId)
            .put("keyId", keyId)
            .put("publicKey", publicKey)
            .put("algorithm", algorithm)
            .put("deviceName", b.optString("deviceName", "mock-device"))
            .put("isActive", true)
            .put("registeredAt", iso(System.currentTimeMillis()))
        list.add(key)
        saveState()
        onLog("MOCK key registered user=" + userId.takeLast(6) + " algorithm=" + algorithm)
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("keyId", keyId)
            .put("data", JSONObject().put("keyId", keyId).put("algorithm", algorithm).put("userId", userId)))
    }

    private fun keysArrayFor(userId: String): JSONArray {
        val rows = JSONArray()
        (userKeys[userId] ?: mutableListOf()).forEach { rows.put(JSONObject(it.toString())) }
        return rows
    }

    private fun keysForChat(chat: JSONObject): JSONArray {
        val rows = JSONArray()
        val doctorId = chat.optString("doctorId").ifEmpty { chat.optJSONObject("doctor")?.optString("userId") ?: "" }
        val patientId = chat.optString("patientId").ifEmpty { chat.optJSONObject("patient")?.optString("userId") ?: "" }
        listOf(doctorId, patientId).distinct().forEach { uid ->
            if (uid.isEmpty()) return@forEach
            val list = userKeys[uid]
            if (list.isNullOrEmpty()) {
                rows.put(JSONObject()
                    .put("userId", uid)
                    .put("keyId", "mock-" + shortId(uid) + "-key")
                    .put("publicKey", "CQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
                    .put("algorithm", "x25519-box")
                    .put("deviceName", "mock-peer-test-only")
                    .put("isActive", true))
            } else {
                list.forEach { rows.put(JSONObject(it.toString())) }
            }
        }
        return rows
    }

    // ---------------------------------------------------------------- payments

    private fun routePayments(
        method: Method,
        uri: String,
        parts: List<String>,
        session: IHTTPSession,
        account: JSONObject
    ): Response {
        val userId = account.getString("id")
        val role = account.optString("role", "patient")
        if (parts[1] == "transactions") {
            if (parts.size == 3 && parts[2] == "balance" && method == Method.GET) {
                return jsonOk(balanceOf(userId))
            }
            if (parts.size == 2 && method == Method.GET) {
                return json(Response.Status.OK, transactionsResponse(userId, session))
            }
            return notFound(method, uri)
        }
        return when (parts.getOrNull(2)) {
            "methods" -> if (method == Method.GET) jsonOk(paymentMethods()) else notFound(method, uri)
            "pricing" -> if (method == Method.GET) jsonOk(pricingInfo()) else notFound(method, uri)
            "check-free" -> {
                if (method != Method.POST && method != Method.GET) return notFound(method, uri)
                val b = bodyOrEmpty(session)
                val chatId = b.optString("chatId").ifEmpty { query(session, "chatId") ?: "" }
                if (chatId.isEmpty()) return errorResponse(400, "VALIDATION_ERROR", "chatId обязателен")
                val chat = chats[chatId] ?: return errorResponse(404, "CHAT_NOT_FOUND", "Чат не найден")
                if (!isParticipant(chat, userId)) return errorResponse(403, "FORBIDDEN", "Нет доступа к этому чату")
                jsonOk(checkFreeFor(chatId))
            }
            "process" -> if (method == Method.POST) processPayment(account, session) else notFound(method, uri)
            "test-topup" -> if (method == Method.POST) testTopUp(account) else notFound(method, uri)
            "doctor" -> {
                if (role != "doctor") return errorResponse(403, "FORBIDDEN", "Только для врача")
                when {
                    parts.getOrNull(3) == "balance" && method == Method.GET -> jsonOk(balanceOf(userId))
                    parts.getOrNull(3) == "transactions" && method == Method.GET ->
                        json(Response.Status.OK, transactionsResponse(userId, session))
                    parts.getOrNull(3) == "payouts" && method == Method.POST ->
                        errorResponse(403, "POLICY_DENIED", "Выплаты в mock не проводятся")
                    else -> notFound(method, uri)
                }
            }
            "payouts" -> errorResponse(403, "POLICY_DENIED", "Выплаты в mock не проводятся")
            "statistics" -> errorResponse(403, "FORBIDDEN", "Недостаточно прав")
            else -> notFound(method, uri)
        }
    }

    private fun paymentMethods(): JSONArray {
        return JSONArray().put(JSONObject()
            .put("id", TEST_BALANCE_METHOD)
            .put("name", "Тестовый баланс")
            .put("description", "Бесплатное тестовое пополнение +1000 ₽ (имитация оплаты)")
            .put("enabled", config.testBalanceEnabled)
            .put("currency", "RUB")
            .put("simulated", true))
    }

    private fun pricingInfo(): JSONObject {
        return JSONObject()
            .put("messagePrice", config.messagePriceRub)
            .put("messagePriceRub", config.messagePriceRub)
            .put("fileUploadPrice", config.filePriceRub)
            .put("currency", "RUB")
            .put("freePeriodDays", 7)
            .put("newChatFreeHours", config.newChatFreeHours)
            .put("subscription", JSONObject()
                .put("monthlyPrice", 500)
                .put("yearlyPrice", 5000)
                .put("currency", "RUB"))
            .put("revenueSplit", JSONObject().put("doctor", 0.8).put("clinic", 0.2))
    }

    private fun pricingForChat(chatId: String): JSONObject {
        val free = isChatFree(chatId)
        return JSONObject()
            .put("chatId", chatId)
            .put("pricePerMessage", config.messagePriceRub)
            .put("currency", "RUB")
            .put("newChatFreeHours", config.newChatFreeHours)
            .put("isFree", free)
            .put("freeUntil", freeUntil[chatId]?.let { iso(it) } ?: JSONObject.NULL)
    }

    private fun isChatFree(chatId: String): Boolean {
        val until = freeUntil[chatId] ?: return false
        return System.currentTimeMillis() < until
    }

    private fun checkFreeFor(chatId: String): JSONObject {
        val free = isChatFree(chatId)
        return JSONObject()
            .put("chatId", chatId)
            .put("isFree", free)
            .put("reason", if (free) "new_chat_free_window" else "free_window_expired")
            .put("freeUntil", freeUntil[chatId]?.let { iso(it) } ?: JSONObject.NULL)
            .put("freeWindowHours", config.newChatFreeHours)
            .put("pricePerMessage", config.messagePriceRub)
            .put("currency", "RUB")
    }

    private fun testTopUp(account: JSONObject): Response {
        val userId = account.getString("id")
        if (!config.testBalanceEnabled) {
            return errorResponse(403, "POLICY_DENIED", "Тестовые платежи отключены")
        }
        val amount = TEST_TOPUP_AMOUNT
        val balance = balanceOf(userId)
        val newAmount = balance.optInt("amount") + amount
        setBalance(userId, newAmount)
        val now = System.currentTimeMillis()
        val paymentId = "pay-" + randomToken(6)
        val payment = JSONObject()
            .put("id", paymentId)
            .put("userId", userId)
            .put("amount", amount)
            .put("currency", "RUB")
            .put("status", "succeeded")
            .put("method", TEST_BALANCE_METHOD)
            .put("simulated", true)
            .put("description", "Тестовое пополнение +1000 ₽")
            .put("createdAt", iso(now))
            .put("receipt", JSONObject()
                .put("number", "MOCK-" + randomToken(3).uppercase(Locale.US))
                .put("provider", "test_gateway")
                .put("issuedAt", iso(now)))
        val tx = addTransaction(
            userId = userId,
            type = "deposit",
            category = "test_topup",
            amount = amount,
            description = "Тестовое пополнение +1000 ₽ (имитация оплаты)",
            metadata = JSONObject().put("simulated", true).put("paymentId", paymentId).put("method", TEST_BALANCE_METHOD)
        )
        val updatedBalance = balanceOf(userId)
        saveState()
        onLog("MOCK test-topup user=" + userId.takeLast(6) + " +" + amount + " RUB balance=" + updatedBalance.optInt("amount"))
        val data = JSONObject()
            .put("payment", payment)
            .put("transaction", tx)
            .put("balance", updatedBalance)
        return json(statusOf(201), JSONObject()
            .put("success", true)
            .put("simulated", true)
            .put("message", "Тестовый платёж проведён: баланс пополнен на " + amount + " ₽")
            .put("data", data)
            .put("payment", payment)
            .put("transaction", tx)
            .put("balance", updatedBalance))
    }

    private fun processPayment(account: JSONObject, session: IHTTPSession): Response {
        val userId = account.getString("id")
        val b = body(session)
        val type = b.optString("type", "message").lowercase(Locale.US)
        if (type == "deposit") {
            if (!config.testBalanceEnabled) {
                return errorResponse(403, "POLICY_DENIED", "Тестовые платежи отключены")
            }
            val amount = b.optInt("amount", 0)
            if (amount <= 0) return errorResponse(400, "VALIDATION_ERROR", "Сумма должна быть положительной")
            adjustBalance(userId, amount)
            val tx = addTransaction(userId, "deposit", "deposit", amount, "Топ-up баланса", JSONObject().put("simulated", true))
            saveState()
            return json(statusOf(201), JSONObject()
                .put("success", true)
                .put("data", JSONObject().put("transaction", tx).put("balance", balanceOf(userId))))
        }
        val price = when (type) {
            "file" -> {
                val filePrice = config.filePriceRub
                filePrice
            }
            else -> config.messagePriceRub
        }
        val chatId = b.optString("chatId")
        if (chatId.isNotEmpty()) {
            val chat = chats[chatId] ?: return errorResponse(404, "CHAT_NOT_FOUND", "Чат не найден")
            if (!isParticipant(chat, userId)) return errorResponse(403, "FORBIDDEN", "Нет доступа к этому чату")
            if (type != "file" && isChatFree(chatId)) {
                return json(Response.Status.OK, JSONObject()
                    .put("success", true)
                    .put("data", JSONObject()
                        .put("charged", false)
                        .put("isFree", true)
                        .put("reason", "new_chat_free_window")
                        .put("transaction", JSONObject.NULL)
                        .put("balance", balanceOf(userId))))
            }
        }
        val balance = balanceOf(userId)
        if (balance.optInt("amount") < price) {
            return errorResponse(402, "INSUFFICIENT_FUNDS", "Недостаточно средств на балансе")
        }
        adjustBalance(userId, -price)
        val category = if (type == "file") "file" else "message"
        val tx = addTransaction(
            userId, "payment", category, -price,
            if (category == "file") "Загрузка файла" else "Сообщение в чате",
            JSONObject().put("chatId", chatId).put("type", type)
        )
        saveState()
        val updated = balanceOf(userId)
        val split = JSONObject().put("doctor", 0.8).put("clinic", 0.2)
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("data", JSONObject()
                .put("charged", true)
                .put("isFree", false)
                .put("amount", price)
                .put("currency", "RUB")
                .put("transaction", tx)
                .put("balance", updated)
                .put("revenueSplit", split))
            .put("revenueSplit", split))
    }

    private fun balanceOf(userId: String): JSONObject {
        val stored = balances[userId]
        val amount = stored?.optInt("amount") ?: 0
        return JSONObject()
            .put("userId", userId)
            .put("amount", amount)
            .put("available", amount)
            .put("reserved", 0)
            .put("currency", "RUB")
    }

    private fun setBalance(userId: String, amount: Int) {
        balances[userId] = JSONObject().put("amount", amount.coerceAtLeast(0)).put("currency", "RUB")
    }

    private fun adjustBalance(userId: String, delta: Int) {
        val current = balances[userId]?.optInt("amount") ?: 0
        setBalance(userId, current + delta)
    }

    private fun addTransaction(
        userId: String,
        type: String,
        category: String,
        amount: Int,
        description: String,
        metadata: JSONObject?
    ): JSONObject {
        val now = System.currentTimeMillis()
        val tx = JSONObject()
            .put("id", "tx-" + randomToken(6))
            .put("userId", userId)
            .put("type", type)
            .put("category", category)
            .put("amount", amount)
            .put("currency", "RUB")
            .put("status", "completed")
            .put("description", description)
            .put("createdAt", iso(now))
            .put("metadata", metadata ?: JSONObject())
        transactions.add(tx)
        return tx
    }

    private fun transactionsResponse(userId: String, session: IHTTPSession): JSONObject {
        val page = (query(session, "page")?.toIntOrNull() ?: 1).coerceAtLeast(1)
        val limit = (query(session, "limit")?.toIntOrNull() ?: 20).coerceIn(1, 100)
        val all = transactions
            .filter { it.optString("userId") == userId }
            .sortedByDescending { parseIso(it.optString("createdAt")) ?: 0L }
        val total = all.size
        val from = ((page - 1) * limit).coerceAtMost(total)
        val to = (from + limit).coerceAtMost(total)
        val rows = JSONArray()
        for (i in from until to) rows.put(JSONObject(all[i].toString()))
        return JSONObject()
            .put("success", true)
            .put("data", rows)
            .put("pagination", pagination(total, page, limit))
    }

    // ---------------------------------------------------------------- appointments

    private fun routeAppointments(
        method: Method,
        uri: String,
        parts: List<String>,
        session: IHTTPSession,
        account: JSONObject
    ): Response {
        val userId = account.getString("id")
        if (parts.size == 2) {
            return when (method) {
                Method.GET -> listAppointments(session, account)
                Method.POST -> createAppointment(session, account)
                else -> notFound(method, uri)
            }
        }
        if (parts[2] == "my" && method == Method.GET) return listAppointments(session, account)
        val apptId = parts[2]
        val appt = appointments.firstOrNull { it.optString("id") == apptId }
            ?: return errorResponse(404, "NOT_FOUND", "Запись не найдена")
        if (appt.optString("doctorId") != userId && appt.optString("patientId") != userId) {
            return errorResponse(403, "FORBIDDEN", "Нет доступа к записи")
        }
        if (parts.size == 3) {
            return when (method) {
                Method.GET -> jsonOk(JSONObject(appt.toString()))
                Method.DELETE -> {
                    appt.put("status", "cancelled")
                    appt.put("updatedAt", iso(System.currentTimeMillis()))
                    saveState()
                    jsonOk(JSONObject(appt.toString()))
                }
                else -> notFound(method, uri)
            }
        }
        val action = parts[3]
        if ((method == Method.POST || method == Method.PATCH || method == Method.PUT)) {
            when (action) {
                "confirm", "complete", "cancel" -> {
                    val current = appt.optString("status")
                    if (current == "cancelled" || current == "completed") {
                        return errorResponse(409, "INVALID_STATE", "Запись уже в статусе " + current)
                    }
                    val target = when (action) {
                        "confirm" -> "confirmed"
                        "complete" -> "completed"
                        else -> "cancelled"
                    }
                    appt.put("status", target)
                    appt.put("updatedAt", iso(System.currentTimeMillis()))
                    saveState()
                    return jsonOk(JSONObject(appt.toString()))
                }
                "reschedule" -> {
                    val b = body(session)
                    val start = parseIso(b.optString("startTime"))
                        ?: return errorResponse(400, "VALIDATION_ERROR", "Укажите startTime")
                    val end = parseIso(b.optString("endTime")) ?: (start + 30 * 60_000L)
                    if (end <= start) return errorResponse(400, "VALIDATION_ERROR", "endTime должен быть позже startTime")
                    appt.put("startTime", iso(start))
                    appt.put("endTime", iso(end))
                    appt.put("status", "rescheduled")
                    appt.put("updatedAt", iso(System.currentTimeMillis()))
                    saveState()
                    return jsonOk(JSONObject(appt.toString()))
                }
            }
        }
        return notFound(method, uri)
    }

    private fun listAppointments(session: IHTTPSession, account: JSONObject): Response {
        val userId = account.getString("id")
        val role = account.optString("role", "patient")
        val page = (query(session, "page")?.toIntOrNull() ?: 1).coerceAtLeast(1)
        val limit = (query(session, "limit")?.toIntOrNull() ?: 50).coerceIn(1, 100)
        val statusFilter = query(session, "status")
        val typeFilter = query(session, "type")
        val fromDate = parseIso(query(session, "startDate"))
        val toDate = parseIso(query(session, "endDate"))
        val all = appointments
            .filter { if (role == "doctor") it.optString("doctorId") == userId else it.optString("patientId") == userId }
            .filter { statusFilter.isNullOrEmpty() || it.optString("status") == statusFilter }
            .filter { typeFilter.isNullOrEmpty() || it.optString("type") == typeFilter }
            .filter {
                val t = parseIso(it.optString("startTime")) ?: 0L
                (fromDate == null || t >= fromDate) && (toDate == null || t <= toDate)
            }
            .sortedBy { parseIso(it.optString("startTime")) ?: 0L }
        val total = all.size
        val from = ((page - 1) * limit).coerceAtMost(total)
        val to = (from + limit).coerceAtMost(total)
        val rows = JSONArray()
        for (i in from until to) rows.put(JSONObject(all[i].toString()))
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("data", rows)
            .put("pagination", pagination(total, page, limit)))
    }

    private fun createAppointment(session: IHTTPSession, account: JSONObject): Response {
        val b = body(session)
        val userId = account.getString("id")
        val role = account.optString("role", "patient")
        val doctorId = b.optString("doctorId", DEFAULT_DOCTOR_ID).ifEmpty { DEFAULT_DOCTOR_ID }
        val patientId = if (role == "doctor") b.optString("patientId", "peer-patient-1") else userId
        val doctorAccount = accounts[doctorId] ?: participantUser(doctorId)
        val now = System.currentTimeMillis()
        val start = parseIso(b.optString("startTime")) ?: (now + DAY_MS)
        val end = parseIso(b.optString("endTime")) ?: (start + 30 * 60_000L)
        if (end <= start) return errorResponse(400, "VALIDATION_ERROR", "endTime должен быть позже startTime")
        if (b.optString("startTime").isNotEmpty() && start < now - 60_000L) {
            return errorResponse(400, "VALIDATION_ERROR", "Нельзя записаться на прошедшее время")
        }
        val doctorName = fullName(doctorAccount).ifEmpty { b.optString("doctorName", "Иванов Алексей Борисович") }
        val specialty = b.optString("specialty", doctorAccount.optString("specialty").ifEmpty { "Терапевт" })
        val appt = appointment(
            "appt-" + randomToken(6),
            doctorId,
            patientId,
            doctorName,
            specialty,
            start,
            end,
            b.optString("type", "online"),
            "pending",
            b.optString("reason", b.optString("patientNote", "Консультация")),
            b.optString("clinicName", doctorAccount.optString("clinicName", "Клиника LOOMED"))
        )
        appt.put("createdAt", iso(now))
        appt.put("updatedAt", iso(now))
        appointments.add(appt)
        saveState()
        onLog("MOCK appointment created id=" + appt.getString("id") + " doctor=" + doctorId.takeLast(6))
        return json(statusOf(201), JSONObject()
            .put("success", true)
            .put("data", appt))
    }

    // ---------------------------------------------------------------- QR invites / guest

    private fun doctorPreview(doctorId: String): JSONObject {
        val acc = accounts[doctorId] ?: participantUser(doctorId)
        val specialty = acc.optString("specialty").ifEmpty { "Терапевт" }
        val clinicName = acc.optString("clinicName").ifEmpty { "Клиника LOOMED" }
        return JSONObject()
            .put("id", doctorId)
            .put("fullName", fullName(acc).ifEmpty { "Иванов Алексей Борисович" })
            .put("specialty", specialty)
            .put("specialties", JSONArray().put(specialty))
            .put("clinic", JSONObject().put("id", "clinic-mock").put("name", clinicName))
    }

    private fun createInvite(session: IHTTPSession, account: JSONObject): Response {
        val doctorId = account.getString("id")
        if (account.optString("role") != "doctor") {
            return errorResponse(403, "FORBIDDEN", "Только врач может создать приглашение")
        }
        val b = bodyOrEmpty(session)
        val days = (b.optInt("expiresInDays", 7)).coerceIn(1, 90)
        val now = System.currentTimeMillis()
        val expiresAt = now + days * DAY_MS
        // Как настоящий сервер: у врача активно только последнее приглашение.
        invites.filter { it.optString("doctorId") == doctorId && !it.optBoolean("revoked", false) && it.optString("usedAt").isEmpty() }
            .forEach {
                it.put("revoked", true)
                it.put("revokedAt", iso(now))
            }
        val id = "inv-" + randomToken(6)
        val token = randomToken(32)
        val code = randomCode()
        val invite = JSONObject()
            .put("id", id)
            .put("inviteId", id)
            .put("token", token)
            .put("code", code)
            .put("doctorId", doctorId)
            .put("createdAt", iso(now))
            .put("expiresAt", iso(expiresAt))
            .put("usedAt", "")
            .put("usedBy", "")
            .put("revoked", false)
            .put("revokedAt", "")
        invites.add(invite)
        saveState()
        val doctor = doctorPreview(doctorId)
        val inviteUrl = INVITE_URL_PREFIX + token
        onLog("MOCK invite created id=" + id + " doctor=" + doctorId.takeLast(6) + " expires=" + iso(expiresAt))
        val payload = JSONObject()
            .put("success", true)
            .put("inviteId", id)
            .put("id", id)
            .put("token", token)
            .put("code", code)
            .put("inviteUrl", inviteUrl)
            .put("qrImage", JSONObject.NULL)
            .put("expiresAt", iso(expiresAt))
            .put("doctor", doctor)
            .put("data", JSONObject()
                .put("inviteId", id)
                .put("token", token)
                .put("code", code)
                .put("inviteUrl", inviteUrl)
                .put("qrImage", JSONObject.NULL)
                .put("expiresAt", iso(expiresAt))
                .put("doctor", doctor))
        return json(statusOf(201), payload)
    }

    private fun listInvites(account: JSONObject): Response {
        if (account.optString("role") != "doctor") {
            return errorResponse(403, "FORBIDDEN", "Только для врача")
        }
        val doctorId = account.getString("id")
        val now = System.currentTimeMillis()
        val rows = JSONArray()
        invites.filter { it.optString("doctorId") == doctorId }
            .sortedByDescending { parseIso(it.optString("createdAt")) ?: 0L }
            .forEach { inv ->
                val expiresAt = parseIso(inv.optString("expiresAt")) ?: 0L
                val expired = now > expiresAt
                val used = inv.optString("usedAt").isNotEmpty()
                val revoked = inv.optBoolean("revoked", false)
                rows.put(JSONObject(inv.toString())
                    .put("inviteId", inv.optString("id"))
                    .put("inviteUrl", INVITE_URL_PREFIX + inv.optString("token"))
                    .put("expired", expired)
                    .put("used", used)
                    .put("isActive", !expired && !used && !revoked))
            }
        return jsonOk(rows)
    }

    private fun revokeInvite(id: String, account: JSONObject): Response {
        val doctorId = account.getString("id")
        val invite = invites.firstOrNull {
            (it.optString("id") == id || it.optString("token") == id) && it.optString("doctorId") == doctorId
        } ?: return errorResponse(404, "NOT_FOUND", "Приглашение не найдено")
        if (invite.optString("role") != "doctor" && account.optString("role") != "doctor") {
            return errorResponse(403, "FORBIDDEN", "Только для врача")
        }
        invite.put("revoked", true)
        invite.put("revokedAt", iso(System.currentTimeMillis()))
        saveState()
        return json(Response.Status.OK, JSONObject().put("success", true).put("message", "Приглашение отозвано"))
    }

    private fun handleGuestInvitePreview(token: String): Response {
        val now = System.currentTimeMillis()
        val invite = invites.firstOrNull { it.optString("token") == token }
        if (invite == null) {
            return json(statusOf(404), JSONObject()
                .put("success", false)
                .put("code", "INVITE_NOT_FOUND")
                .put("valid", false)
                .put("expired", false)
                .put("alreadyUsed", false)
                .put("message", "Приглашение не найдено"))
        }
        val expiresAt = parseIso(invite.optString("expiresAt")) ?: 0L
        val used = invite.optString("usedAt").isNotEmpty()
        val revoked = invite.optBoolean("revoked", false)
        val expired = now > expiresAt || revoked
        val valid = !used && !expired
        val doctor = doctorPreview(invite.optString("doctorId"))
        return json(Response.Status.OK, JSONObject()
            .put("success", true)
            .put("valid", valid)
            .put("expired", expired && !used)
            .put("alreadyUsed", used)
            .put("revoked", revoked)
            .put("expiresAt", invite.optString("expiresAt"))
            .put("doctor", doctor)
            .put("data", JSONObject()
                .put("valid", valid)
                .put("expired", expired && !used)
                .put("alreadyUsed", used)
                .put("revoked", revoked)
                .put("expiresAt", invite.optString("expiresAt"))
                .put("doctor", doctor)))
    }

    private fun handleGuestJoin(session: IHTTPSession): Response {
        val b = body(session)
        val token = b.optString("token").trim()
        if (!b.optBoolean("consent", false)) {
            return errorResponse(403, "CONSENT_REQUIRED", "Нужно согласие на обработку персональных данных")
        }
        val invite = invites.firstOrNull { it.optString("token") == token }
            ?: return errorResponse(404, "INVITE_NOT_FOUND", "Приглашение не найдено")
        val now = System.currentTimeMillis()
        val expiresAt = parseIso(invite.optString("expiresAt")) ?: 0L
        if (invite.optString("usedAt").isNotEmpty()) {
            return errorResponse(410, "INVITE_USED", "Это приглашение уже использовано. Попросите врача создать новое.")
        }
        if (now > expiresAt || invite.optBoolean("revoked", false)) {
            return errorResponse(410, "INVITE_EXPIRED", "Приглашение истекло или отозвано. Попросите врача создать новое.")
        }
        val doctorId = invite.optString("doctorId")
        val doctor = doctorPreview(doctorId)
        val firstName = b.optString("firstName").trim().ifEmpty { "Гость" }
        val lastName = b.optString("lastName").trim()
        val guestId = "guest-" + randomToken(6)
        val guest = JSONObject()
            .put("id", guestId)
            .put("email", "")
            .put("role", "patient")
            .put("firstName", firstName)
            .put("lastName", lastName)
            .put("middleName", "")
            .put("phone", "")
            .put("specialty", "")
            .put("clinicName", "")
            .put("status", "active")
            .put("isGuest", true)
            .put("acceptAnyPassword", true)
            .put(PW_FIELD + "Salt", "")
            .put(PW_FIELD + "Hash", "")
            .put("createdAt", iso(now))
            .put("updatedAt", iso(now))
        accounts[guestId] = guest
        seedKeys(guestId, "mock-" + shortId(guestId) + "-key")
        val chatId = "chat-" + randomToken(6)
        createChat(
            chatId, doctorId, guestId,
            doctor.optString("fullName"), doctor.optString("specialty"),
            fullName(guest), now, config.newChatFreeHours
        )
        invite.put("usedAt", iso(now))
        invite.put("usedBy", guestId)
        val tokens = issueTokens(guestId)
        queueSessionCookie(tokens.getString("accessToken"), tokens.getString("refreshToken"))
        saveState()
        val user = publicUser(guest)
        val chat = chatView(chats[chatId]!!)
        val inner = JSONObject()
            .put("token", tokens.getString("accessToken"))
            .put("accessToken", tokens.getString("accessToken"))
            .put("refreshToken", tokens.getString("refreshToken"))
            .put("expiresIn", tokens.optString("expiresIn", "24h"))
            .put("user", user)
            .put("chat", chat)
        onLog("MOCK guest joined invite=" + invite.optString("id") + " guest=" + guestId.takeLast(6) + " chat=" + chatId)
        return json(statusOf(201), JSONObject()
            .put("success", true)
            .put("token", tokens.getString("accessToken"))
            .put("accessToken", tokens.getString("accessToken"))
            .put("refreshToken", tokens.getString("refreshToken"))
            .put("expiresIn", tokens.optString("expiresIn", "24h"))
            .put("user", user)
            .put("chat", chat)
            .put("data", inner))
    }

    private fun handleGuestUpgrade(account: JSONObject, session: IHTTPSession): Response {
        if (!account.optBoolean("isGuest", false)) {
            return errorResponse(400, "NOT_GUEST", "Аккаунт уже зарегистрирован")
        }
        val b = body(session)
        val email = b.optString("email").trim().lowercase(Locale.US)
        val pwd = b.optString(PW_FIELD).ifEmpty { b.optString("newPassword") }
        if (email.isEmpty() || !email.contains("@") || !email.contains(".")) {
            return errorResponse(400, "VALIDATION_ERROR", "Укажите корректный email")
        }
        if (accounts.values.any { it.optString("email").equals(email, true) && it.getString("id") != account.getString("id") }) {
            return errorResponse(409, "CONFLICT", "Пользователь с таким email уже существует")
        }
        if (pwd.length < 8) {
            return errorResponse(400, "VALIDATION_ERROR", "Пароль должен содержать минимум 8 символов")
        }
        account.put("email", email)
        account.put("isGuest", false)
        account.put("acceptAnyPassword", false)
        setPassword(account, pwd)
        account.put("updatedAt", iso(System.currentTimeMillis()))
        revokeUserSessions(account.getString("id"))
        val tokens = issueTokens(account.getString("id"))
        queueSessionCookie(tokens.getString("accessToken"), tokens.getString("refreshToken"))
        saveState()
        onLog("MOCK guest upgraded user=" + account.getString("id").takeLast(6))
        return authResponse(account, tokens)
    }

    private fun randomCode(): String {
        val alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        val sb = StringBuilder()
        repeat(6) { sb.append(alphabet[rng.nextInt(alphabet.length)]) }
        return sb.toString()
    }

    // ---------------------------------------------------------------- helpers

    private fun publicUser(account: JSONObject): JSONObject {
        val out = JSONObject(account.toString())
        out.remove(PW_FIELD + "Hash")
        out.remove(PW_FIELD + "Salt")
        out.remove("acceptAnyPassword")
        if (out.optString("fullName").isEmpty()) out.put("fullName", fullName(account))
        if (out.optString("status").isEmpty()) out.put("status", "active")
        return out
    }

    private fun fullName(account: JSONObject): String {
        val explicit = account.optString("fullName")
        if (explicit.isNotEmpty()) return explicit
        return listOf(
            account.optString("lastName"),
            account.optString("firstName"),
            account.optString("middleName")
        ).filter { it.isNotBlank() }.joinToString(" ").trim()
    }

    private fun patientName(userId: String): String {
        val acc = accounts[userId]
        if (acc != null) return fullName(acc).ifBlank { "Пациент" }
        return when (userId) {
            DEFAULT_PATIENT_ID -> "Тест Пациент"
            "peer-patient-1" -> "Анна Смирнова"
            "peer-patient-2" -> "Павел Кузнецов"
            else -> "Пациент"
        }
    }

    private fun topLevel(source: JSONObject): JSONObject {
        val out = JSONObject()
        val it = source.keys()
        while (it.hasNext()) {
            val k = it.next()
            out.put(k, source.opt(k))
        }
        return out
    }

    private fun participantUser(id: String): JSONObject {
        val acc = accounts[id]
        if (acc != null) return publicUser(acc)
        return when (id) {
            DEFAULT_DOCTOR_ID -> stubUser(id, "doctor", "Алексей", "Иванов", "Терапевт")
            "doctor-mock-2" -> stubUser(id, "doctor", "Мария", "Петрова", "Кардиолог")
            "peer-patient-1" -> stubUser(id, "patient", "Анна", "Смирнова", "")
            "peer-patient-2" -> stubUser(id, "patient", "Павел", "Кузнецов", "")
            else -> stubUser(id, "patient", "Гость", "", "")
        }
    }

    private fun stubUser(id: String, role: String, firstName: String, lastName: String, specialty: String): JSONObject {
        val full = listOf(lastName, firstName).filter { it.isNotBlank() }.joinToString(" ")
        return JSONObject()
            .put("id", id)
            .put("email", "")
            .put("role", role)
            .put("firstName", firstName)
            .put("lastName", lastName)
            .put("middleName", "")
            .put("fullName", full)
            .put("specialty", specialty)
            .put("clinicName", if (role == "doctor") "Клиника LOOMED" else "")
            .put("status", "active")
            .put("isGuest", false)
    }

    private fun pagination(total: Int, page: Int, limit: Int): JSONObject {
        val pages = if (limit <= 0) 0 else (total + limit - 1) / limit
        return JSONObject()
            .put("total", total)
            .put("page", page)
            .put("limit", limit)
            .put("pages", pages)
    }

    private fun header(session: IHTTPSession, name: String): String? =
        session.headers[name.lowercase(Locale.US)]

    private fun cookies(session: IHTTPSession): Map<String, String> {
        val raw = header(session, "cookie") ?: return emptyMap()
        val out = LinkedHashMap<String, String>()
        raw.split(';').forEach { part ->
            val idx = part.indexOf('=')
            if (idx > 0) {
                val k = part.substring(0, idx).trim()
                val v = part.substring(idx + 1).trim()
                if (k.isNotEmpty()) out[k] = v
            }
        }
        return out
    }

    private fun query(session: IHTTPSession, name: String): String? =
        session.parameters[name]?.firstOrNull()

    private fun body(session: IHTTPSession): JSONObject {
        cachedBody?.let { return it }
        val parsed = JSONObject()
        try {
            val map = HashMap<String, String>()
            session.parseBody(map)
            val raw = map["postData"]
            if (!raw.isNullOrBlank()) {
                val trimmed = raw.trim()
                if (trimmed.startsWith("{")) {
                    val obj = JSONObject(trimmed)
                    val it = obj.keys()
                    while (it.hasNext()) {
                        val k = it.next()
                        parsed.put(k, obj.opt(k))
                    }
                }
            }
        } catch (_: Exception) {
            // Кривое тело — пустой объект, дальше валидация вернёт 400.
        }
        cachedBody = parsed
        return parsed
    }

    private fun bodyOrEmpty(session: IHTTPSession): JSONObject = body(session)

    private fun json(status: Response.IStatus, payload: JSONObject): Response =
        newFixedLengthResponse(status, MIME_JSON, payload.toString())

    private fun json(status: Int, payload: JSONObject): Response = json(statusOf(status), payload)

    private fun jsonOk(data: Any, extras: JSONObject? = null): Response {
        val payload = JSONObject().put("success", true).put("data", data)
        if (extras != null) {
            val it = extras.keys()
            while (it.hasNext()) {
                val k = it.next()
                payload.put(k, extras.opt(k))
            }
        }
        return json(Response.Status.OK, payload)
    }

    private fun errorResponse(code: Int, errorCode: String, message: String): Response {
        return json(statusOf(code), JSONObject()
            .put("success", false)
            .put("code", errorCode)
            .put("message", message))
    }

    private fun notFound(method: Method, uri: String): Response =
        errorResponse(404, "NOT_FOUND", "Endpoint not found: " + method.name + " " + uri)

    private fun statusOf(code: Int): Response.IStatus =
        Response.Status.lookup(code) ?: object : Response.IStatus {
            override fun getDescription(): String = "$code " + reasonPhrase(code)
            override fun getRequestStatus(): Int = code
        }

    private fun reasonPhrase(code: Int): String = when (code) {
        402 -> "Payment Required"
        409 -> "Conflict"
        422 -> "Unprocessable Entity"
        429 -> "Too Many Requests"
        else -> "Status"
    }

    private fun iso(ms: Long): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        fmt.timeZone = java.util.TimeZone.getTimeZone("UTC")
        return fmt.format(Date(ms))
    }

    private fun parseIso(value: String?): Long? {
        if (value.isNullOrBlank()) return null
        val patterns = listOf(
            "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
            "yyyy-MM-dd'T'HH:mm:ss'Z'",
            "yyyy-MM-dd'T'HH:mm:ss.SSSXXX",
            "yyyy-MM-dd'T'HH:mm:ssXXX"
        )
        for (p in patterns) {
            try {
                val fmt = SimpleDateFormat(p, Locale.US)
                fmt.timeZone = java.util.TimeZone.getTimeZone("UTC")
                return fmt.parse(value)?.time
            } catch (_: Exception) {
                // пробуем следующий формат
            }
        }
        return null
    }

    private fun randomToken(bytes: Int): String {
        val buf = ByteArray(bytes)
        rng.nextBytes(buf)
        val hex = "0123456789abcdef"
        val sb = StringBuilder(bytes * 2)
        for (b in buf) {
            val v = b.toInt() and 0xFF
            sb.append(hex[v ushr 4])
            sb.append(hex[v and 0x0F])
        }
        return sb.toString()
    }

    private fun sha256Hex(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        val hex = "0123456789abcdef"
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            val v = b.toInt() and 0xFF
            sb.append(hex[v ushr 4])
            sb.append(hex[v and 0x0F])
        }
        return sb.toString()
    }

    private fun hashPassword(pwd: String, salt: String): String =
        sha256Hex(salt + ":" + pwd)

    private fun shortId(value: String): String = sha256Hex(value).substring(0, 6)

    private fun expiresInLabel(ttlMs: Long): String {
        val hours = ttlMs / HOUR_MS
        if (hours >= 1 && ttlMs % HOUR_MS == 0L) return hours.toString() + "h"
        return (ttlMs / 1000).toString() + "s"
    }

    private fun htmlIndex(): Response {
        synchronized(lock) {
            val html = """
<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><title>Loomed mock server</title></head>
<body>
<h1>Loomed — тестовый сервер (mock API)</h1>
<p>Аккаунтов: ${accounts.size}, чатов: ${chats.size}, сообщений: ${messages.values.sumOf { it.size }}, транзакций: ${transactions.size}, приглашений: ${invites.size}, записей: ${appointments.size}</p>
<ul>
<li>GET /health</li>
<li>POST /api/auth/login · /register · /refresh · /logout · /forgot-${PW_FIELD} · /reset-${PW_FIELD} · /change-${PW_FIELD}</li>
<li>GET /api/auth/me · GET/PUT /api/users/me · POST /api/users/check-email</li>
<li>GET/POST /api/chats · GET /api/chats/{id} · GET/POST /api/chats/{id}/messages · POST /api/chats/{id}/read</li>
<li>GET /api/chats/{id}/keys · /participants · /pricing · /check-free</li>
<li>GET/POST /api/keys · /api/keys/olm</li>
<li>POST /api/chats/invites · GET /api/chats/invites · GET /api/guest/invites/{token} · POST /api/guest/join · POST /api/guest/upgrade</li>
<li>GET /api/payments/methods · /pricing · POST /api/payments/check-free · /process · /test-topup · GET /api/payments/doctor/balance · /transactions · GET /api/transactions/balance</li>
<li>GET/POST /api/appointments · GET /api/appointments/my · POST /api/appointments/{id}/confirm|complete|cancel|reschedule</li>
<li>POST /api/trace/events · POST /__mock/reset</li>
</ul>
<p>Демо-аккаунты: patient@test.local и doctor@test.local — любой непустой пароль. Данные сохраняются в файл и переживают перезапуск.</p>
</body>
</html>
""".trimIndent()
            return newFixedLengthResponse(Response.Status.OK, "text/html; charset=utf-8", html)
        }
    }

    private companion object {
        const val MIME_JSON = "application/json; charset=utf-8"
        const val STATE_VERSION = 2
        const val DEFAULT_PATIENT_ID = "user-mock-patient"
        const val DEFAULT_DOCTOR_ID = "doctor-mock"
        const val TEST_BALANCE_METHOD = "test_balance"
        const val TEST_TOPUP_AMOUNT = 1000
        const val SESSION_COOKIE = "medchat_access"
        const val TOKEN_SEPARATOR = "~"
        const val INVITE_URL_PREFIX = "loomed://invite/"
    }
}
