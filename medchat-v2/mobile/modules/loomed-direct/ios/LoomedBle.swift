import CoreBluetooth
import Foundation

/**
 * CoreBluetooth BLE discovery + pairing transport.
 * iOS has no classic Bluetooth discovery; only BLE central/peripheral roles.
 * Carries small pairing frames over one write/notify characteristic.
 */
final class LoomedBleTransport: NSObject, CBCentralManagerDelegate, CBPeripheralManagerDelegate, CBPeripheralDelegate {
  static let serviceUUID = CBUUID(string: "6c6f6f6d-2d62-6c65-0001-000000000001")
  static let charUUID = CBUUID(string: "6c6f6f6d-2d62-6c65-0002-000000000002")

  private let emit: (String, [String: Any]) -> Void
  private var central: CBCentralManager?
  private var peripheralManager: CBPeripheralManager?
  private var peripherals: [String: CBPeripheral] = [:]
  private var connected: [String: CBPeripheral] = [:]
  private var chars: [String: CBCharacteristic] = [:]
  private var peerChar: CBMutableCharacteristic?
  private var subscribed: [CBCentral] = []
  private var wantScan = false
  private var wantAdvertise = false
  private var pendingResolve: (() -> Void)?
  private var pendingReject: ((String, String) -> Void)?

  init(emit: @escaping (String, [String: Any]) -> Void) {
    self.emit = emit
    super.init()
    central = CBCentralManager(delegate: self, queue: .main)
    peripheralManager = CBPeripheralManager(delegate: self, queue: .main)
  }

  func isSupported() -> Bool {
    return true
  }

  func startScan() {
    wantScan = true
    guard let manager = central else { return }
    if manager.state == .poweredOn {
      manager.scanForPeripherals(withServices: [LoomedBleTransport.serviceUUID], options: nil)
    } else if manager.state == .unauthorized || manager.state == .unsupported {
      emit("onBleError", ["code": "BLE_UNAVAILABLE", "message": "Bluetooth is not available"])
    }
  }

  func stopScan() {
    wantScan = false
    central?.stopScan()
  }

  private func ensurePeripheralService() {
    guard let manager = peripheralManager else { return }
    if peerChar == nil {
      let characteristic = CBMutableCharacteristic(
        type: LoomedBleTransport.charUUID,
        properties: [.write, .writeWithoutResponse, .notify],
        value: nil,
        permissions: [.writeable]
      )
      peerChar = characteristic
      let service = CBMutableService(type: LoomedBleTransport.serviceUUID, primary: true)
      service.characteristics = [characteristic]
      manager.add(service)
    }
  }

  func startAdvertising() {
    wantAdvertise = true
    guard let manager = peripheralManager else { return }
    if manager.state == .poweredOn {
      if peerChar != nil {
        manager.stopAdvertising()
        manager.startAdvertising([
          CBAdvertisementDataServiceUUIDsKey: [LoomedBleTransport.serviceUUID],
          CBAdvertisementDataLocalNameKey: "Loomed"
        ])
      } else {
        ensurePeripheralService()
      }
    } else if manager.state == .unauthorized || manager.state == .unsupported {
      emit("onBleError", ["code": "BLE_UNAVAILABLE", "message": "Bluetooth is not available"])
    }
  }

  func stopAdvertising() {
    wantAdvertise = false
    peripheralManager?.stopAdvertising()
    subscribed.removeAll()
  }

  func connect(deviceId: String, resolve: @escaping () -> Void, reject: @escaping (String, String) -> Void) {
    guard let target = peripherals[deviceId] else {
      reject("PeerNotFound", "Device is not in the discovery list")
      return
    }
    guard let manager = central, manager.state == .poweredOn else {
      reject("BleUnavailable", "Bluetooth is not powered on")
      return
    }
    pendingResolve = resolve
    pendingReject = reject
    connected[deviceId] = target
    manager.connect(target, options: nil)
  }

  private func finishConnect(_ peripheral: CBPeripheral) {
    let resolve = pendingResolve
    pendingResolve = nil
    pendingReject = nil
    resolve?()
    emit("onBleConnected", ["deviceId": peripheral.identifier.uuidString])
  }

  private func failConnect(_ code: String, _ message: String) {
    let reject = pendingReject
    pendingResolve = nil
    pendingReject = nil
    reject?(code, message)
  }

  func send(deviceId: String, data: Data) {
    if let target = subscribed.first(where: { $0.identifier.uuidString == deviceId }), let characteristic = peerChar {
      _ = peripheralManager?.updateValue(data, for: characteristic, onSubscribedCentrals: [target])
      return
    }
    if let peripheral = connected[deviceId] ?? peripherals[deviceId], let characteristic = chars[deviceId] {
      peripheral.writeValue(data, for: characteristic, type: .withResponse)
    }
  }

  func disconnect() {
    for (_, peripheral) in connected {
      central?.cancelPeripheralConnection(peripheral)
    }
    connected.removeAll()
    chars.removeAll()
    if !subscribed.isEmpty {
      // CBPeripheralManager has no explicit disconnect; removing the service ends subscriptions.
      wantAdvertise = false
      peripheralManager?.stopAdvertising()
      peripheralManager?.removeAllServices()
      peerChar = nil
    }
    subscribed.removeAll()
    pendingResolve = nil
    pendingReject = nil
  }

  // MARK: - CBCentralManagerDelegate

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    if central.state == .poweredOn && wantScan {
      central.scanForPeripherals(withServices: [LoomedBleTransport.serviceUUID], options: nil)
    }
  }

  func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
    let id = peripheral.identifier.uuidString
    peripherals[id] = peripheral
    emit("onBlePeers", [
      "peers": [[
        "id": id,
        "name": peripheral.name ?? "",
        "rssi": RSSI.intValue
      ]]
    ])
  }

  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    peripheral.delegate = self
    connected[peripheral.identifier.uuidString] = peripheral
    peripheral.discoverServices([LoomedBleTransport.serviceUUID])
  }

  func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
    connected.removeValue(forKey: peripheral.identifier.uuidString)
    failConnect("BleConnectFailed", error?.localizedDescription ?? "BLE connect failed")
  }

  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    let id = peripheral.identifier.uuidString
    connected.removeValue(forKey: id)
    chars.removeValue(forKey: id)
    emit("onBleError", ["code": "BLE_DISCONNECTED", "message": error?.localizedDescription ?? "BLE connection closed"])
  }

  // MARK: - CBPeripheralDelegate

  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    guard error == nil else {
      failConnect("BleConnectFailed", error?.localizedDescription ?? "service discovery failed")
      return
    }
    for service in peripheral.services ?? [] where service.uuid == LoomedBleTransport.serviceUUID {
      peripheral.discoverCharacteristics([LoomedBleTransport.charUUID], for: service)
    }
  }

  func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
    guard error == nil else {
      failConnect("BleConnectFailed", error?.localizedDescription ?? "characteristic discovery failed")
      return
    }
    let id = peripheral.identifier.uuidString
    for characteristic in service.characteristics ?? [] where characteristic.uuid == LoomedBleTransport.charUUID {
      chars[id] = characteristic
      peripheral.setNotifyValue(true, for: characteristic)
    }
    if chars[id] != nil {
      finishConnect(peripheral)
    } else {
      failConnect("BleServiceMissing", "Loomed BLE characteristic not found")
    }
  }

  func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
    guard error == nil, characteristic.uuid == LoomedBleTransport.charUUID, let value = characteristic.value else { return }
    emit("onBleMessage", [
      "deviceId": peripheral.identifier.uuidString,
      "data": value.base64EncodedString()
    ])
  }

  // MARK: - CBPeripheralManagerDelegate

  func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
    if peripheral.state == .poweredOn && wantAdvertise {
      if peerChar != nil {
        peripheral.stopAdvertising()
        peripheral.startAdvertising([
          CBAdvertisementDataServiceUUIDsKey: [LoomedBleTransport.serviceUUID],
          CBAdvertisementDataLocalNameKey: "Loomed"
        ])
      } else {
        ensurePeripheralService()
      }
    }
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
    guard error == nil, wantAdvertise else { return }
    peripheral.startAdvertising([
      CBAdvertisementDataServiceUUIDsKey: [LoomedBleTransport.serviceUUID],
      CBAdvertisementDataLocalNameKey: "Loomed"
    ])
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
    for request in requests {
      if request.characteristic.uuid == LoomedBleTransport.charUUID, let value = request.value {
        emit("onBleMessage", [
          "deviceId": request.central.identifier.uuidString,
          "data": value.base64EncodedString()
        ])
      }
      peripheral.respond(to: request, withResult: .success)
    }
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didSubscribeTo characteristic: CBCharacteristic) {
    if !subscribed.contains(where: { $0.identifier == central.identifier }) {
      subscribed.append(central)
    }
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didUnsubscribeFrom characteristic: CBCharacteristic) {
    subscribed.removeAll { $0.identifier == central.identifier }
  }
}
