package medchat.android

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.wifi.WifiManager
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.TextButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject

// Compose UI Android-клиента (этап 4 ч.3; ratchet-склейка — этап 7) —
// зеркало desktop-клиента (desktop/ui/index.html) и iOS (ChatView):
//   connect → login → chats → chat.
// Сеть — в фоновом потоке (Thread), состояние — Compose snapshot
// (запись из фонового потока допустима). Access/refresh tokens хранятся
// в SecureStore и ротируются автоматически при 401. Адрес сервера, email
// и userId — SecureStore (medchat.app, шифротекст
// под мастер-ключом Android Keystore; в отличие от desktop-localStorage
// — секрет не лежит в plaintext).
// E2E: конверт x25519-box при полном покрытии ключами участников
// (content пуст, по боксу на участника — последний активный ключ, бокс
// отправителя обязателен); fail-closed: без ключа у участника ничего не
// отправляется (plaintext запрещён), показывается ошибка; входящие
// расшифровываются лениво, при неудаче — честная плашка.
// Double Ratchet (этап 7, зеркало desktop/iOS): при включённом тумблере
// plaintext конверта — payload {"t":"r1","k":keyId,"w":wire}; сессии
// per-remote через RatchetService (аккаунт ratchet.<chatId>.<remoteKeyId>,
// ss = x25519Dh identity-ключей, роль по keyId); тумблер per-chat —
// флаг «1»/«0» в SecureStore (не секрет). Любая ошибка ratchet —
// honest-fallback на обычный E2E-конверт; входящие ratchet-payload
// расшифровываются лениво, при неудаче — честная плашка: чат никогда
// не ломается.

private const val KEY_SERVER = "server"
private const val KEY_TOKEN = "token"
private const val KEY_REFRESH_TOKEN = "refreshToken"
private const val KEY_EMAIL = "email"
private const val KEY_USER_ID = "userId"

private fun ratchetFlagKey(chatId: String): String = "ratchet.on." + chatId

// Входящий plaintext конверта: обычный текст (null — показать как есть)
// или ratchet-payload {"t":"r1","k":keyId,"w":wire}. Расшифровка ленивая,
// сессией с отправителем (его ключ — по keyId из реестра чата); не
// расшифровалось — честная плашка, чат не ломается (зеркало ChatView).
private fun ratchetUnwrap(
    chatId: String,
    uid: String,
    senderUserId: String,
    keys: List<ChatKey>,
    plaintext: String): Pair<String, Boolean>? {
    if (!plaintext.startsWith("{")) return null
    val row = try {
        JSONObject(plaintext)
    } catch (e: Exception) {
        return if (Regex("\\\"t\\\"\\s*:\\s*\\\"r1\\\"").containsMatchIn(plaintext)) {
            Pair("🔒 Ratchet-сообщение повреждено", true)
        } else {
            null
        }
    }
    if (row.optString("t") != "r1") return null
    val senderKeyId = row.optString("k")
    val wireB64 = row.optString("w")
    if (senderKeyId.isBlank() || wireB64.isBlank()) {
        return Pair("🔒 Ratchet-сообщение повреждено", true)
    }
    val wire = try {
        Base64.decode(wireB64, Base64.NO_WRAP)
    } catch (e: IllegalArgumentException) {
        return Pair("🔒 Ratchet-сообщение повреждено", true)
    }
    val pair = CryptoService(uid).getOrCreateKeyPair()
        ?: return Pair("🔒 Ratchet-сообщение: нет ключа этого устройства", true)
    val remoteKey = keys.firstOrNull {
        it.userId == senderUserId && it.keyId == senderKeyId
    } ?: return Pair("🔒 Ratchet-сообщение: нет ключа отправителя в реестре чата", true)
    return try {
        val ratchet = RatchetService()
        val state = ratchet.ensureSession(chatId, pair, remoteKey)
        Pair(String(ratchet.decrypt(chatId, senderUserId, senderKeyId, wire, state), Charsets.UTF_8), true)
    } catch (e: Exception) {
        Pair("🔒 Ratchet-сообщение не расшифровано (сессия не совпала)", true)
    }
}

private data class UiMessage(
    val mine: Boolean,
    val text: String,
    val time: String,
    val isRatchet: Boolean)

// Время сообщения из API приходит в ISO-8601 (UTC), а на экране нужен
// компактный локальный формат: "dd.MM HH:mm". minSdk 23 — без java.time.
private fun formatChatTime(iso: String): String = try {
    val parser = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US)
    parser.timeZone = java.util.TimeZone.getTimeZone("UTC")
    val local = java.text.SimpleDateFormat("dd.MM HH:mm", java.util.Locale.getDefault())
    parser.parse(iso)?.let { local.format(it) } ?: iso
} catch (e: Exception) {
    iso
}

@Composable
fun MedchatApp() {
    val themeContext = LocalContext.current
    var themeMode by remember { mutableStateOf(ThemePreference.read(themeContext)) }
    val systemDark = androidx.compose.foundation.isSystemInDarkTheme()
    val darkTheme = when (themeMode) {
        ThemePreference.DARK -> true
        ThemePreference.LIGHT -> false
        else -> systemDark
    }
    val colorScheme = if (darkTheme) androidx.compose.material3.darkColorScheme(
        primary = Color(0xFF4C9BFF),
        onPrimary = Color(0xFF06121F),
        primaryContainer = Color(0xFF152A44),
        onPrimaryContainer = Color(0xFFBFD9FF),
        secondary = Color(0xFF9A9AA4),
        background = Color(0xFF0B0B0F),
        onBackground = Color(0xFFF5F5F7),
        surface = Color(0xFF15151B),
        onSurface = Color(0xFFF5F5F7),
        surfaceVariant = Color(0xFF2E2E38),
        onSurfaceVariant = Color(0xFFC3C3CC),
        outline = Color(0xFF3A3A46),
        error = Color(0xFFFF7666)
    ) else lightColorScheme(
        // Quiet iOS-inspired palette: neutral canvas, system blue, soft separators.
        primary = Color(0xFF007AFF),
        onPrimary = Color.White,
        primaryContainer = Color(0xFFE5F0FF),
        onPrimaryContainer = Color(0xFF0051D5),
        secondary = Color(0xFF8E8E93),
        background = Color(0xFFF2F2F7),
        onBackground = Color(0xFF1C1C1E),
        surface = Color.White,
        onSurface = Color(0xFF1C1C1E),
        surfaceVariant = Color(0xFFE5E5EA),
        onSurfaceVariant = Color(0xFF636366),
        outline = Color(0xFFD1D1D6),
        error = Color(0xFFFF3B30))
    MaterialTheme(colorScheme = colorScheme,
        shapes = androidx.compose.material3.Shapes(
            small = RoundedCornerShape(10.dp),
            medium = RoundedCornerShape(16.dp),
            large = RoundedCornerShape(22.dp))) {
        val appContext = LocalContext.current
        var screen by remember { mutableStateOf("connect") }
        var selectedRole by remember { mutableStateOf("doctor") }
        var api by remember { mutableStateOf<ApiService?>(null) }
        var busy by remember { mutableStateOf(false) }
        var status by remember { mutableStateOf<String?>(null) }
        var guestInviteToken by remember { mutableStateOf<String?>(null) }
        val scanInviteLauncher = rememberLauncherForActivityResult(ScanContract()) { result ->
            val scanned = result.contents
            if (!scanned.isNullOrBlank()) {
                val uri = runCatching { Uri.parse(scanned.trim()) }.getOrNull()
                val token = uri?.getQueryParameter("token").orEmpty()
                val valid = uri != null &&
                    uri.scheme in listOf("http", "https") &&
                    !uri.host.isNullOrBlank() &&
                    uri.path?.trimEnd('/')?.endsWith("/connect") == true &&
                    token.matches(Regex("^[0-9a-fA-F]{64}$"))
                if (valid) {
                    guestInviteToken = token
                    screen = "guest-join"
                    status = null
                } else {
                    status = "QR-код не содержит корректную ссылку Loomed. Используйте приглашение /connect?token=…"
                }
            }
        }
        var userId by remember { mutableStateOf<String?>(null) }
        // QR из фотографии: пациент без камеры выбирает скачанный файл приглашения.
        val pickQrPhotoLauncher = rememberLauncherForActivityResult(
            ActivityResultContracts.GetContent()) { picked ->
            if (picked != null) {
                busy = true
                status = null
                val ctx = appContext
                Thread {
                    val raw = runCatching { QrPhotoDecode.decode(ctx, picked) }.getOrNull()
                    val token = raw?.let(::parseGuestInviteToken)
                    busy = false
                    if (token != null) {
                        guestInviteToken = token
                        screen = "guest-join"
                        status = null
                    } else {
                        status = if (raw.isNullOrBlank())
                            "На фото не найден QR-код приглашения. Выберите исходное фото."
                        else
                            "QR-код не содержит корректную ссылку Loomed. Используйте приглашение /connect?token=…"
                    }
                }.start()
            }
        }
        var chats by remember { mutableStateOf(listOf<ChatSummary>()) }
        var invite by remember { mutableStateOf<ChatInvite?>(null) }
        var openChat by remember { mutableStateOf<ChatSummary?>(null) }
        var selectedChatId by remember { mutableStateOf<String?>(null) }
        // Ignore responses from an earlier visit to the same chat after A -> B -> A.
        var chatSelectionEpoch by remember { mutableStateOf(0) }
        var ratchetOn by remember { mutableStateOf(false) }
        var ratchetNote by remember { mutableStateOf<String?>(null) }
        var olderRemaining by remember { mutableStateOf(0) }
        var loadingOlder by remember { mutableStateOf(false) }
        var loaderRun by remember { mutableStateOf(0) }
        var loaderActive by remember { mutableStateOf(false) }
        var loaderComplete by remember { mutableStateOf(false) }
        var loaderFailed by remember { mutableStateOf(false) }
        var loaderNext by remember { mutableStateOf<(() -> Unit)?>(null) }
        val messages = remember { mutableStateListOf<UiMessage>() }
        val ratchet = remember { RatchetService() }

        fun resetToLogin() {
            api?.clearSession()
            val credentialsCleared = SecureStore.deleteAll(setOf(
                KEY_TOKEN, KEY_REFRESH_TOKEN, KEY_USER_ID))
            // Сохраняем подключение к серверу, чтобы после 401 можно было
            // сразу выбрать роль и войти повторно без переподключения.
            userId = null
            chats = emptyList()
            invite = null
            openChat = null
            chatSelectionEpoch++
            selectedChatId = null
            messages.clear()
            ratchetOn = false
            ratchetNote = null
            olderRemaining = 0
            loadingOlder = false
            busy = false
            screen = "mode"
            status = if (credentialsCleared) {
                "Сессия завершена. Выберите тип входа."
            } else {
                "Не удалось полностью удалить сохранённые данные входа. Повторите выход после проверки secure storage."
            }
        }

        fun loadChats() {
            val service = api ?: return
            busy = true
            status = null
            Thread {
                try {
                    chats = service.chats()
                } catch (e: Exception) {
                    status = e.message ?: "ошибка сети"
                }
                busy = false
            }.start()
        }

        fun createInvite() {
            val service = api ?: return
            invite = null
            busy = true
            status = null
            Thread {
                try {
                    invite = service.createInvite()
                    screen = "invite"
                    ApiLog.record("UI: opened server-issued patient invitation")
                } catch (e: Exception) {
                    status = e.message ?: "Не удалось создать приглашение"
                    ApiLog.record("POST /api/chats/invites FAILED")
                }
                busy = false
            }.start()
        }

        fun loadMessages(chat: ChatSummary, before: String? = null) {
            if (selectedChatId != chat.id) return
            val requestEpoch = chatSelectionEpoch
            val service = api ?: return
            val uid = userId ?: return
            busy = true
            if (before == null) status = null
            if (before != null) loadingOlder = true
            Thread {
                try {
                    val page = service.messagesPage(chat.id, before = before)
                    val keys = try {
                        service.chatKeys(chat.id)
                    } catch (e: Exception) {
                        emptyList<ChatKey>()
                    }
                    val crypto = CryptoService(uid)
                    val olmKeys = try {
                        service.olmChatKeys(chat.id)
                    } catch (e: Exception) {
                        emptyList<OlmKey>()
                    }
                    val parsed = ArrayList<UiMessage>()
                    for (row in page.rows) {
                        val envelope = CryptoService.envelopeFrom(row.e2eEnvelope)
                        var text = row.content
                        var isRatchet = false
                        if (OlmChat.isOlmEnvelope(row.e2eEnvelope)) {
                            text = OlmChat.decryptEnvelope(row.id, uid, row.senderId, row.e2eEnvelope!!, olmKeys)
                                ?: "🔒 Не удалось расшифровать (нет ключа этого устройства)"
                        }
                        if (!OlmChat.isOlmEnvelope(row.e2eEnvelope) && envelope != null) {
                            val opened = crypto.openEnvelope(envelope)
                            if (opened != null) {
                                val unwrapped = ratchetUnwrap(chat.id, uid, row.senderId, keys, opened)
                                if (unwrapped != null) {
                                    text = unwrapped.first
                                    isRatchet = unwrapped.second
                                } else {
                                    text = opened
                                }
                            } else {
                                text = "🔒 Не удалось расшифровать (нет ключа этого устройства)"
                            }
                        }
                        parsed.add(UiMessage(row.senderId == uid, text, row.createdAt, isRatchet))
                    }
                    if (selectedChatId == chat.id && chatSelectionEpoch == requestEpoch) {
                        olderRemaining = Math.max(0, page.total - page.rows.size)
                        if (before == null) {
                            messages.clear()
                            messages.addAll(parsed)
                        } else if (parsed.isNotEmpty()) {
                            messages.addAll(0, parsed)
                        } else {
                            olderRemaining = 0
                        }
                    }
                } catch (e: Exception) {
                    if (selectedChatId == chat.id && chatSelectionEpoch == requestEpoch) status = e.message ?: "ошибка сети"
                }
                if (selectedChatId == chat.id && chatSelectionEpoch == requestEpoch) {
                    busy = false
                    loadingOlder = false
                }
            }.start()
        }

        // Исходящий ratchet-payload: wire шифруется сессией с собеседником
        // и заворачивается в JSON {"t":"r1","k":keyId,"w":wire} — тот же
        // формат, что в desktop и iOS. Ошибка (нет ключа собеседника,
        // отвечающая сторона пишет первой — NotInitialized) — null + честная
        // плашка: уйдёт обычный E2E-конверт, чат не ломается.
        fun ratchetPayload(
            chatId: String,
            uid: String,
            byUser: Map<String, ChatKey>,
            text: String,
            expectedEpoch: Int): String? {
            fun updateRatchetNote(message: String) {
                if (selectedChatId == chatId && chatSelectionEpoch == expectedEpoch) {
                    ratchetNote = message
                }
            }
            val pair = CryptoService(uid).getOrCreateKeyPair()
            if (pair == null) {
                updateRatchetNote("Ratchet: нет ключа устройства — отправлено обычным E2E-конвертом")
                return null
            }
            val peers = byUser.values.filter { it.userId != uid }
            if (peers.isEmpty()) {
                ratchetNote = "Ratchet: нет ключа собеседника — отправлено обычным E2E-конвертом"
                return null
            }
            if (peers.size != 1) {
                ratchetNote = "Ratchet доступен только в чатах один-на-один — отправлено стандартное E2E-сообщение"
                return null
            }
            val peer = peers.single()
            return try {
                val state = ratchet.ensureSession(chatId, pair, peer)
                val wire = ratchet.encrypt(chatId, peer.userId, peer.keyId, text.toByteArray(Charsets.UTF_8), state)
                JSONObject()
                    .put("t", "r1")
                    .put("k", pair.keyId)
                    .put("w", Base64.encodeToString(wire, Base64.NO_WRAP))
                    .toString()
            } catch (e: Exception) {
                updateRatchetNote("Ratchet не удалось использовать — отправлено стандартное E2E-сообщение")
                null
            }
        }

        fun sendText(chat: ChatSummary, text: String) {
            val service = api ?: return
            val uid = userId ?: return
            val requestEpoch = chatSelectionEpoch
            val useRatchet = ratchetOn
            fun isCurrentSend() = selectedChatId == chat.id && chatSelectionEpoch == requestEpoch
            fun finishSendWithError(message: String) {
                if (isCurrentSend()) {
                    busy = false
                    status = message
                }
            }
            if (text.isEmpty()) {
                return
            }
            busy = true
            status = null
            ratchetNote = null
            Thread {
                try {
                    val keys = service.chatKeys(chat.id)
                    val allKeys = try {
                        service.allChatKeys(chat.id)
                    } catch (e: Exception) {
                        keys
                    }
                    val byUser = LinkedHashMap<String, ChatKey>()
                    for (key in keys) {
                        byUser[key.userId] = key
                    }
                    // Не полагаемся на неполные doctor/patient поля из списка чатов:
                    // сервер возвращает полный состав, включая владельцев профилей
                    // в старых демо-чатах без строк ChatParticipant.
                    val ids = service.chatParticipants(chat.id).distinct()
                    if (ids.size < 2) {
                        ApiLog.record("E2E invalid participants chat=" + chat.id.takeLast(6) +
                            " count=" + ids.size + "; currentUser=" + maskDiagnosticId(uid))
                        finishSendWithError("Сервер вернул неполный состав участников чата. Обновите чат или проверьте его данные.")
                        return@Thread
                    }
                    if (!ids.contains(uid)) {
                        ApiLog.record("E2E current user is not a participant chat=" + chat.id.takeLast(6))
                        finishSendWithError("Ваш аккаунт не найден среди участников этого чата.")
                        return@Thread
                    }
                    val missingIds = ids.filter { byUser[it] == null }
                    ApiLog.record(
                        "E2E send check chat=" + chat.id.takeLast(6) +
                            " participants=" + ids.size +
                            " keyOwners=" + byUser.keys.size +
                            " missing=" + missingIds.size +
                            " participantIds=" + ids.joinToString(",") { maskDiagnosticId(it) } +
                            " keyUserIds=" + byUser.keys.joinToString(",") { maskDiagnosticId(it) })
                    val chatE2E = ids.isNotEmpty() && missingIds.isEmpty()
                    if (!chatE2E) {
                        ApiLog.record("E2E send BLOCKED chat=" + chat.id.takeLast(6) +
                            " missingUserIds=" + missingIds.joinToString(",") { maskDiagnosticId(it) })
                        finishSendWithError("Сообщение не отправлено: нет ключа у " + missingIds.size +
                            " участника(ов). Откройте этот чат под аккаунтом второй стороны на другом устройстве.")
                        return@Thread
                    }
                    var outgoing = text
                    if (useRatchet) {
                        val payload = ratchetPayload(chat.id, uid, byUser, text, requestEpoch)
                        if (payload != null) {
                            outgoing = payload
                        }
                    }
                    // Все активные ключи каждого участника, не только последний.
                    val recipients = ids.flatMap { id ->
                        keys.filter { it.userId == id && it.publicKey.isNotEmpty() }
                            .map { E2ERecipient(id, it.keyId, it.publicKey) }
                    }
                    val olmEnvelope = if (chatE2E && !useRatchet) {
                        OlmChat.tryBuildEnvelope(service, chat.id, uid, ids, allKeys, text)
                    } else {
                        null
                    }
                    if (olmEnvelope != null) {
                        ApiLog.record("E2E envelope ready chat=" + chat.id.takeLast(6) +
                            " recipients=" + ids.size + " alg=olm-v1; sending ciphertext")
                        service.sendEnvelope(chat.id, olmEnvelope)
                        ApiLog.record("E2E send SUCCESS chat=" + chat.id.takeLast(6))
                        if (isCurrentSend()) loadMessages(chat)
                        return@Thread
                    }
                    val envelope = if (chatE2E && recipients.isNotEmpty()) {
                        CryptoService(uid).buildEnvelope(outgoing, recipients)
                    } else {
                        null
                    }
                    if (envelope == null) {
                        ApiLog.record("E2E envelope BUILD FAILED chat=" + chat.id.takeLast(6) +
                            " recipients=" + recipients.size + " participants=" + ids.size)
                        finishSendWithError("Не удалось сформировать зашифрованное сообщение. Подробности — в логах.")
                        return@Thread
                    }
                    ApiLog.record("E2E envelope ready chat=" + chat.id.takeLast(6) +
                        " recipients=" + recipients.size + "; sending ciphertext")
                    service.send(chat.id, "", envelope)
                    ApiLog.record("E2E send SUCCESS chat=" + chat.id.takeLast(6))
                    if (isCurrentSend()) loadMessages(chat)
                } catch (e: ApiError) {
                    // Server error text may echo patient/clinical input; log status only.
                    ApiLog.record("chat send API FAILED chat=" + chat.id.takeLast(6) +
                        " HTTP " + e.status)
                    finishSendWithError(if (e.status == 402) {
                        "Лимит бесплатных сообщений исчерпан — тариф подключает оператор"
                    } else {
                        e.message ?: "ошибка отправки"
                    })
                } catch (e: Exception) {
                    // Exception messages are untrusted and may contain user data.
                    ApiLog.record("chat send FAILED chat=" + chat.id.takeLast(6) +
                        " exception=" + e.javaClass.simpleName)
                    finishSendWithError(e.message ?: "ошибка отправки")
                }
            }.start()
        }

        fun openChatById(c: ChatSummary) {
            chatSelectionEpoch++
            selectedChatId = c.id
            messages.clear()
            olderRemaining = 0
            openChat = c
            ratchetOn = (SecureStore.get(ratchetFlagKey(c.id)) ?: "0") == "1"
            ratchetNote = null
            screen = "chat"
            loadMessages(c)
        }

        LaunchedEffect(Unit) {
            val server = SecureStore.get(KEY_SERVER)
            val token = SecureStore.get(KEY_TOKEN)
            val savedRefreshToken = SecureStore.get(KEY_REFRESH_TOKEN)
            val savedUserId = SecureStore.get(KEY_USER_ID)
            val corruptedEntries = listOf(
                KEY_SERVER to server,
                KEY_TOKEN to token,
                KEY_REFRESH_TOKEN to savedRefreshToken,
                KEY_USER_ID to savedUserId
            ).filter { (key, value) ->
                value == null && SecureStore.hasEntry(key)
            }.map { it.first }
            if (corruptedEntries.isNotEmpty()) {
                status = "Не удалось прочитать защищённые данные приложения (" +
                    corruptedEntries.joinToString(", ") +
                    "). Сессия не восстановлена, чтобы не создавать новую identity поверх повреждённых данных."
                screen = "connect"
                return@LaunchedEffect
            }
            if (server != null && token != null && savedUserId != null) {
                val service = try {
                    ApiService.connect(server)
                } catch (e: IllegalArgumentException) {
                    status = e.message ?: "Сохранённый адрес сервера некорректен. Подключитесь заново."
                    screen = "connect"
                    return@LaunchedEffect
                }
                service.setSession(token, savedRefreshToken?.takeIf { it.isNotBlank() })
                service.onUnauthorized = { resetToLogin() }
                api = service
                // A restored login is not ready for chat until this device's
                // existing E2E identity is present on the server again.
                busy = true
                status = "Проверяем защищённый ключ устройства…"
                Thread {
                    try {
                        val pair = CryptoService(savedUserId).getOrCreateKeyPair()
                            ?: throw IllegalStateException("Не удалось безопасно восстановить ключ устройства.")
                        service.registerKey(pair.keyId, pair.publicKeyB64)
                        userId = savedUserId
                        status = null
                        screen = "chats"
                    } catch (e: Exception) {
                        api = null
                        service.clearSession()
                        status = "Не удалось восстановить защищённый доступ к чатам: " +
                            (e.message ?: "ошибка регистрации ключа")
                        screen = "connect"
                    } finally {
                        busy = false
                    }
                }.start()
            }
        }

        // Live updates without a socket: while a chat is open, silently poll
        // the first page and swap the list when new messages arrived.
        fun pollMessages(chat: ChatSummary) {
            if (selectedChatId != chat.id || busy) return
            val requestEpoch = chatSelectionEpoch
            val service = api ?: return
            val uid = userId ?: return
            Thread {
                try {
                    val page = service.messagesPage(chat.id, before = null)
                    if (selectedChatId != chat.id || chatSelectionEpoch != requestEpoch) return@Thread
                    if (busy || page.rows.size <= messages.size) return@Thread
                    val keys = try {
                        service.chatKeys(chat.id)
                    } catch (e: Exception) {
                        emptyList<ChatKey>()
                    }
                    val crypto = CryptoService(uid)
                    val olmKeys = try {
                        service.olmChatKeys(chat.id)
                    } catch (e: Exception) {
                        emptyList<OlmKey>()
                    }
                    val parsed = ArrayList<UiMessage>()
                    for (row in page.rows) {
                        val envelope = CryptoService.envelopeFrom(row.e2eEnvelope)
                        var text = row.content
                        var isRatchet = false
                        if (OlmChat.isOlmEnvelope(row.e2eEnvelope)) {
                            text = OlmChat.decryptEnvelope(row.id, uid, row.senderId, row.e2eEnvelope!!, olmKeys)
                                ?: "🔒 Не удалось расшифровать (нет ключа этого устройства)"
                        }
                        if (!OlmChat.isOlmEnvelope(row.e2eEnvelope) && envelope != null) {
                            val opened = crypto.openEnvelope(envelope)
                            if (opened != null) {
                                val unwrapped = ratchetUnwrap(chat.id, uid, row.senderId, keys, opened)
                                if (unwrapped != null) {
                                    text = unwrapped.first
                                    isRatchet = unwrapped.second
                                } else {
                                    text = opened
                                }
                            } else {
                                text = "🔒 Не удалось расшифровать (нет ключа этого устройства)"
                            }
                        }
                        parsed.add(UiMessage(row.senderId == uid, text, row.createdAt, isRatchet))
                    }
                    if (selectedChatId == chat.id && chatSelectionEpoch == requestEpoch && !busy) {
                        olderRemaining = Math.max(0, page.total - page.rows.size)
                        messages.clear()
                        messages.addAll(parsed)
                    }
                } catch (e: Exception) {
                    // silent poll: the next tick retries
                }
            }.start()
        }

        LaunchedEffect(screen, selectedChatId) {
            if (screen != "chat" || selectedChatId == null) return@LaunchedEffect
            val chat = openChat ?: return@LaunchedEffect
            while (selectedChatId == chat.id && screen == "chat") {
                kotlinx.coroutines.delay(4000)
                pollMessages(chat)
            }
        }

        LaunchedEffect(screen) {
            if (screen == "chats" && api != null) {
                loadChats()
            }
        }

        Box(modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).safeDrawingPadding()) {
        when (screen) {
            "connect" -> ConnectScreen(busy, status) { url ->
                val normalized = try {
                    ApiService.normalize(url)
                } catch (e: IllegalArgumentException) {
                    status = e.message ?: "Некорректный адрес сервера."
                    return@ConnectScreen
                }
                loaderRun++
                loaderComplete = false
                loaderFailed = false
                loaderActive = true
                loaderNext = {
                    loaderActive = false
                    screen = "mode"
                }
                busy = true
                status = null
                Thread {
                    val service = ApiService.connect(normalized)
                    try {
                        service.health()
                        SecureStore.set(normalized, KEY_SERVER)
                        api = service
                        loaderComplete = true
                    } catch (e: Exception) {
                        ApiLog.record("connect failed; see on-screen error")
                        loaderFailed = true
                        status = "Сервер недоступен: " + (e.message ?: "ошибка сети") +
                            ". Сервер на этом же телефоне? Введите http://127.0.0.1:8080. " +
                            "На другом? Подключитесь к его Wi-Fi точке доступа и нажмите «Шлюз Wi-Fi»"
                    }
                    busy = false
                }.start()
            }
            "mode" -> ModeSelectionScreen(
                status = status,
                onDoctor = { selectedRole = "doctor"; status = null; screen = "login" },
                onPatient = { selectedRole = "patient"; status = null; screen = "login" },
                onOpenInvite = { link ->
                    val uri = runCatching { Uri.parse(link.trim()) }.getOrNull()
                    val inviteToken = uri?.getQueryParameter("token").orEmpty()
                    val validInvite = uri != null &&
                        uri.scheme in listOf("http", "https") &&
                        !uri.host.isNullOrBlank() &&
                        uri.path?.trimEnd('/')?.endsWith("/connect") == true &&
                        inviteToken.matches(Regex("^[0-9a-fA-F]{64}$"))
                    if (validInvite) {
                        if (inviteToken.isNotEmpty()) {
                        guestInviteToken = inviteToken; screen = "guest-join"
                        status = null
                        // приглашение открывается в нативном экране гостя, без системного браузера
                        }
                    } else {
                        status = "Нужна полная ссылка Loomed вида https://сайт/connect?token=…"
                    }
                },
                onScanInvite = {
                    val options = ScanOptions().apply {
                        setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                        setPrompt("Наведите камеру на QR-код приглашения Loomed")
                        setBeepEnabled(false)
                        setOrientationLocked(false)
                    }
                    scanInviteLauncher.launch(options)
                },
                onPickInvitePhoto = {
                    pickQrPhotoLauncher.launch("image/*")
                })
            "guest-join" -> GuestJoinScreen(
                api = api,
                token = guestInviteToken.orEmpty(),
                busy = busy,
                status = status,
                onBack = { screen = "mode"; status = null }) { firstName, lastName, consent ->
                    val service = api
                    if (service == null) {
                        status = "Сначала подключитесь к серверу."
                        return@GuestJoinScreen
                    }
                    busy = true
                    status = null
                    Thread {
                        try {
                            val user = service.joinAsGuest(
                                guestInviteToken.orEmpty(), firstName, lastName, consent)
                            if (user.role != "patient") {
                                service.clearSession()
                                throw IllegalStateException("Гостевой вход открывает только чат с врачом.")
                            }
                            check(SecureStore.setAll(mapOf(
                                KEY_TOKEN to (service.token ?: ""),
                                KEY_REFRESH_TOKEN to service.refreshToken.orEmpty(),
                                KEY_USER_ID to user.id,
                                KEY_EMAIL to user.email
                            ))) {
                                "Не удалось безопасно сохранить сессию. Проверьте хранилище устройства и повторите вход."
                            }
                            service.onUnauthorized = { resetToLogin() }
                            userId = user.id
                            val pair = CryptoService(user.id).getOrCreateKeyPair()
                                ?: throw IllegalStateException("Не удалось безопасно создать или восстановить ключ этого устройства.")
                            try {
                                service.registerKey(pair.keyId, pair.publicKeyB64)
                            } catch (e: Exception) {
                                throw IllegalStateException(
                                    "Не удалось зарегистрировать ключ шифрования устройства на сервере. Повторите вход при стабильном соединении.", e)
                            }
                            selectedRole = "patient"
                            guestInviteToken = null
                            status = null
                            screen = "chats"
                            ApiLog.record("guest join ok; chats screen")
                        } catch (e: Exception) {
                            service.clearSession()
                            SecureStore.deleteAll(setOf(
                                KEY_TOKEN, KEY_REFRESH_TOKEN, KEY_USER_ID, KEY_EMAIL))
                            userId = null
                            chats = emptyList()
                            selectedChatId = null
                            messages.clear()
                            ApiLog.record("guest join failed; see on-screen error")
                            status = e.message ?: "не удалось войти по приглашению"
                        } finally {
                            busy = false
                        }
                    }.start()
                }
            "login" -> LoginScreen(
                busy = busy,
                status = status,
                role = selectedRole,
                onBack = { screen = "mode" }) { email, password ->
                val service = api ?: return@LoginScreen
                val expectedRole = selectedRole
                loaderRun++
                loaderComplete = false
                loaderFailed = false
                loaderActive = true
                loaderNext = {
                    loaderActive = false
                    screen = "chats"
                }
                busy = true
                status = null
                Thread {
                    try {
                        val user = service.login(email, password)
                        if (user.role != expectedRole) {
                            service.clearSession()
                            SecureStore.deleteAll(setOf(KEY_TOKEN, KEY_REFRESH_TOKEN))
                            throw IllegalStateException(
                                "Этот аккаунт зарегистрирован как " +
                                    (if (user.role == "doctor") "врач" else "пациент") +
                                    ". Вернитесь назад и выберите соответствующий тип входа.")
                        }
                        check(SecureStore.setAll(mapOf(
                            KEY_TOKEN to (service.token ?: ""),
                            KEY_REFRESH_TOKEN to service.refreshToken.orEmpty(),
                            KEY_USER_ID to user.id,
                            KEY_EMAIL to email
                        ))) {
                            "Не удалось безопасно сохранить сессию. Проверьте хранилище устройства и повторите вход."
                        }
                        service.onUnauthorized = { resetToLogin() }
                        userId = user.id
                        val pair = CryptoService(user.id).getOrCreateKeyPair()
                            ?: throw IllegalStateException("Не удалось безопасно создать или восстановить ключ этого устройства.")
                        ApiLog.record("E2E local key ready; keyId=" + pair.keyId.takeLast(8) +
                            "; public key bytes=" + android.util.Base64.decode(pair.publicKeyB64, android.util.Base64.DEFAULT).size)
                        try {
                            service.registerKey(pair.keyId, pair.publicKeyB64)
                        } catch (e: Exception) {
                            ApiLog.record("E2E POST /api/keys -> FAILED")
                            throw IllegalStateException(
                                "Не удалось зарегистрировать ключ шифрования устройства на сервере. Повторите вход при стабильном соединении.", e)
                        }
                        ApiLog.record("E2E POST /api/keys -> registered for current account")
                        loaderComplete = true
                    } catch (e: Exception) {
                        // Login may have succeeded remotely before secure storage
                        // or identity initialization failed. Do not leave a live
                        // in-memory or partially persisted session behind.
                        service.clearSession()
                        SecureStore.deleteAll(setOf(
                            KEY_TOKEN, KEY_REFRESH_TOKEN, KEY_USER_ID, KEY_EMAIL))
                        userId = null
                        chats = emptyList()
                        invite = null
                        openChat = null
                        chatSelectionEpoch++
                        selectedChatId = null
                        messages.clear()
                        ratchetOn = false
                        ratchetNote = null
                        olderRemaining = 0
                        loadingOlder = false
                        ApiLog.record("login failed; see on-screen error")
                        loaderFailed = true
                        status = e.message ?: "ошибка входа"
                    }
                    busy = false
                }.start()
            }
            "chats" -> ChatsScreen(
                chats,
                busy,
                status,
                showInvite = selectedRole == "doctor",
                onInvite = { createInvite() },
                onSettings = { screen = "settings" },
                onOpen = { chat -> openChatById(chat) })
            "invite" -> InviteScreen(
                invite = invite,
                busy = busy,
                status = status,
                onBack = { screen = "chats"; status = null },
                onRefresh = { createInvite() })
            "settings" -> SettingsScreen(
                email = SecureStore.get(KEY_EMAIL).orEmpty(),
                server = api?.baseUrl ?: SecureStore.get(KEY_SERVER).orEmpty(),
                themeMode = themeMode,
                onThemeChange = { mode ->
                    ThemePreference.write(themeContext, mode)
                    themeMode = mode
                },
                onBack = { screen = "chats" },
                onOpenAi = { screen = "ai" },
                onLogout = {
                    api?.clearSession()
                    val credentialsCleared = SecureStore.deleteAll(setOf(KEY_TOKEN, KEY_REFRESH_TOKEN, KEY_USER_ID))
                    userId = null
                    chats = emptyList()
                    invite = null
                    openChat = null
                    chatSelectionEpoch++
                    selectedChatId = null
                    messages.clear()
                    ratchetOn = false
                    ratchetNote = null
                    olderRemaining = 0
                    loadingOlder = false
                    screen = "mode"
                    status = if (credentialsCleared) null else "Не удалось полностью удалить сохранённую сессию с устройства."
                },
                onChangeServer = {
                    api?.clearSession()
                    val credentialsCleared = SecureStore.deleteAll(setOf(KEY_TOKEN, KEY_REFRESH_TOKEN, KEY_USER_ID))
                    api = null
                    userId = null
                    chats = emptyList()
                    invite = null
                    openChat = null
                    chatSelectionEpoch++
                    selectedChatId = null
                    messages.clear()
                    ratchetOn = false
                    ratchetNote = null
                    olderRemaining = 0
                    loadingOlder = false
                    screen = "connect"
                    status = if (credentialsCleared) null else "Не удалось полностью удалить сохранённую сессию с устройства."
                },
                onReset = {
                    api?.clearSession()
                    val allCleared = SecureStore.deleteAll(setOf(KEY_SERVER, KEY_TOKEN, KEY_REFRESH_TOKEN, KEY_EMAIL, KEY_USER_ID))
                    api = null
                    userId = null
                    chats = emptyList()
                    invite = null
                    openChat = null
                    chatSelectionEpoch++
                    selectedChatId = null
                    messages.clear()
                    ratchetOn = false
                    ratchetNote = null
                    olderRemaining = 0
                    loadingOlder = false
                    screen = "connect"
                    status = if (allCleared) null else "Не удалось полностью очистить данные приложения."
                })
            "ai" -> AiScreen(
                api = api,
                isDoctor = selectedRole == "doctor",
                onBack = { screen = "settings" })
            "chat" -> {
                val chat = openChat
                if (chat == null) {
                    ChatsScreen(
                        chats,
                        busy,
                        status,
                        showInvite = selectedRole == "doctor",
                        onInvite = { createInvite() },
                        onSettings = { screen = "settings" },
                        onOpen = { c -> openChatById(c) })
                } else {
                    ChatScreen(
                        chat.title,
                        chat.specialty,
                        messages,
                        busy,
                        status,
                        ratchetOn,
                        ratchetNote,
                        olderRemaining > 0,
                        loadingOlder,
                        onLoadOlder = {
                            val oldest = messages.firstOrNull()?.time
                            if (oldest != null && !loadingOlder) {
                                loadMessages(chat, before = oldest)
                            }
                        },
                        onToggleRatchet = { value ->
                            ratchetOn = value
                            SecureStore.set(if (value) "1" else "0", ratchetFlagKey(chat.id))
                        },
                        onSend = { text -> sendText(chat, text) },
                        onBack = {
                            chatSelectionEpoch++
                            selectedChatId = null
                            openChat = null
                            messages.clear()
                            busy = false
                            screen = "chats"
                        })
                }
            }
            }
            if (loaderActive) {
                BallLoaderOverlay(
                    runId = loaderRun,
                    complete = loaderComplete,
                    failed = loaderFailed,
                    onProceed = { loaderNext?.invoke() },
                    onError = {
                        loaderFailed = false
                        loaderActive = false
                    })
            }
        }
    }
}

@Composable
private fun ConnectScreen(busy: Boolean, status: String?, onConnect: (String) -> Unit) {
    var url by remember { mutableStateOf(SecureStore.get(KEY_SERVER) ?: if (BuildConfig.DEBUG) "http://10.0.2.2:5000" else "") }
    var hint by remember { mutableStateOf<String?>(null) }
    val context = LocalContext.current
    Box(
        modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background),
        contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier.fillMaxWidth().widthIn(max = 520.dp).verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text("Loomed", style = MaterialTheme.typography.headlineLarge, color = MaterialTheme.colorScheme.primary)
            Text("Подключение", style = MaterialTheme.typography.titleLarge)
            Text(
                if (BuildConfig.DEBUG) "Укажите адрес сервера. Для локального тестового сервера можно использовать варианты ниже." else "Укажите защищённый HTTPS-адрес сервера Loomed.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.secondary)
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                elevation = CardDefaults.cardElevation(defaultElevation = 2.dp)) {
                Column(modifier = Modifier.fillMaxWidth().padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    OutlinedTextField(
                        value = url,
                        onValueChange = { url = it },
                        label = { Text("Адрес сервера") },
                        enabled = !busy,
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth())
                    if (BuildConfig.DEBUG) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = { url = "http://127.0.0.1:8080"; hint = null }, enabled = !busy, modifier = Modifier.weight(1f)) {
                                Text("Этот телефон")
                            }
                            OutlinedButton(
                                onClick = {
                                    val wm = context.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                                    val gw = wm?.dhcpInfo?.gateway ?: 0
                                    if (gw == 0) {
                                        hint = "Wi-Fi не подключён. Подключитесь к точке доступа устройства с сервером."
                                    } else {
                                        url = "http://" + dhcpIp(gw) + ":8080"
                                        hint = null
                                    }
                                },
                                enabled = !busy,
                                modifier = Modifier.weight(1f)) {
                                Text("Шлюз Wi-Fi")
                            }
                        }
                    }
                    Button(onClick = { onConnect(url) }, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                        if (busy) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), color = MaterialTheme.colorScheme.onPrimary, strokeWidth = 2.dp)
                        } else Text("Подключиться")
                    }
                    hint?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
                    status?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
                }
            }
            Text(
                if (BuildConfig.DEBUG) {
                    "Для локального тестирования: http://127.0.0.1:8080. На эмуляторе хост обычно доступен как http://10.0.2.2:5000."
                } else {
                    "Соединение с production-сервером должно использовать HTTPS."
                },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.secondary)
            LogsButton()
        }
    }
}

// DhcpInfo.gateway: int little-endian, младший байт — первый октет.
private fun dhcpIp(gw: Int): String =
    (gw and 0xFF).toString() + "." + ((gw shr 8) and 0xFF) + "." +
        ((gw shr 16) and 0xFF) + "." + ((gw shr 24) and 0xFF)

@Composable
private fun ModeSelectionScreen(
    status: String?,
    onDoctor: () -> Unit,
    onPatient: () -> Unit,
    onOpenInvite: (String) -> Unit,
    onScanInvite: () -> Unit,
    onPickInvitePhoto: () -> Unit) {
    var inviteUrl by remember { mutableStateOf("") }
    Box(
        modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background),
        contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier.widthIn(max = 520.dp).fillMaxWidth()
                .verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            horizontalAlignment = Alignment.Start) {
            Text("Loomed", style = MaterialTheme.typography.headlineLarge, color = MaterialTheme.colorScheme.primary)
            Text("Здоровье начинается с диалога", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.secondary)
            Text("Как вы хотите войти?", style = MaterialTheme.typography.headlineSmall)
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                elevation = CardDefaults.cardElevation(defaultElevation = 2.dp)) {
                Column(modifier = Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Вход по аккаунту", style = MaterialTheme.typography.titleMedium)
                    Button(onClick = onDoctor, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                        Text("Продолжить как врач")
                    }
                    OutlinedButton(onClick = onPatient, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                        Text("Продолжить как пациент")
                    }
                    Text("Или подключитесь по приглашению", style = MaterialTheme.typography.titleSmall)
                    OutlinedButton(onClick = onScanInvite, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                        Text("Сканировать QR-код")
                    }
                    OutlinedButton(onClick = onPickInvitePhoto, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                        Text("Выбрать фото с QR-кодом")
                    }
                    OutlinedTextField(
                        value = inviteUrl,
                        onValueChange = { inviteUrl = it },
                        label = { Text("Ссылка-приглашение") },
                        placeholder = { Text("https://…/connect?token=…") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth())
                    Button(
                        onClick = { onOpenInvite(inviteUrl) },
                        enabled = inviteUrl.isNotBlank(),
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp)) {
                        Text("Открыть приглашение")
                    }
                    status?.let {
                        Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                    Text(
                        "QR-код или ссылка откроют гостевой вход в приложении: там видно врача и клинику, согласие и подключение к чату.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.secondary)
                }
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { LogsButton() }
        }
    }
}

@Composable
private fun LoginScreen(
    busy: Boolean,
    status: String?,
    role: String,
    onBack: () -> Unit,
    onLogin: (String, String) -> Unit) {
    var email by remember { mutableStateOf(SecureStore.get(KEY_EMAIL) ?: "") }
    var password by remember { mutableStateOf("") }
    Box(
        modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background),
        contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier.widthIn(max = 520.dp).fillMaxWidth()
                .verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            TextButton(onClick = onBack, enabled = !busy) { Text("‹  Назад") }
            Text("Loomed", style = MaterialTheme.typography.headlineLarge, color = MaterialTheme.colorScheme.primary)
            Text("Вход для " + if (role == "doctor") "врача" else "пациента",
                style = MaterialTheme.typography.headlineSmall)
            Text("Продолжите, используя данные своего аккаунта.",
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.secondary)
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                elevation = CardDefaults.cardElevation(defaultElevation = 2.dp)) {
                Column(modifier = Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    OutlinedTextField(
                        value = email,
                        onValueChange = { email = it },
                        label = { Text("Email") },
                        enabled = !busy,
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it },
                        label = { Text("Пароль") },
                        enabled = !busy,
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth())
                    Button(
                        onClick = { onLogin(email.trim(), password) },
                        enabled = !busy && email.isNotBlank() && password.isNotEmpty(),
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp)) {
                        if (busy) CircularProgressIndicator(modifier = Modifier.size(18.dp), color = MaterialTheme.colorScheme.onPrimary, strokeWidth = 2.dp)
                        else Text("Войти")
                    }
                }
            }
            status?.let {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    colors = CardDefaults.cardColors(containerColor = Color(0xFFFFF1F0))) {
                    Text(it, modifier = Modifier.padding(12.dp), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { LogsButton() }
        }
    }
}

@Composable
private fun ChatsScreen(
    chats: List<ChatSummary>,
    busy: Boolean,
    status: String?,
    showInvite: Boolean,
    onInvite: () -> Unit,
    onSettings: () -> Unit,
    onOpen: (ChatSummary) -> Unit) {
    var query by remember { mutableStateOf("") }
    val filteredChats = remember(chats, query) {
        chats.filter {
            val needle = query.trim().lowercase()
            needle.isEmpty() ||
                it.title.lowercase().contains(needle) ||
                it.specialty.lowercase().contains(needle) ||
                it.lastMessageText.lowercase().contains(needle)
        }
    }
    Column(modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).padding(16.dp)) {
        Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text("Чаты", style = MaterialTheme.typography.headlineSmall)
                    Text(chats.size.toString() + " диалогов", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                }
                LogsButton()
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (showInvite) {
                    OutlinedButton(onClick = onInvite, enabled = !busy, modifier = Modifier.weight(1f)) { Text("Пригласить") }
                }
                TextButton(onClick = onSettings, modifier = Modifier.weight(1f)) { Text("Настройки") }
            }
        }
        if (busy) {
            CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
        }
        status?.let {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                colors = CardDefaults.cardColors(containerColor = Color(0xFFFFF1F0))) {
                Text(it, modifier = Modifier.padding(12.dp), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }
        }
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            label = { Text("Поиск по чатам") },
            singleLine = true,
            shape = RoundedCornerShape(16.dp),
            modifier = Modifier.fillMaxWidth())
        LazyColumn(
            modifier = Modifier.fillMaxWidth().weight(1f),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (filteredChats.isEmpty()) {
                item {
                    Card(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(20.dp),
                        colors = CardDefaults.cardColors(containerColor = Color.White)) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(20.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                if (chats.isEmpty()) "Пока нет чатов" else "Ничего не найдено",
                                style = MaterialTheme.typography.titleMedium)
                            Text(
                                if (chats.isEmpty() && showInvite)
                                    "Создайте приглашение и покажите QR-код пациенту."
                                else if (chats.isEmpty())
                                    "Попросите врача прислать ссылку-приглашение и откройте её здесь."
                                else "Измените поисковый запрос.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.secondary)
                        }
                    }
                }
            }
            items(filteredChats, key = { it.chatId }) { chat ->
                Card(
                    onClick = { onOpen(chat) },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(20.dp),
                    colors = CardDefaults.cardColors(containerColor = Color.White),
                    elevation = CardDefaults.cardElevation(defaultElevation = 1.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            modifier = Modifier.size(44.dp).clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.12f)),
                            contentAlignment = Alignment.Center) {
                            Text(
                                chat.title.trim().take(1).uppercase().ifEmpty { "?" },
                                style = MaterialTheme.typography.titleMedium,
                                color = MaterialTheme.colorScheme.primary)
                        }
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(chat.title.ifEmpty { "Чат " + chat.chatId }, style = MaterialTheme.typography.titleMedium)
                            if (chat.specialty.isNotBlank()) {
                                Text(chat.specialty, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                            }
                            Text(
                                chat.lastMessageText.ifBlank { if (chat.lastMessageAt.isNotBlank()) "🔒 Зашифрованное сообщение" else "нет сообщений" },
                                style = MaterialTheme.typography.bodySmall,
                                color = Color(0xFF77847F))
                        }
                        Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            if (chat.lastMessageAt.isNotBlank()) {
                                Text(formatChatTime(chat.lastMessageAt), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.secondary)
                            }
                            Text("›", style = MaterialTheme.typography.headlineMedium, color = MaterialTheme.colorScheme.secondary)
                        }
                    }
                }
            }
        }
    }
}


@Composable
private fun SettingsScreen(
    email: String,
    server: String,
    onBack: () -> Unit,
    onLogout: () -> Unit,
    onChangeServer: () -> Unit,
    onReset: () -> Unit,
    onOpenAi: () -> Unit = {},
    themeMode: String = ThemePreference.SYSTEM,
    onThemeChange: (String) -> Unit = {}) {
    Box(
        modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background),
        contentAlignment = Alignment.TopCenter) {
        Column(
            modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth()
                .verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                TextButton(onClick = onBack) { Text("‹  Назад") }
                Text("Настройки", style = MaterialTheme.typography.headlineSmall)
            }
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Text("Аккаунт", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.secondary)
                    Text(email.ifEmpty { "Аккаунт не указан" }, style = MaterialTheme.typography.titleMedium)
                    Text("Данные входа хранятся локально в защищённом хранилище устройства.",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                }
            }
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Подключение", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.secondary)
                    Text(server.ifEmpty { "Сервер не выбран" }, style = MaterialTheme.typography.bodyMedium)
                    OutlinedButton(onClick = onChangeServer, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                        Text("Сменить сервер")
                    }
                }
            }
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("Оформление", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.secondary)
                    OutlinedButton(onClick = { onThemeChange(ThemePreference.LIGHT) }, modifier = Modifier.fillMaxWidth()) {
                        Text(if (themeMode == ThemePreference.LIGHT) "✓ Светлая" else "Светлая")
                    }
                    OutlinedButton(onClick = { onThemeChange(ThemePreference.DARK) }, modifier = Modifier.fillMaxWidth()) {
                        Text(if (themeMode == ThemePreference.DARK) "✓ Тёмная" else "Тёмная")
                    }
                    OutlinedButton(onClick = { onThemeChange(ThemePreference.SYSTEM) }, modifier = Modifier.fillMaxWidth()) {
                        Text(if (themeMode == ThemePreference.SYSTEM) "✓ Как в системе" else "Как в системе")
                    }
                    Text("Аккаунт и данные входа", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.secondary)
                    OutlinedButton(onClick = onLogout, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                        Text("Выйти из аккаунта")
                    }
                    OutlinedButton(onClick = onOpenAi, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                        Text("ИИ-помощник: выжимка и черновик рецепта")
                    }
                    Text("Текст уходит на сервер /api/ai только после явного согласия в разделе ИИ.",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                    OutlinedButton(onClick = onReset, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(14.dp)) {
                        Text("Сбросить подключение")
                    }
                    Text("Сброс удалит адрес сервера и локальную сессию, но не удаляет ключи шифрования переписки.",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                }
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { LogsButton() }
        }
    }
}
@Composable
private fun formatInviteExpiry(value: String): String {
    return runCatching {
        val parser = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US).apply {
            timeZone = java.util.TimeZone.getTimeZone("UTC")
        }
        val date = parser.parse(value) ?: return value
        java.text.SimpleDateFormat("dd.MM.yyyy HH:mm", java.util.Locale.getDefault()).format(date)
    }.getOrDefault(value)
}

@Composable
private fun InviteScreen(
    invite: ChatInvite?,
    busy: Boolean,
    status: String?,
    onBack: () -> Unit,
    onRefresh: () -> Unit) {
    BackHandler(onBack = onBack)
    val context = LocalContext.current
    var actionMessage by remember { mutableStateOf<String?>(null) }
    val qrBitmap = remember(invite?.qrImage) {
        val encoded = invite?.qrImage?.substringAfter(',', invite.qrImage).orEmpty()
        val bytes = runCatching { Base64.decode(encoded, Base64.DEFAULT) }.getOrNull()
        if (bytes == null) null else runCatching {
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }.getOrNull()
    }
    Column(
        modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            OutlinedButton(onClick = onBack) { Text("Назад") }
            Text("Приглашение пациента", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
        }
        if (busy && invite == null) {
            CircularProgressIndicator()
            Text("Создаём безопасное приглашение…", color = MaterialTheme.colorScheme.secondary)
        }
        if (qrBitmap != null) {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                colors = CardDefaults.cardColors(containerColor = Color.White)) {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Покажите QR-код пациенту", style = MaterialTheme.typography.titleLarge)
                    Image(
                        bitmap = qrBitmap,
                        contentDescription = "QR-приглашение Loomed",
                        modifier = Modifier.fillMaxWidth().widthIn(max = 260.dp).aspectRatio(1f))
                    Text(
                        invite?.doctorName?.takeIf { it.isNotBlank() } ?: "Приглашение в Loomed",
                        style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Пациент откроет ссылку, ознакомится с условиями и подтвердит согласие. Регистрация не нужна.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.secondary)
                }
            }
            Text(invite?.inviteUrl.orEmpty().chunked(32).joinToString("\u200B"), modifier = Modifier.fillMaxWidth(), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
            Text("Действует до: " + formatInviteExpiry(invite?.expiresAt.orEmpty()), style = MaterialTheme.typography.bodySmall)
            Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = {
                    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    clipboard.setPrimaryClip(ClipData.newPlainText("Loomed invite", invite?.inviteUrl.orEmpty()))
                    actionMessage = "Ссылка скопирована"
                }, modifier = Modifier.fillMaxWidth()) { Text("Скопировать ссылку") }
                Button(onClick = {
                    val send = Intent(Intent.ACTION_SEND).apply {
                        type = "text/plain"
                        putExtra(Intent.EXTRA_TEXT, "Приглашение в чат Loomed:\n" + invite?.inviteUrl.orEmpty())
                    }
                    context.startActivity(Intent.createChooser(send, "Поделиться приглашением"))
                }, modifier = Modifier.fillMaxWidth()) { Text("Поделиться") }
            }
            OutlinedButton(onClick = onRefresh, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                Text(if (busy) "Создаём…" else "Обновить QR-код")
            }
            Text(
                "При обновлении предыдущая ссылка отзывается. Покажите пациенту только новый QR-код.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.secondary)
        } else if (!busy) {
            Text("QR-код пока не создан. Проверьте подключение и попробуйте ещё раз.")
            OutlinedButton(onClick = onRefresh) { Text("Повторить") }
        }
        status?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        actionMessage?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
        LogsButton()
    }
}

@Composable
private fun ChatScreen(
    title: String,
    subtitle: String,
    messages: List<UiMessage>,
    busy: Boolean,
    status: String?,
    ratchetEnabled: Boolean,
    ratchetNote: String?,
    canLoadOlder: Boolean,
    loadingOlder: Boolean,
    onLoadOlder: () -> Unit,
    onToggleRatchet: (Boolean) -> Unit,
    onSend: (String) -> Unit,
    onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    var input by remember { mutableStateOf("") }
    var pendingSend by remember { mutableStateOf<Triple<String, Int, Int>?>(null) }
    LaunchedEffect(busy, messages.size) {
        val pending = pendingSend
        if (pending != null && !busy) {
            val delivered = messages.size > pending.second &&
                messages.count { it.mine && it.text == pending.first } > pending.third
            if (delivered) input = ""
            pendingSend = null
        }
    }
    Column(modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).pointerInput(Unit) {
        var dragDistance = 0f
        detectHorizontalDragGestures(
            onHorizontalDrag = { _, amount -> dragDistance += amount },
            onDragEnd = { if (dragDistance > 120f) onBack(); dragDistance = 0f },
            onDragCancel = { dragDistance = 0f })
    }.padding(16.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = onBack) { Text("‹  Назад") }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, style = MaterialTheme.typography.titleLarge, maxLines = 2)
                if (subtitle.isNotBlank()) Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
            }
            LogsButton()
        }
        status?.let {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                colors = CardDefaults.cardColors(containerColor = Color(0xFFFFF1F0))) {
                Text(it, modifier = Modifier.padding(12.dp), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }
        }
        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(14.dp),
            colors = CardDefaults.cardColors(containerColor = Color.White)) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Switch(checked = ratchetEnabled, onCheckedChange = onToggleRatchet)
                Column(modifier = Modifier.weight(1f)) {
                    Text("Дополнительный режим шифрования", style = MaterialTheme.typography.labelLarge)
                    Text("Double Ratchet · экспериментально", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                }
            }
        }
        ratchetNote?.let {
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
        if (canLoadOlder) {
            OutlinedButton(
                onClick = onLoadOlder,
                enabled = !busy && !loadingOlder,
                modifier = Modifier.fillMaxWidth()) {
                Text(if (loadingOlder) "Загрузка..." else "Загрузить более старые сообщения")
            }
        }
        LazyColumn(
            modifier = Modifier.fillMaxWidth().weight(1f),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (messages.isEmpty()) {
                item {
                    Text(
                        "Пока нет сообщений. Напишите первое сообщение, когда ключи обеих сторон будут зарегистрированы.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.secondary,
                        modifier = Modifier.fillMaxWidth().padding(vertical = 28.dp))
                }
            }
            items(messages) { message ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = if (message.mine) Arrangement.End else Arrangement.Start) {
                    Card(
                        modifier = Modifier.fillMaxWidth(0.88f),
                        shape = RoundedCornerShape(18.dp),
                        colors = CardDefaults.cardColors(
                            containerColor = if (message.mine) Color(0xFFE5F0FF) else Color.White),
                        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp)) {
                        Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                            Text(
                                (if (message.mine) "Вы" else "Собеседник") +
                                    " · " + formatChatTime(message.time) +
                                    (if (message.isRatchet) " · ratchet" else ""),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.secondary)
                            Text(
                                message.text,
                                style = MaterialTheme.typography.bodyLarge,
                                color = MaterialTheme.colorScheme.onSurface)
                        }
                    }
                }
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = input,
                onValueChange = { input = it },
                label = { Text("Сообщение") },
                enabled = !busy,
                shape = RoundedCornerShape(22.dp),
                modifier = Modifier.weight(1f))
            Button(
                onClick = {
                    val message = input.trim()
                    if (message.isNotEmpty() && !busy) {
                        pendingSend = Triple(message, messages.size, messages.count { it.mine && it.text == message })
                        onSend(message)
                    }
                },
                enabled = !busy && input.isNotBlank(),
                shape = RoundedCornerShape(16.dp)) {
                Text(if (busy) "…" else "Отправить")
            }
        }
        Text(
            "🔒 Сообщения всегда шифруются E2E. Double Ratchet — дополнительный режим.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.secondary)
    }
}

// Кнопка «Логи»: диагностический журнал сети (ApiLog) с копированием
// одним нажатием, чтобы видеть, какой URL, статус и ошибка были при сбое.
@Composable
private fun LogsButton() {
    var show by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { show = true }) {
        Text("Логи")
    }
    if (show) {
        LogsDialog(onClose = { show = false })
    }
}

@Composable
private fun LogsDialog(onClose: () -> Unit) {
    val context = LocalContext.current
    val rows = remember { ApiLog.snapshot() }
    AlertDialog(
        onDismissRequest = onClose,
        confirmButton = {
            TextButton(onClick = {
                val cm = context.getSystemService(android.content.Context.CLIPBOARD_SERVICE)
                    as android.content.ClipboardManager
                cm.setPrimaryClip(
                    android.content.ClipData.newPlainText("Loomed logs", rows.joinToString("\n")))
                android.widget.Toast.makeText(
                    context, "Логи скопированы", android.widget.Toast.LENGTH_SHORT).show()
                onClose()
            }) { Text("Скопировать") }
        },
        dismissButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = {
                    ApiLog.clear()
                    onClose()
                }) { Text("Очистить") }
                TextButton(onClick = onClose) { Text("Закрыть") }
            }
        },
        title = { Text("Логи сети · ${rows.size}") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())) {
                if (rows.isEmpty()) {
                    Text(
                        "Пока нет записей. Очистите журнал перед повтором ошибки, затем скопируйте его.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.secondary)
                }
                rows.forEach { line ->
                    Text(
                        line,
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace)
                }
            }
        })
}

// Короткая маска идентификатора для диагностического журнала:
// позволяет сопоставить участников и ключи, не копируя полные ID.
private fun maskDiagnosticId(value: String): String =
    if (value.length <= 6) value else "…" + value.takeLast(6)

// ИИ-помощник (сервер /api/ai): выжимка текста и черновик рецепта (только врач).
// Открытый текст отправляется на сервер только после явного согласия.
@Composable
private fun AiScreen(
    api: ApiService?,
    isDoctor: Boolean,
    onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    var input by remember { mutableStateOf("") }
    var consent by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var output by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }

    fun run(block: (ApiService, String) -> String) {
        val service = api
        if (service == null) { error = "Нет подключения к серверу."; return }
        if (!consent) { error = "Отметьте согласие на отправку текста в ИИ."; return }
        val text = input.trim()
        if (text.isEmpty()) { error = "Введите текст."; return }
        busy = true
        error = null
        output = ""
        Thread {
            try {
                val result = block(service, text)
                output = result
            } catch (e: Exception) {
                error = e.message ?: "Ошибка ИИ"
            } finally {
                busy = false
            }
        }.start()
    }

    Box(modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background), contentAlignment = Alignment.TopCenter) {
        Column(
            modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                TextButton(onClick = onBack) { Text("‹  Назад") }
                Text("ИИ-помощник", style = MaterialTheme.typography.headlineSmall)
            }
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Согласие на отправку", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.secondary)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Switch(checked = consent, onCheckedChange = { consent = it })
                        Text("Разрешить отправку открытого текста на сервер /api/ai",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                    }
                    Text("Без согласия запросы не отправляются. Текст идёт до вашего сервера Loomed; не вставляйте лишние персональные данные.",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                }
            }
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("Текст для ИИ", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.secondary)
                    OutlinedTextField(
                        value = input,
                        onValueChange = { input = it },
                        label = { Text("Вставьте текст переписки или заметку врача") },
                        modifier = Modifier.fillMaxWidth())
                    Button(
                        onClick = { run { s, text -> s.aiChatSummary(JSONArray().put(JSONObject().put("role", "user").put("text", text))) } },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp)) { Text("Выжимка") }
                    if (isDoctor) {
                        OutlinedButton(
                            onClick = { run { s, text -> s.aiPrescriptionDraft(text).toString(2) } },
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp)) { Text("Черновик рецепта") }
                        Text("Черновик требует подтверждения врача.",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                    }
                    if (busy) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            CircularProgressIndicator(modifier = Modifier.padding(4.dp))
                            Text("Запрос к ИИ…", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.secondary)
                        }
                    }
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
                    if (output.isNotEmpty()) {
                        Text("Ответ ИИ", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.secondary)
                        Text(output, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
    }
}
