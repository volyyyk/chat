package medchat.servermock

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Keeps mock messages partitioned by chat id.
 *
 * The mock server intentionally has no database, but it must preserve the same
 * chat-isolation invariant as the real backend: writes for one chat can never
 * appear in another chat's history.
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
