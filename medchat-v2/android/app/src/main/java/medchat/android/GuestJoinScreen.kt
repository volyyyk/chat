package medchat.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

// Нативный гостевой вход: превью инвайта (врач/клиника/специальности),
// явное согласие на обработку ПД (152-ФЗ) и погашение одноразового токена.
// Браузер на этом пути не участвует — чат открывается в приложении.
@Composable
fun GuestJoinScreen(
    api: ApiService?,
    token: String,
    busy: Boolean,
    status: String?,
    onBack: () -> Unit,
    onJoin: (firstName: String, lastName: String, consent: Boolean) -> Unit) {
    var preview by remember(token) { mutableStateOf<GuestInvitePreview?>(null) }
    var previewError by remember(token) { mutableStateOf<String?>(null) }
    var firstName by remember(token) { mutableStateOf("") }
    var lastName by remember(token) { mutableStateOf("") }
    var consent by remember(token) { mutableStateOf(false) }

    LaunchedEffect(token, api) {
        val service = api
        if (service == null) {
            previewError = "Сначала подключитесь к серверу."
            return@LaunchedEffect
        }
        Thread {
            try {
                preview = service.previewGuestInvite(token)
            } catch (e: Exception) {
                previewError = e.message ?: "Не удалось проверить приглашение"
            }
        }.start()
    }

    val invite = preview
    val canJoin = !busy && consent && invite?.valid == true

    Box(
        modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background),
        contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier.widthIn(max = 520.dp).fillMaxWidth()
                .verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            horizontalAlignment = Alignment.Start) {
            Text("Гостевой вход", style = MaterialTheme.typography.headlineSmall)
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(24.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                elevation = CardDefaults.cardElevation(defaultElevation = 2.dp)) {
                Column(modifier = Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    when {
                        previewError != null -> Text(
                            previewError.orEmpty(),
                            color = MaterialTheme.colorScheme.error,
                            style = MaterialTheme.typography.bodyMedium)
                        invite == null -> Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            CircularProgressIndicator()
                            Text("Проверяем приглашение…", style = MaterialTheme.typography.bodyMedium)
                        }
                        else -> {
                            Text(invite.doctorName, style = MaterialTheme.typography.titleMedium)
                            invite.clinicName?.let {
                                Text(it, style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.secondary)
                            }
                            if (invite.specialties.isNotEmpty()) {
                                Text(invite.specialties.joinToString(", "),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.secondary)
                            }
                            if (!invite.valid) {
                                Text(
                                    if (invite.alreadyUsed) "Это приглашение уже использовано. Попросите врача создать новое."
                                    else "Приглашение недействительно или истекло. Попросите врача показать QR заново.",
                                    color = MaterialTheme.colorScheme.error,
                                    style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                    }
                    OutlinedTextField(
                        value = firstName,
                        onValueChange = { firstName = it },
                        label = { Text("Имя") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(
                        value = lastName,
                        onValueChange = { lastName = it },
                        label = { Text("Фамилия (необязательно)") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth())
                    Row(verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Switch(checked = consent, onCheckedChange = { consent = it })
                        Text(
                            "Согласен(на) на обработку персональных данных (152-ФЗ)",
                            style = MaterialTheme.typography.bodySmall)
                    }
                    Button(
                        onClick = { onJoin(firstName, lastName, consent) },
                        enabled = canJoin,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp)) {
                        Text(if (busy) "Входим…" else "Войти в чат")
                    }
                    status?.let {
                        Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                    Text(
                        "Приглашение одноразовое: после входа оно погашается, а чат открывается в приложении.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.secondary)
                }
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onBack) { Text("Назад") }
            }
        }
    }
}
