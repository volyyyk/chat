package expo.modules.loomeddirect

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import android.net.wifi.WpsInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Прямой канал между устройствами без сервера.
 *
 * Android: Wi-Fi Direct (WifiP2pManager) для обнаружения и создания группы,
 * поверх неё TCP-сокет для передачи файла. Протокол передачи — возобновляемый:
 * принимающая сторона сразу шлёт 8 байт (big-endian) уже записанного размера,
 * отправитель отвечает 8 байтами полного размера и потоком байтов с этого
 * смещения. Шифрование и проверка целостности — на стороне JS (существующий
 * снимок переноса), модуль занимается только транспортом.
 */
class LoomedDirectModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val io = Executors.newCachedThreadPool()
  private val connections = ConcurrentHashMap<String, Socket>()
  private val ble: LoomedBleTransport by lazy {
    LoomedBleTransport(requireContext()) { name, payload -> sendEvent(name, payload) }
  }

  private var manager: WifiP2pManager? = null
  private var channel: WifiP2pManager.Channel? = null
  private var receiver: BroadcastReceiver? = null
  private var serverSocket: ServerSocket? = null

  private fun requireContext(): Context =
    appContext.reactContext
      ?: throw CodedException("ContextLost", "React context is not available", null)

  private fun ensureChannel(): WifiP2pManager.Channel {
    val ctx = requireContext()
    val mgr = ctx.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
      ?: throw CodedException("WifiP2pUnavailable", "Wi-Fi Direct is not available on this device", null)
    manager = mgr
    val existing = channel
    if (existing != null) return existing
    val created = mgr.initialize(ctx, Looper.getMainLooper(), null)
      ?: throw CodedException("WifiP2pUnavailable", "Wi-Fi Direct channel is not available", null)
    channel = created
    return created
  }

  private fun runOnMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) block() else mainHandler.post(block)
  }

  private fun emitError(code: String, message: String) {
    sendEvent("onError", mapOf("code" to code, "message" to message))
  }

  private fun registerReceiverIfNeeded() {
    if (receiver != null) return
    val filter = IntentFilter().apply {
      addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION)
      addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
      addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
      addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION)
    }
    val r = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context, intent: Intent) {
        when (intent.action) {
          WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> requestPeers()
          WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> requestConnectionInfo()
        }
      }
    }
    val ctx = requireContext()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ctx.registerReceiver(r, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      @Suppress("UnspecifiedRegisterReceiverFlag")
      ctx.registerReceiver(r, filter)
    }
    receiver = r
  }

  @SuppressLint("MissingPermission")
  private fun requestPeers() {
    val mgr = manager ?: return
    val ch = channel ?: return
    try {
      mgr.requestPeers(ch) { peerList ->
        val peers = peerList.deviceList.map { device ->
          mapOf(
            "id" to device.deviceAddress,
            "name" to device.deviceName,
            "status" to device.status
          )
        }
        sendEvent("onPeers", mapOf("peers" to peers))
      }
    } catch (e: SecurityException) {
      emitError("PermissionDenied", e.message ?: "Wi-Fi Direct permission denied")
    }
  }

  @SuppressLint("MissingPermission")
  private fun requestConnectionInfo() {
    val mgr = manager ?: return
    val ch = channel ?: return
    try {
      mgr.requestConnectionInfo(ch) { info: WifiP2pInfo ->
        sendEvent(
          "onConnection",
          mapOf(
            "connected" to info.groupFormed,
            "isGroupOwner" to info.isGroupOwner,
            "groupOwnerAddress" to info.groupOwnerAddress?.hostAddress
          )
        )
      }
    } catch (e: SecurityException) {
      emitError("PermissionDenied", e.message ?: "Wi-Fi Direct permission denied")
    }
  }

  private fun shutdown() {
    try {
      serverSocket?.close()
    } catch (_: Exception) {
    }
    serverSocket = null
    connections.values.forEach { socket ->
      try {
        socket.close()
      } catch (_: Exception) {
      }
    }
    connections.clear()
    val r = receiver
    receiver = null
    if (r != null) {
      try {
        requireContext().unregisterReceiver(r)
      } catch (_: Exception) {
      }
    }
    try {
      channel?.let { ch ->
        manager?.removeGroup(ch, object : WifiP2pManager.ActionListener {
          override fun onSuccess() {}
          override fun onFailure(reason: Int) {}
        })
      }
    } catch (_: Exception) {
    }
  }

  override fun definition() = ModuleDefinition {
    Name("LoomedDirect")

    Events(
      "onPeers", "onConnection", "onIncomingConnection", "onTransferProgress", "onError",
      "onBlePeers", "onBleMessage", "onBleConnected", "onBleError"
    )

    OnDestroy {
      try {
        ble.shutdown()
      } catch (_: Throwable) {
      }
      shutdown()
    }

    Function("bleSupported") {
      ble.isSupported()
    }

    Function("blePermissionsGranted") {
      ble.hasPermissions()
    }

    AsyncFunction("bleStartScan") { promise: Promise ->
      runOnMain {
        try {
          if (!ble.hasPermissions()) {
            promise.reject("PermissionDenied", "Bluetooth permissions are required", null)
          } else {
            ble.startScan()
            promise.resolve(true)
          }
        } catch (e: SecurityException) {
          promise.reject("PermissionDenied", e.message ?: "permission denied", e)
        } catch (e: Throwable) {
          promise.reject("BleScanFailed", e.message ?: "BLE scan failed", e)
        }
      }
    }

    AsyncFunction("bleStopScan") { promise: Promise ->
      runOnMain {
        try {
          ble.stopScan()
          promise.resolve(true)
        } catch (e: Throwable) {
          promise.reject("BleScanFailed", e.message ?: "BLE stop failed", e)
        }
      }
    }

    AsyncFunction("bleStartAdvertising") { promise: Promise ->
      runOnMain {
        try {
          if (!ble.hasPermissions()) {
            promise.reject("PermissionDenied", "Bluetooth permissions are required", null)
          } else {
            ble.startAdvertising()
            promise.resolve(true)
          }
        } catch (e: SecurityException) {
          promise.reject("PermissionDenied", e.message ?: "permission denied", e)
        } catch (e: Throwable) {
          promise.reject("BleAdvertiseFailed", e.message ?: "BLE advertise failed", e)
        }
      }
    }

    AsyncFunction("bleStopAdvertising") { promise: Promise ->
      runOnMain {
        try {
          ble.stopAdvertising()
          promise.resolve(true)
        } catch (e: Throwable) {
          promise.reject("BleAdvertiseFailed", e.message ?: "BLE stop failed", e)
        }
      }
    }

    AsyncFunction("bleConnect") { deviceId: String, promise: Promise ->
      runOnMain {
        try {
          if (!ble.hasPermissions()) {
            promise.reject("PermissionDenied", "Bluetooth permissions are required", null)
          } else {
            ble.connect(
              deviceId,
              { promise.resolve(true) },
              { code, message -> promise.reject(code, message, null) }
            )
          }
        } catch (e: SecurityException) {
          promise.reject("PermissionDenied", e.message ?: "permission denied", e)
        } catch (e: Throwable) {
          promise.reject("BleConnectFailed", e.message ?: "BLE connect failed", e)
        }
      }
    }

    AsyncFunction("bleSend") { deviceId: String, data: String, promise: Promise ->
      runOnMain {
        try {
          ble.send(deviceId, data)
          promise.resolve(true)
        } catch (e: SecurityException) {
          promise.reject("PermissionDenied", e.message ?: "permission denied", e)
        } catch (e: Throwable) {
          promise.reject("BleSendFailed", e.message ?: "BLE send failed", e)
        }
      }
    }

    AsyncFunction("bleDisconnect") { promise: Promise ->
      runOnMain {
        try {
          ble.disconnect()
          promise.resolve(true)
        } catch (e: Throwable) {
          promise.reject("BleDisconnectFailed", e.message ?: "BLE disconnect failed", e)
        }
      }
    }

    Function("isSupported") {
      val ctx = appContext.reactContext
      if (ctx == null) {
        false
      } else {
        val mgr = ctx.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
        mgr != null && ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_WIFI_DIRECT)
      }
    }

    AsyncFunction("startDiscovery") { promise: Promise ->
      runOnMain {
        try {
          registerReceiverIfNeeded()
          val ch = ensureChannel()
          val mgr = manager
          if (mgr == null) {
            promise.reject("WifiP2pUnavailable", "Wi-Fi Direct is not available on this device", null)
          } else {
            @SuppressLint("MissingPermission")
            mgr.discoverPeers(ch, object : WifiP2pManager.ActionListener {
              override fun onSuccess() {
                promise.resolve(true)
              }

              override fun onFailure(reason: Int) {
                promise.reject("DiscoverFailed", "discoverPeers failed with reason $reason", null)
              }
            })
          }
        } catch (e: SecurityException) {
          promise.reject("PermissionDenied", e.message ?: "permission denied", e)
        } catch (e: Throwable) {
          promise.reject("DiscoverFailed", e.message ?: "discoverPeers failed", e)
        }
      }
    }

    AsyncFunction("stopDiscovery") { promise: Promise ->
      runOnMain {
        try {
          val ch = ensureChannel()
          manager?.stopPeerDiscovery(ch, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
              promise.resolve(true)
            }

            override fun onFailure(reason: Int) {
              promise.reject("StopDiscoverFailed", "stopPeerDiscovery failed with reason $reason", null)
            }
          })
        } catch (e: Throwable) {
          promise.reject("StopDiscoverFailed", e.message ?: "stopPeerDiscovery failed", e)
        }
      }
    }

    AsyncFunction("connect") { address: String, promise: Promise ->
      runOnMain {
        try {
          val ch = ensureChannel()
          val mgr = manager
          if (mgr == null) {
            promise.reject("WifiP2pUnavailable", "Wi-Fi Direct is not available on this device", null)
          } else {
            @Suppress("DEPRECATION")
            val config = WifiP2pConfig().apply {
              deviceAddress = address
              groupOwnerIntent = 0
              wps.setup = WpsInfo.PBC
            }
            @SuppressLint("MissingPermission")
            mgr.connect(ch, config, object : WifiP2pManager.ActionListener {
              override fun onSuccess() {
                promise.resolve(true)
              }

              override fun onFailure(reason: Int) {
                promise.reject("ConnectFailed", "connect failed with reason $reason", null)
              }
            })
          }
        } catch (e: SecurityException) {
          promise.reject("PermissionDenied", e.message ?: "permission denied", e)
        } catch (e: Throwable) {
          promise.reject("ConnectFailed", e.message ?: "connect failed", e)
        }
      }
    }

    AsyncFunction("disconnect") { promise: Promise ->
      runOnMain {
        try {
          val ch = ensureChannel()
          manager?.removeGroup(ch, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
              promise.resolve(true)
            }

            override fun onFailure(reason: Int) {
              promise.reject("DisconnectFailed", "removeGroup failed with reason $reason", null)
            }
          })
        } catch (e: Throwable) {
          promise.reject("DisconnectFailed", e.message ?: "removeGroup failed", e)
        }
      }
    }

    AsyncFunction("listen") { port: Int, promise: Promise ->
      if (serverSocket != null) {
        promise.reject("AlreadyListening", "Server socket is already open", null)
      } else {
        try {
          val server = ServerSocket()
          server.reuseAddress = true
          server.bind(InetSocketAddress(port))
          serverSocket = server
          io.execute {
            try {
              while (!server.isClosed) {
                val socket = server.accept()
                socket.tcpNoDelay = true
                val id = UUID.randomUUID().toString()
                connections[id] = socket
                sendEvent(
                  "onIncomingConnection",
                  mapOf("connectionId" to id, "remoteAddress" to (socket.inetAddress?.hostAddress ?: ""))
                )
              }
            } catch (_: Exception) {
              // Сокет закрыт при shutdown или смене режима.
            }
          }
          promise.resolve(server.localPort)
        } catch (e: Throwable) {
          promise.reject("ListenFailed", e.message ?: "listen failed", e)
        }
      }
    }

    AsyncFunction("connectSocket") { host: String, port: Int, promise: Promise ->
      io.execute {
        try {
          val socket = Socket()
          socket.connect(InetSocketAddress(host, port), 10000)
          socket.tcpNoDelay = true
          val id = UUID.randomUUID().toString()
          connections[id] = socket
          promise.resolve(id)
        } catch (e: Throwable) {
          promise.reject("ConnectSocketFailed", e.message ?: "connect failed", e)
        }
      }
    }

    AsyncFunction("sendFile") { connectionId: String, path: String, promise: Promise ->
      io.execute {
        try {
          val socket = connections[connectionId]
            ?: throw CodedException("ConnectionNotFound", "Unknown connection $connectionId", null)
          val file = File(path)
          if (!file.exists()) throw CodedException("FileNotFound", "File does not exist", null)
          val total = file.length()
          val input = DataInputStream(BufferedInputStream(socket.getInputStream()))
          val output = DataOutputStream(BufferedOutputStream(socket.getOutputStream()))
          val offset = input.readLong()
          if (offset < 0 || offset > total) {
            throw CodedException("InvalidOffset", "Peer requested an invalid offset", null)
          }
          output.writeLong(total)
          output.flush()
          var sent = offset
          var lastEmit = offset
          FileInputStream(file).use { fis ->
            fis.channel.position(offset)
            val buffer = ByteArray(64 * 1024)
            while (sent < total) {
              val read = fis.read(buffer)
              if (read < 0) break
              output.write(buffer, 0, read)
              sent += read
              if (sent - lastEmit >= 256 * 1024 || sent == total) {
                lastEmit = sent
                sendEvent(
                  "onTransferProgress",
                  mapOf(
                    "connectionId" to connectionId,
                    "direction" to "send",
                    "bytes" to sent,
                    "total" to total
                  )
                )
              }
            }
          }
          output.flush()
          if (sent < total) {
            promise.reject("TransferInterrupted", "Connection closed after $sent of $total bytes", null)
          } else {
            promise.resolve(sent.toDouble())
          }
        } catch (e: Throwable) {
          promise.reject("SendFailed", e.message ?: "send failed", e)
        }
      }
    }

    AsyncFunction("receiveFile") { connectionId: String, path: String, expectedSize: Double, promise: Promise ->
      io.execute {
        try {
          val socket = connections[connectionId]
            ?: throw CodedException("ConnectionNotFound", "Unknown connection $connectionId", null)
          val file = File(path)
          file.parentFile?.mkdirs()
          var offset = if (file.exists()) file.length() else 0L
          val expected = expectedSize.toLong()
          if (offset > expected) {
            file.delete()
            offset = 0L
          }
          val output = DataOutputStream(BufferedOutputStream(socket.getOutputStream()))
          val input = DataInputStream(BufferedInputStream(socket.getInputStream()))
          output.writeLong(offset)
          output.flush()
          val total = input.readLong()
          if (total != expected) {
            throw CodedException("SizeMismatch", "Sender size $total does not match expected $expected", null)
          }
          var received = offset
          var lastEmit = offset
          FileOutputStream(file, true).use { fos ->
            val buffer = ByteArray(64 * 1024)
            while (received < total) {
              val remaining = total - received
              val want = minOf(buffer.size.toLong(), remaining).toInt()
              val read = input.read(buffer, 0, want)
              if (read < 0) break
              fos.write(buffer, 0, read)
              received += read
              if (received - lastEmit >= 256 * 1024 || received == total) {
                lastEmit = received
                sendEvent(
                  "onTransferProgress",
                  mapOf(
                    "connectionId" to connectionId,
                    "direction" to "receive",
                    "bytes" to received,
                    "total" to total
                  )
                )
              }
            }
            fos.flush()
          }
          if (received < total) {
            promise.reject("TransferInterrupted", "Connection closed after $received of $total bytes", null)
          } else {
            promise.resolve(received.toDouble())
          }
        } catch (e: Throwable) {
          promise.reject("ReceiveFailed", e.message ?: "receive failed", e)
        }
      }
    }

    AsyncFunction("closeConnection") { connectionId: String, promise: Promise ->
      val socket = connections.remove(connectionId)
      try {
        socket?.close()
      } catch (_: Exception) {
      }
      promise.resolve(true)
    }
  }
}
