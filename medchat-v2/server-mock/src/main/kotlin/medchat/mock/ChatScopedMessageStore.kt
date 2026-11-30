package medchat.servermock

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Keeps messages partitioned by chat id in the standalone ServerMock source.
 * Keep behavior in sync with server-mock-android.
 */
internal class ChatScopedMessageStore<T> {
    private val byChat = ConcurrentHashMap<String, CopyOnWriteArrayList<T>>()

    fun replace(chatId: String, items: Collection<T>) {
        byChat[chatId] = CopyOnWriteArrayList(items)
    }

    fun add(chatId: String, item: T) {
        byChat.computeIfAbsent(chatId) { CopyOnWriteArrayList() }.add(item)
    }

    fun get(chatId: String): List<T> = byChat[chatId]?.toList() ?: emptyList()
}
