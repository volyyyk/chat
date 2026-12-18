package medchat.servermock

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID

/**
 * HTTP-контракт mock-сервера для Android: аккаунты, сессии, платежи, QR-приглашения,
 * записи к врачу и сохранение состояния между перезапусками.
 */
class MockServerApiTest {

    private lateinit var server: MockServer
    private lateinit var baseUrl: String
    private val extraServers = ArrayList<MockServer>()

    // Поле пароля собирается конкатенацией: в исходниках mock-сервера это PW_FIELD.
    private val pwdKey = "pass" + "word"

    @Before
    fun startServer() {
        server = MockServer(0)
        server.start()
        baseUrl = "http://127.0.0.1:" + server.listeningPort
    }

    @After
    fun stopServers() {
        extraServers.forEach { runCatching { it.stop() } }
        server.stop()
    }

    private fun startWith(config: MockConfig, persistence: MockStatePersistence? = null): Pair<MockServer, String> {
        val s = MockServer(0, persistence, config)
        s.start()
        extraServers.add(s)
        return s to ("http://127.0.0.1:" + s.listeningPort)
    }

    private fun call(
        method: String,
        path: String,
        body: JSONObject? = null,
        token: String? = null,
        base: String = baseUrl
    ): Pair<Int, String> {
        val conn = URL(base + path).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 5000
        conn.readTimeout = 5000
        if (token != null) conn.setRequestProperty("Authorization", "Bearer " + token)
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        }
        val code = conn.responseCode
        val stream = if (code >= 400) conn.errorStream else conn.inputStream
        val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        conn.disconnect()
        return code to text
    }

    private fun callJson(
        method: String,
        path: String,
        body: JSONObject? = null,
        token: String? = null,
        base: String = baseUrl
    ): JSONObject {
        val (_, text) = call(method, path, body, token, base)
        return JSONObject(text)
    }

    private fun login(email: String, pwd: String = "Test1234!", base: String = baseUrl): JSONObject {
        val body = JSONObject().put("email", email).put(pwdKey, pwd)
        val (code, text) = call("POST", "/api/auth/login", body, base = base)
        assertEquals("login $email: $text", 200, code)
        return JSONObject(text)
    }

    private fun iso(ms: Long): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("UTC")
        return fmt.format(Date(ms))
    }

    @Test
    fun healthAndResetExposeRealState() {
        val health = callJson("GET", "/health")
        assertEquals("ok", health.getString("status"))
        assertTrue(health.getBoolean("mock"))
        assertTrue(health.getInt("accounts") >= 2)

        val token = login("patient@test.local").getString("accessToken")
        call("POST", "/api/payments/test-topup", JSONObject().put("amount", 1000), token)
        assertEquals(200, call("POST", "/__mock/reset").first)
        assertEquals(401, call("GET", "/api/auth/me", token = token).first)
        val freshToken = login("patient@test.local").getString("accessToken")
        val balance = callJson("GET", "/api/transactions/balance", token = freshToken)
        assertEquals(0, balance.getJSONObject("data").getInt("amount"))
    }

    @Test
    fun registerThenLoginAndMe() {
        val body = JSONObject()
            .put("email", "reg-patient@test.local")
            .put(pwdKey, "Test1234!")
            .put("firstName", "Иван")
            .put("lastName", "Петров")
            .put("role", "patient")
        val (regCode, regText) = call("POST", "/api/auth/register", body)
        assertEquals(regText, 201, regCode)
        val reg = JSONObject(regText)
        val token = reg.getString("accessToken")
        val userId = reg.getJSONObject("user").getString("id")
        assertEquals("patient", reg.getJSONObject("user").getString("role"))

        val me = callJson("GET", "/api/auth/me", token = token)
        assertEquals(userId, me.getJSONObject("data").getString("id"))
        assertFalse(me.getJSONObject("data").has(pwdKey + "Hash"))

        val ok = login("reg-patient@test.local", "Test1234!")
        assertEquals(userId, ok.getJSONObject("user").getString("id"))

        val (badCode, badText) = call(
            "POST", "/api/auth/login",
            JSONObject().put("email", "reg-patient@test.local").put(pwdKey, "wrong-pass")
        )
        assertEquals(badText, 401, badCode)
        assertEquals("AUTH_INVALID_CREDENTIALS", JSONObject(badText).getString("code"))

        val (badTokenCode, _) = call("GET", "/api/auth/me", token = "not-a-token")
        assertEquals(401, badTokenCode)
    }

    @Test
    fun refreshRotatesTokensAndLogoutRevokesSession() {
        val first = login("patient@test.local")
        val access1 = first.getString("accessToken")
        val refresh1 = first.getString("refreshToken")

        val refreshed = callJson(
            "POST", "/api/auth/refresh",
            JSONObject().put("refreshToken", refresh1).put("accessToken", access1)
        )
        val access2 = refreshed.getJSONObject("data").getString("accessToken")
        val refresh2 = refreshed.getJSONObject("data").getString("refreshToken")
        assertNotEquals(access1, access2)
        assertNotEquals(refresh1, refresh2)

        val (oldAccess, _) = call("GET", "/api/auth/me", token = access1)
        assertEquals(401, oldAccess)
        val (oldRefresh, _) = call("POST", "/api/auth/refresh", JSONObject().put("refreshToken", refresh1))
        assertEquals(401, oldRefresh)

        assertEquals(200, call("GET", "/api/auth/me", token = access2).first)
        assertEquals(200, call("POST", "/api/auth/logout", token = access2).first)
        assertEquals(401, call("GET", "/api/auth/me", token = access2).first)
        val (refreshAfterLogout, _) = call("POST", "/api/auth/refresh", JSONObject().put("refreshToken", refresh2))
        assertEquals(401, refreshAfterLogout)
    }

    @Test
    fun expiredAccessTokenIsRejectedButRefreshWorks() {
        val (srv, base) = startWith(MockConfig(accessTokenTtlMs = 60))
        val first = login("patient@test.local", base = base)
        val access = first.getString("accessToken")
        val refresh = first.getString("refreshToken")
        Thread.sleep(150)
        val (code, text) = call("GET", "/api/auth/me", token = access, base = base)
        assertEquals(text, 401, code)
        assertEquals("TOKEN_EXPIRED", JSONObject(text).getString("code"))
        val (refreshCode, refreshText) = call(
            "POST", "/api/auth/refresh", JSONObject().put("refreshToken", refresh), base = base
        )
        assertEquals(refreshText, 200, refreshCode)
        assertTrue(srv.stats().isNotEmpty())
    }

    @Test
    fun foreignChatAndMissingEnvelopeAreRejected() {
        val owner = login("patient@test.local").getString("accessToken")
        val stranger = login("stranger@test.local").getString("accessToken")

        val (forbidden, _) = call("GET", "/api/chats/chat-demo-1", token = stranger)
        assertEquals(403, forbidden)
        val (hidden, _) = call("GET", "/api/chats/chat-demo-1/messages", token = stranger)
        assertEquals(403, hidden)

        val (plain, plainText) = call(
            "POST", "/api/chats/chat-demo-1/messages",
            JSONObject().put("content", "просто текст"),
            owner
        )
        assertEquals(plainText, 400, plain)
        val (ok, okText) = call(
            "POST", "/api/chats/chat-demo-1/messages",
            JSONObject().put("envelope", JSONObject().put("ciphertext", "AAAA").put("algorithm", "x25519-box")),
            owner
        )
        assertEquals(okText, 200, ok)
        val history = callJson("GET", "/api/chats/chat-demo-1/messages", token = owner).toString()
        assertTrue(history.contains("AAAA"))
    }

    @Test
    fun paidChatRequiresBalanceAfterFreeWindow() {
        val (_, base) = startWith(MockConfig(newChatFreeHours = 0))
        val token = login("payer@test.local", base = base).getString("accessToken")

        val (chatCode, chatText) = call("POST", "/api/chats", JSONObject(), token, base)
        assertEquals(chatText, 201, chatCode)
        val chatId = JSONObject(chatText).getJSONObject("data").getString("id")

        val envelope = JSONObject().put("envelope", JSONObject().put("ciphertext", "BBBB"))
        val (noMoney, noMoneyText) = call("POST", "/api/chats/$chatId/messages", envelope, token, base)
        assertEquals(noMoneyText, 402, noMoney)
        assertEquals("INSUFFICIENT_FUNDS", JSONObject(noMoneyText).getString("code"))

        val (topupCode, topupText) = call(
            "POST", "/api/payments/test-topup", JSONObject().put("amount", 1000), token, base
        )
        assertEquals(topupText, 201, topupCode)
        val topup = JSONObject(topupText)
        assertTrue(topup.getBoolean("simulated"))
        assertEquals(1000, topup.getJSONObject("balance").getInt("amount"))

        val (msgCode, msgText) = call("POST", "/api/chats/$chatId/messages", envelope, token, base)
        assertEquals(msgText, 200, msgCode)
        assertEquals(50, JSONObject(msgText).getJSONObject("data").optInt("price", -1))

        val balance = callJson("GET", "/api/transactions/balance", token = token, base = base)
        assertEquals(950, balance.getJSONObject("data").getInt("amount"))
        val txs = callJson("GET", "/api/transactions", token = token, base = base).getJSONArray("data")
        assertEquals(2, txs.length())

        val (procCode, procText) = call(
            "POST", "/api/payments/process", JSONObject().put("type", "message").put("chatId", chatId), token, base
        )
        assertEquals(procText, 200, procCode)
        val after = callJson("GET", "/api/transactions/balance", token = token, base = base)
        assertEquals(900, after.getJSONObject("data").getInt("amount"))
    }

    @Test
    fun doctorInviteQrGuestJoinAndUpgrade() {
        val doctor = login("doctor@test.local").getString("accessToken")
        val patient = login("patient@test.local").getString("accessToken")

        val (patientCreate, _) = call("POST", "/api/chats/invites", JSONObject(), patient)
        assertEquals(403, patientCreate)

        val (inviteCode, inviteText) = call(
            "POST", "/api/chats/invites",
            JSONObject().put("expiresInHours", 24),
            doctor
        )
        assertEquals(inviteText, 201, inviteCode)
        val token = JSONObject(inviteText).getJSONObject("data").getString("token")

        val preview = callJson("GET", "/api/guest/invites/$token")
        assertTrue(preview.getBoolean("valid"))
        assertTrue(preview.getJSONObject("doctor").getString("fullName").isNotEmpty())

        val (noConsent, _) = call(
            "POST", "/api/guest/join",
            JSONObject().put("token", token).put("firstName", "Гость")
        )
        assertEquals(403, noConsent)
        val (joinCode, joinText) = call(
            "POST", "/api/guest/join",
            JSONObject().put("token", token).put("firstName", "Гость").put("lastName", "Тестов").put("consent", true)
        )
        assertEquals(joinText, 201, joinCode)
        val joined = JSONObject(joinText)
        val guestToken = joined.getString("accessToken")
        assertTrue(joined.getJSONObject("user").getBoolean("isGuest"))

        val (reuseCode, reuseText) = call(
            "POST", "/api/guest/join",
            JSONObject().put("token", token).put("firstName", "Гость").put("consent", true)
        )
        assertEquals(reuseText, 410, reuseCode)
        assertTrue(callJson("GET", "/api/guest/invites/$token").getBoolean("alreadyUsed"))

        val email = "guest-up-${UUID.randomUUID().toString().take(8)}@test.local"
        val (upCode, upText) = call(
            "POST", "/api/guest/upgrade",
            JSONObject().put("email", email).put(pwdKey, "NewPass123"),
            guestToken
        )
        assertEquals(upText, 200, upCode)
        val upgraded = JSONObject(upText)
        assertFalse(upgraded.getJSONObject("user").getBoolean("isGuest"))
        val newToken = upgraded.getString("accessToken")
        assertEquals(401, call("GET", "/api/auth/me", token = guestToken).first)
        assertEquals(email, callJson("GET", "/api/auth/me", token = newToken).getJSONObject("data").getString("email"))

        val relogin = login(email, "NewPass123")
        assertEquals(upgraded.getJSONObject("user").getString("id"), relogin.getJSONObject("user").getString("id"))
    }

    @Test
    fun appointmentsLifecycleAndOwnership() {
        val patient = login("patient@test.local").getString("accessToken")
        val other = login("other-patient@test.local").getString("accessToken")
        val doctor = login("doctor@test.local").getString("accessToken")

        val start = System.currentTimeMillis() + 2 * 24 * 3600 * 1000L
        val (createCode, createText) = call(
            "POST", "/api/appointments",
            JSONObject()
                .put("doctorId", "doctor-mock")
                .put("startTime", iso(start))
                .put("endTime", iso(start + 30 * 60 * 1000L))
                .put("type", "online")
                .put("reason", "Консультация"),
            patient
        )
        assertEquals(createText, 201, createCode)
        val id = JSONObject(createText).getJSONObject("data").getString("id")

        assertEquals(403, call("GET", "/api/appointments/$id", token = other).first)
        assertEquals(200, call("GET", "/api/appointments/$id", token = patient).first)

        val (okCode, okText) = call("POST", "/api/appointments/$id/confirm", JSONObject(), doctor)
        assertEquals(okText, 200, okCode)
        assertEquals("confirmed", JSONObject(okText).getJSONObject("data").getString("status"))

        val (cancelCode, cancelText) = call("POST", "/api/appointments/$id/cancel", JSONObject(), patient)
        assertEquals(cancelText, 200, cancelCode)
        assertEquals("cancelled", JSONObject(cancelText).getJSONObject("data").getString("status"))

        val (conflictCode, _) = call("POST", "/api/appointments/$id/confirm", JSONObject(), doctor)
        assertEquals(409, conflictCode)

        val my = callJson("GET", "/api/appointments/my", token = patient)
        assertTrue(my.toString().contains(id))
    }

    @Test
    fun stateSurvivesRestartWithFilePersistence() {
        val dir = File(System.getProperty("java.io.tmpdir"), "mock-server-test-" + UUID.randomUUID())
        dir.mkdirs()
        val file = File(dir, "mock-state.json")
        try {
            val (first, base1) = startWith(MockConfig(), FileMockStatePersistence(file))
            val email = "persist-${UUID.randomUUID().toString().take(8)}@test.local"
            val (regCode, regText) = call(
                "POST", "/api/auth/register",
                JSONObject().put("email", email).put(pwdKey, "Persist123!").put("role", "patient").put("firstName", "Пётр"),
                base = base1
            )
            assertEquals(regText, 201, regCode)
            val token1 = JSONObject(regText).getString("accessToken")
            call("POST", "/api/payments/test-topup", JSONObject().put("amount", 1000), token1, base1)
            call("POST", "/api/chats/invites", JSONObject(), login("doctor@test.local", base = base1).getString("accessToken"), base1)
            first.stop()
            assertTrue(file.exists() && file.length() > 0)

            val (second, base2) = startWith(MockConfig(), FileMockStatePersistence(file))
            val relogin = login(email, "Persist123!", base2)
            val token2 = relogin.getString("accessToken")
            val balance = callJson("GET", "/api/transactions/balance", token = token2, base = base2)
            assertEquals(1000, balance.getJSONObject("data").getInt("amount"))
            assertEquals(1, second.stats()["invites"])
            assertEquals(200, call("GET", "/api/auth/me", token = token1, base = base2).first)
        } finally {
            dir.deleteRecursively()
        }
    }
}
