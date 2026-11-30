package medchat.servermock

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatScopedMessageStoreTest {
    @Test
    fun messagePostedToOneChatNeverAppearsInAnotherChat() {
        val store = ChatScopedMessageStore<String>()
        store.replace("chat-demo-1", listOf("seed-one"))
        store.replace("chat-demo-2", listOf("seed-two"))

        val uniqueMessage = "Изолированное сообщение — test-7f3a 🌍"
        store.add("chat-demo-1", uniqueMessage)

        assertTrue(store.get("chat-demo-1").contains(uniqueMessage))
        assertFalse(store.get("chat-demo-2").contains(uniqueMessage))
        assertEquals(listOf("seed-two"), store.get("chat-demo-2"))
    }

    @Test
    fun replacingOneChatHistoryDoesNotMutateOtherChatHistory() {
        val store = ChatScopedMessageStore<String>()
        store.replace("chat-demo-1", listOf("first"))
        store.replace("chat-demo-2", listOf("second"))

        store.replace("chat-demo-1", listOf("reloaded"))

        assertEquals(listOf("reloaded"), store.get("chat-demo-1"))
        assertEquals(listOf("second"), store.get("chat-demo-2"))
        assertEquals(emptyList<String>(), store.get("unknown-chat"))
    }

    @Test
    fun concurrentWritesRemainScopedToTheirOwnChat() {
        val store = ChatScopedMessageStore<Int>()
        val workers = (0 until 8).map { worker ->
            Thread {
                repeat(100) { index -> store.add("chat-$worker", worker * 100 + index) }
            }
        }

        workers.forEach(Thread::start)
        workers.forEach(Thread::join)

        repeat(8) { worker ->
            val values = store.get("chat-$worker")
            assertEquals(100, values.size)
            assertTrue(values.all { it / 100 == worker })
        }
    }
}
