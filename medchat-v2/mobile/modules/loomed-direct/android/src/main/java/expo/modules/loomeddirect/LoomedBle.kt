package expo.modules.loomeddirect

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.ParcelUuid
import android.util.Base64
import java.util.UUID

/**
 * BLE discovery and pairing transport. Carries only small pairing frames
 * (public keys + SAS confirmation) through one write/notify characteristic.
 */
class LoomedBleTransport(
  private val context: Context,
  private val emit: (String, Map<String, Any?>) -> Unit
) {
  companion object {
    val SERVICE_UUID: UUID = UUID.fromString("6c6f6f6d-2d62-6c65-0001-000000000001")
    val CHAR_UUID: UUID = UUID.fromString("6c6f6f6d-2d62-6c65-0002-000000000002")
    val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
  }

  private val manager = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
  private val adapter: BluetoothAdapter? get() = manager?.adapter
  private var scanning = false
  private var gattServer: BluetoothGattServer? = null
  private var peripheralChar: BluetoothGattCharacteristic? = null
  private var connectedCentral: BluetoothDevice? = null
  private var clientGatt: BluetoothGatt? = null
  private var clientChar: BluetoothGattCharacteristic? = null
  private var pendingConnectResolve: (() -> Unit)? = null
  private var pendingConnectReject: ((String, String) -> Unit)? = null

  fun isSupported(): Boolean =
    adapter != null && context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)

  fun requiredPermissions(): List<String> {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      return listOf(
        "android.permission.BLUETOOTH_SCAN",
        "android.permission.BLUETOOTH_CONNECT",
        "android.permission.BLUETOOTH_ADVERTISE"
      )
    }
    return listOf("android.permission.ACCESS_FINE_LOCATION")
  }

  fun hasPermissions(): Boolean =
    requiredPermissions().all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

  private fun encode(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)
  private fun decode(text: String): ByteArray = Base64.decode(text, Base64.DEFAULT)

  @SuppressLint("MissingPermission")
  fun startScan() {
    val a = adapter ?: throw IllegalStateException("BLE adapter unavailable")
    if (!a.isEnabled) throw IllegalStateException("Bluetooth is disabled")
    if (scanning) return
    val scanner = a.bluetoothLeScanner ?: throw IllegalStateException("BLE scanner unavailable")
    val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(SERVICE_UUID)).build()
    val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
    scanner.startScan(listOf(filter), settings, scanCallback)
    scanning = true
  }

  @SuppressLint("MissingPermission")
  fun stopScan() {
    if (!scanning) return
    scanning = false
    try {
      adapter?.bluetoothLeScanner?.stopScan(scanCallback)
    } catch (_: Exception) {
    }
  }

  private val scanCallback = object : ScanCallback() {
    @SuppressLint("MissingPermission")
    override fun onScanResult(callbackType: Int, result: ScanResult) {
      val device = result.device ?: return
      emit("onBlePeers", mapOf(
        "peers" to listOf(mapOf(
          "id" to device.address,
          "name" to (device.name ?: ""),
          "rssi" to result.rssi
        ))
      ))
    }

    override fun onScanFailed(errorCode: Int) {
      scanning = false
      emit("onBleError", mapOf("code" to "BLE_SCAN_FAILED", "message" to "scan error $errorCode"))
    }
  }

  @SuppressLint("MissingPermission")
  fun startAdvertising() {
    val a = adapter ?: throw IllegalStateException("BLE adapter unavailable")
    if (!a.isEnabled) throw IllegalStateException("Bluetooth is disabled")
    if (gattServer == null) {
      val server = manager?.openGattServer(context, serverCallback)
        ?: throw IllegalStateException("GATT server unavailable")
      val characteristic = BluetoothGattCharacteristic(
        CHAR_UUID,
        BluetoothGattCharacteristic.PROPERTY_WRITE or
          BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE or
          BluetoothGattCharacteristic.PROPERTY_NOTIFY,
        BluetoothGattCharacteristic.PERMISSION_WRITE
      )
      val descriptor = BluetoothGattDescriptor(
        CCCD_UUID,
        BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE
      )
      characteristic.addDescriptor(descriptor)
      val service = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
      service.addCharacteristic(characteristic)
      server.addService(service)
      gattServer = server
      peripheralChar = characteristic
    }
    val advertiser = a.bluetoothLeAdvertiser ?: throw IllegalStateException("BLE advertiser unavailable")
    val settings = AdvertiseSettings.Builder()
      .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
      .setConnectable(true)
      .setTimeout(0)
      .build()
    val data = AdvertiseData.Builder()
      .addServiceUuid(ParcelUuid(SERVICE_UUID))
      .setIncludeDeviceName(false)
      .build()
    advertiser.startAdvertising(settings, data, advertiseCallback)
  }

  @SuppressLint("MissingPermission")
  fun stopAdvertising() {
    try {
      adapter?.bluetoothLeAdvertiser?.stopAdvertising(advertiseCallback)
    } catch (_: Exception) {
    }
    try {
      connectedCentral?.let { central -> gattServer?.cancelConnection(central) }
    } catch (_: Exception) {
    }
    connectedCentral = null
  }

  private val advertiseCallback = object : AdvertiseCallback() {
    override fun onStartFailure(errorCode: Int) {
      emit("onBleError", mapOf("code" to "BLE_ADVERTISE_FAILED", "message" to "advertise error $errorCode"))
    }
  }

  private val serverCallback = object : BluetoothGattServerCallback() {
    @SuppressLint("MissingPermission")
    override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
      if (newState == BluetoothProfile.STATE_CONNECTED) {
        connectedCentral = device
      } else if (newState == BluetoothProfile.STATE_DISCONNECTED && connectedCentral?.address == device.address) {
        connectedCentral = null
      }
    }

    override fun onCharacteristicWriteRequest(
      device: BluetoothDevice,
      requestId: Int,
      characteristic: BluetoothGattCharacteristic,
      preparedWrite: Boolean,
      responseNeeded: Boolean,
      offset: Int,
      value: ByteArray
    ) {
      if (characteristic.uuid == CHAR_UUID) {
        emit("onBleMessage", mapOf("deviceId" to device.address, "data" to encode(value)))
      }
      if (responseNeeded) {
        gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
      }
    }

    @SuppressLint("MissingPermission")
    override fun onDescriptorWriteRequest(
      device: BluetoothDevice,
      requestId: Int,
      descriptor: BluetoothGattDescriptor,
      preparedWrite: Boolean,
      responseNeeded: Boolean,
      offset: Int,
      value: ByteArray
    ) {
      gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
    }
  }

  @SuppressLint("MissingPermission")
  fun connect(address: String, resolve: () -> Unit, reject: (String, String) -> Unit) {
    val a = adapter ?: run { reject("BleUnavailable", "BLE adapter unavailable"); return }
    if (!a.isEnabled) { reject("BleDisabled", "Bluetooth is disabled"); return }
    stopScan()
    disconnectClient()
    pendingConnectResolve = resolve
    pendingConnectReject = reject
    try {
      val device = a.getRemoteDevice(address)
      clientGatt = device.connectGatt(context, false, clientCallback)
    } catch (e: Exception) {
      pendingConnectResolve = null
      pendingConnectReject = null
      reject("BleConnectFailed", e.message ?: "connect failed")
    }
  }

  private fun failConnect(code: String, message: String) {
    val reject = pendingConnectReject
    pendingConnectResolve = null
    pendingConnectReject = null
    reject?.invoke(code, message)
  }

  @SuppressLint("MissingPermission")
  private fun finishConnect() {
    val resolve = pendingConnectResolve
    val deviceId = clientGatt?.device?.address
    pendingConnectResolve = null
    pendingConnectReject = null
    resolve?.invoke()
    if (deviceId != null) {
      emit("onBleConnected", mapOf("deviceId" to deviceId))
    }
  }

  @SuppressLint("MissingPermission")
  private fun disconnectClient() {
    try {
      clientGatt?.disconnect()
      clientGatt?.close()
    } catch (_: Exception) {
    }
    clientGatt = null
    clientChar = null
  }

  private val clientCallback = object : BluetoothGattCallback() {
    @SuppressLint("MissingPermission")
    override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
      if (status == BluetoothGatt.GATT_SUCCESS && newState == BluetoothProfile.STATE_CONNECTED) {
        gatt.discoverServices()
      } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
        failConnect("BleDisconnected", "BLE connection closed")
      } else if (status != BluetoothGatt.GATT_SUCCESS) {
        failConnect("BleConnectFailed", "GATT status $status")
      }
    }

    @SuppressLint("MissingPermission")
    override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
      if (status != BluetoothGatt.GATT_SUCCESS) {
        failConnect("BleConnectFailed", "service discovery failed: $status")
        return
      }
      val characteristic = gatt.getService(SERVICE_UUID)?.getCharacteristic(CHAR_UUID)
      if (characteristic == null) {
        failConnect("BleServiceMissing", "Loomed BLE characteristic not found")
        return
      }
      clientChar = characteristic
      gatt.setCharacteristicNotification(characteristic, true)
      val cccd = characteristic.getDescriptor(CCCD_UUID)
      if (cccd != null) {
        cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
        gatt.writeDescriptor(cccd)
      }
      finishConnect()
    }

    @Suppress("DEPRECATION")
    override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
      handleCharacteristicChanged(gatt, characteristic, characteristic.value)
    }

    override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, value: ByteArray) {
      handleCharacteristicChanged(gatt, characteristic, value)
    }

    private fun handleCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, value: ByteArray?) {
      if (characteristic.uuid == CHAR_UUID && value != null) {
        emit("onBleMessage", mapOf("deviceId" to gatt.device.address, "data" to encode(value)))
      }
    }
  }

  @SuppressLint("MissingPermission")
  @Suppress("DEPRECATION")
  fun send(deviceId: String, base64: String) {
    val bytes = decode(base64)
    if (connectedCentral?.address == deviceId) {
      val characteristic = peripheralChar ?: throw IllegalStateException("GATT server not ready")
      characteristic.value = bytes
      gattServer?.notifyCharacteristicChanged(connectedCentral, characteristic, false)
      return
    }
    val gatt = clientGatt ?: throw IllegalStateException("BLE client not connected")
    val characteristic = clientChar ?: throw IllegalStateException("BLE characteristic not ready")
    characteristic.value = bytes
    characteristic.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
    gatt.writeCharacteristic(characteristic)
  }

  @SuppressLint("MissingPermission")
  fun disconnect(deviceId: String? = null) {
    if (deviceId == null || connectedCentral?.address == deviceId) {
      try {
        connectedCentral?.let { gattServer?.cancelConnection(it) }
      } catch (_: Exception) {
      }
      connectedCentral = null
    }
    if (deviceId == null || clientGatt?.device?.address == deviceId) {
      disconnectClient()
    }
  }

  fun shutdown() {
    stopScan()
    stopAdvertising()
    disconnectClient()
    try {
      gattServer?.close()
    } catch (_: Exception) {
    }
    gattServer = null
  }
}
