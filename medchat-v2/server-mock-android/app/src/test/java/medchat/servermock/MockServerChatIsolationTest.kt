package medchat.servermock

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.HttpURLConnection
import java.net.URL
import java.util.Collections

/**
 * HTTP-регрессия бага «сообщение появилось в двух демо-чатах».
 *
 * Store-level тесты проверяют только хранилище. Здесь проверяется весь путь
 * запроса через MockServer: POST уходит в один chatId, соседняя история
 * не меняется побайтно, а лог сервера содержит ровно один POST к ожидаемому чату.
 */
class MockServerChatIsolationTest {

    private val logLines: MutableList<String> = Collections.synchronizedList(mutableListOf())
    private lateinit var server: MockServer
    private lateinit var baseUrl: String

    @Before
    fun startServer() {
        // Порт 0 — свободный порт выдаёт ОС, тест не зависит от занятых 8080/3000.
        server = MockServer(0) { line -> logLines.add(line) }
        server.start()
        baseUrl = "http://127.0.0.1:" + server.listeningPort
    }

    @After
    fun stopServer() {
        server.stop()
    }

    @Test
    fun encryptedMessageSentToFirstChatNeverAppearsInSecondChat() {
        val marker = "регресс-изоляция-чатов-" + System.nanoTime()
        val secondChatBefore = get("/api/chats/chat-demo-2/messages")

        assertEquals(200, postEnvelope("chat-demo-1", marker))

        val firstChatAfter = get("/api/chats/chat-demo-1/messages")
        val secondChatAfter = get("/api/chats/chat-demo-2/messages")

        assertEquals("история chat-demo-2 не должна измениться", secondChatBefore, secondChatAfter)
        assertTrue(
            "отправленный конверт должен быть в chat-demo-1",
            firstChatAfter.contains(marker)
        )
        assertEquals(
            "конверт должен встречаться в истории ровно один раз",
            1,
            countOccurrences(firstChatAfter, marker)
        )

        val postsToFirst = logLines.count { it.startsWith("POST /api/chats/chat-demo-1/messages") }
        val postsToSecond = logLines.count { it.startsWith("POST /api/chats/chat-demo-2/messages") }
        assertEquals("ровно один POST к ожидаемому чату", 1, postsToFirst)
        assertEquals("ни одного POST к соседнему чату", 0, postsToSecond)
    }

    @Test
    fun plaintextMessageIsRejectedAndKeepsBothHistoriesIntact() {
        val firstBefore = get("/api/chats/chat-demo-1/messages")
        val secondBefore = get("/api/chats/chat-demo-2/messages")

        assertEquals(400, post("/api/chats/chat-demo-1/messages", "{\"content\":\"plaintext\"}"))

        assertEquals(firstBefore, get("/api/chats/chat-demo-1/messages"))
        assertEquals(secondBefore, get("/api/chats/chat-demo-2/messages"))
    }

    private fun postEnvelope(chatId: String, marker: String): Int {
        val payload = "{\"envelope\":{\"type\":\"x25519-box\",\"algorithm\":\"x25519-box\"," +
            "\"ciphertext\":\"" + marker + "\"}}"
        return post("/api/chats/$chatId/messages", payload)
    }

    private fun post(path: String, payload: String): Int = request("POST", path, payload).first

    private fun get(path: String): String = request("GET", path, null).second

    private fun request(method: String, path: String, payload: String?): Pair<Int, String> {
        val connection = (URL(baseUrl + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 5_000
            readTimeout = 5_000
            if (payload != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        return try {
            if (payload != null) {
                connection.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            code to text
        } finally {
            connection.disconnect()
        }
    }

    private fun countOccurrences(haystack: String, needle: String): Int {
        var count = 0
        var index = haystack.indexOf(needle)
        while (index >= 0) {
            count++
            index = haystack.indexOf(needle, index + needle.length)
        }
        return count
    }
}
