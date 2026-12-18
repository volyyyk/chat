import ExpoModulesCore
import Foundation
import MultipeerConnectivity
import UIKit

/**
 * Прямой канал между устройствами без сервера на iOS.
 *
 * В iOS нет Wi-Fi Direct API; штатная платформенная альтернатива —
 * MultipeerConnectivity: обнаружение через Bonjour (`_loomed-xfer._tcp`) и
 * зашифрованная TLS-сессия (encryptionPreference: .required) поверх локальной
 * сети/Bluetooth peer-to-peer. `connectionId` здесь — displayName пира.
 *
 * Тот же возобновляемый протокол, что и в Android-модуле: принимающая сторона
 * шлёт 8 байт (big-endian) записанного размера, отправитель отвечает 8 байтами
 * полного размера и чанками по 64 КБ. Шифрование содержимого снимка и проверка
 * целостности выполняются в JS; MCSession дополнительно шифрует транспорт.
 */
public class LoomedDirectModule: Module {
  private let serviceType = "loomed-xfer"
  private let chunkSize = 64 * 1024

  private var peerID: MCPeerID?
  private var session: MCSession?
  private var advertiser: MCNearbyServiceAdvertiser?
  private var browser: MCNearbyServiceBrowser?
  private var foundPeers: [String: MCPeerID] = [:]
  private var connectedPeers: [String: MCPeerID] = [:]
  private var pendingInvitation: ((Bool, MCSession?) -> Void)?
  private var outgoing: [String: OutgoingSend] = [:]
  private var incoming: [String: IncomingReceive] = [:]
  private var pendingOffsets: [String: UInt64] = [:]
  private let lock = NSLock()
  private let sessionDelegate = SessionDelegate()
  private let advertiserDelegate = AdvertiserDelegate()
  private let browserDelegate = BrowserDelegate()
  private lazy var bleTransport: LoomedBleTransport = {
    LoomedBleTransport(emit: { [weak self] name, payload in
      self?.sendEvent(name, payload)
    })
  }()

  private final class OutgoingSend {
    let handle: FileHandle
    let total: UInt64
    var started = false
    var sent: UInt64 = 0
    let promise: Promise

    init(handle: FileHandle, total: UInt64, promise: Promise) {
      self.handle = handle
      self.total = total
      self.promise = promise
    }
  }

  private final class IncomingReceive {
    let url: URL
    let expected: UInt64
    var total: UInt64?
    var handle: FileHandle?
    var received: UInt64
    let promise: Promise

    init(url: URL, expected: UInt64, received: UInt64, promise: Promise) {
      self.url = url
      self.expected = expected
      self.received = received
      self.promise = promise
    }
  }

  private static func uint64Bytes(_ value: UInt64) -> Data {
    var bigEndian = value.bigEndian
    return Data(bytes: &bigEndian, count: MemoryLayout<UInt64>.size)
  }

  private static func parseOffset(_ data: Data) -> UInt64? {
    guard data.count == MemoryLayout<UInt64>.size else { return nil }
    var value: UInt64 = 0
    for byte in data {
      value = (value << 8) | UInt64(byte)
    }
    return value
  }

  private func emitError(_ code: String, _ message: String) {
    DispatchQueue.main.async {
      self.sendEvent("onError", ["code": code, "message": message])
    }
  }

  private func ensureSession() -> MCSession {
    if let existing = session {
      return existing
    }
    let id = peerID ?? MCPeerID(displayName: UIDevice.current.name)
    peerID = id
    let created = MCSession(peer: id, securityIdentity: nil, encryptionPreference: .required)
    sessionDelegate.module = self
    created.delegate = sessionDelegate
    session = created
    return created
  }

  public func definition() -> ModuleDefinition {
    Name("LoomedDirect")

    Events(
      "onPeers", "onConnection", "onInvitation", "onTransferProgress", "onError",
      "onBlePeers", "onBleMessage", "onBleConnected", "onBleError"
    )

    OnDestroy {
      self.bleTransport.stopScan()
      self.bleTransport.stopAdvertising()
      self.bleTransport.disconnect()
      self.browser?.stopBrowsingForPeers()
      self.advertiser?.stopAdvertisingPeer()
      self.session?.disconnect()
      self.browser = nil
      self.advertiser = nil
      self.session = nil
    }

    Function("isSupported") {
      true
    }

    Function("bleSupported") {
      self.bleTransport.isSupported()
    }

    Function("blePermissionsGranted") {
      true
    }

    AsyncFunction("bleStartScan") { (promise: Promise) in
      DispatchQueue.main.async {
        self.bleTransport.startScan()
        promise.resolve(true)
      }
    }

    AsyncFunction("bleStopScan") { (promise: Promise) in
      DispatchQueue.main.async {
        self.bleTransport.stopScan()
        promise.resolve(true)
      }
    }

    AsyncFunction("bleStartAdvertising") { (promise: Promise) in
      DispatchQueue.main.async {
        self.bleTransport.startAdvertising()
        promise.resolve(true)
      }
    }

    AsyncFunction("bleStopAdvertising") { (promise: Promise) in
      DispatchQueue.main.async {
        self.bleTransport.stopAdvertising()
        promise.resolve(true)
      }
    }

    AsyncFunction("bleConnect") { (deviceId: String, promise: Promise) in
      DispatchQueue.main.async {
        self.bleTransport.connect(deviceId: deviceId, resolve: {
          promise.resolve(true)
        }, reject: { (code: String, message: String) in
          promise.reject(code, message)
        })
      }
    }

    AsyncFunction("bleSend") { (deviceId: String, data: String, promise: Promise) in
      DispatchQueue.main.async {
        guard let bytes = Data(base64Encoded: data) else {
          promise.reject("BleSendFailed", "Invalid base64 payload")
          return
        }
        self.bleTransport.send(deviceId: deviceId, data: bytes)
        promise.resolve(true)
      }
    }

    AsyncFunction("bleDisconnect") { (promise: Promise) in
      DispatchQueue.main.async {
        self.bleTransport.disconnect()
        promise.resolve(true)
      }
    }

    AsyncFunction("startDiscovery") { (promise: Promise) in
      self.lock.lock()
      _ = self.ensureSession()
      let id = self.peerID!
      self.lock.unlock()
      self.browser?.stopBrowsingForPeers()
      self.advertiser?.stopAdvertisingPeer()
      let adv = MCNearbyServiceAdvertiser(peer: id, discoveryInfo: nil, serviceType: self.serviceType)
      self.advertiserDelegate.module = self
      adv.delegate = self.advertiserDelegate
      let brw = MCNearbyServiceBrowser(peer: id, serviceType: self.serviceType)
      self.browserDelegate.module = self
      brw.delegate = self.browserDelegate
      self.advertiser = adv
      self.browser = brw
      adv.startAdvertisingPeer()
      brw.startBrowsingForPeers()
      promise.resolve(true)
    }

    AsyncFunction("stopDiscovery") { (promise: Promise) in
      self.browser?.stopBrowsingForPeers()
      self.advertiser?.stopAdvertisingPeer()
      self.browser = nil
      self.advertiser = nil
      promise.resolve(true)
    }

    AsyncFunction("invite") { (peerName: String, promise: Promise) in
      self.lock.lock()
      let target = self.foundPeers[peerName]
      self.lock.unlock()
      guard let peer = target else {
        throw DirectError("PeerNotFound", "Peer is not in the discovery list")
      }
      let s = self.ensureSession()
      self.browser?.invitePeer(peer, to: s, withContext: nil, timeout: 30)
      promise.resolve(true)
    }

    Function("respondInvitation") { (accept: Bool) in
      self.lock.lock()
      let handler = self.pendingInvitation
      self.pendingInvitation = nil
      let s = self.session
      self.lock.unlock()
      DispatchQueue.main.async {
        handler?(accept, s)
      }
    }

    AsyncFunction("disconnect") { (promise: Promise) in
      self.session?.disconnect()
      self.lock.lock()
      self.connectedPeers.removeAll()
      self.outgoing.removeAll()
      self.incoming.removeAll()
      self.pendingOffsets.removeAll()
      self.lock.unlock()
      promise.resolve(true)
    }

    AsyncFunction("sendFile") { (connectionId: String, path: String, promise: Promise) in
      self.lock.lock()
      guard let peer = self.connectedPeers[connectionId] else {
        self.lock.unlock()
        throw DirectError("ConnectionNotFound", "Peer is not connected")
      }
      guard let handle = FileHandle(forReadingAtPath: path) else {
        self.lock.unlock()
        throw DirectError("FileNotFound", "File does not exist")
      }
      let total = handle.seekToEndOfFile()
      let state = OutgoingSend(handle: handle, total: total, promise: promise)
      self.outgoing[connectionId] = state
      let earlyOffset = self.pendingOffsets.removeValue(forKey: connectionId)
      if let offset = earlyOffset, offset <= total {
        state.started = true
        self.lock.unlock()
        self.startSending(state, peer: peer, connectionId: connectionId, from: offset)
      } else {
        if earlyOffset != nil {
          self.outgoing.removeValue(forKey: connectionId)
          self.lock.unlock()
          promise.reject("InvalidOffset", "Peer requested an invalid offset")
          return
        }
        self.lock.unlock()
      }
    }

    AsyncFunction("receiveFile") { (connectionId: String, path: String, expectedSize: Double, promise: Promise) in
      self.lock.lock()
      guard let peer = self.connectedPeers[connectionId], let s = self.session else {
        self.lock.unlock()
        throw DirectError("ConnectionNotFound", "Peer is not connected")
      }
      self.lock.unlock()
      let url = URL(fileURLWithPath: path)
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      var offset: UInt64 = 0
      if let attrs = try? FileManager.default.attributesOfItem(atPath: path), let size = attrs[.size] as? NSNumber {
        offset = size.uint64Value
      }
      let expected = UInt64(max(0, expectedSize))
      if offset > expected {
        try? FileManager.default.removeItem(at: url)
        offset = 0
      }
      let state = IncomingReceive(url: url, expected: expected, received: offset, promise: promise)
      self.lock.lock()
      self.incoming[connectionId] = state
      self.lock.unlock()
      do {
        try s.send(LoomedDirectModule.uint64Bytes(offset), toPeers: [peer], with: .reliable)
      } catch {
        self.lock.lock()
        self.incoming.removeValue(forKey: connectionId)
        self.lock.unlock()
        promise.reject("ReceiveFailed", error.localizedDescription)
      }
    }

    AsyncFunction("closeConnection") { (connectionId: String, promise: Promise) in
      self.lock.lock()
      self.outgoing.removeValue(forKey: connectionId)?.handle.closeFile()
      self.incoming.removeValue(forKey: connectionId)?.handle?.closeFile()
      self.lock.unlock()
      promise.resolve(true)
    }
  }

  // MARK: - transport

  private func startSending(_ state: OutgoingSend, peer: MCPeerID, connectionId: String, from offset: UInt64) {
    guard let s = session else {
      state.promise.reject("SendFailed", "Session is not available")
      return
    }
    do {
      try s.send(LoomedDirectModule.uint64Bytes(state.total), toPeers: [peer], with: .reliable)
    } catch {
      state.promise.reject("SendFailed", error.localizedDescription)
      return
    }
    state.sent = offset
    DispatchQueue.global(qos: .utility).async {
      state.handle.seek(toFileOffset: offset)
      let total = state.total
      var lastEmit = offset
      while state.sent < total {
        let chunk = state.handle.readData(ofLength: self.chunkSize)
        if chunk.isEmpty {
          break
        }
        do {
          try s.send(chunk, toPeers: [peer], with: .reliable)
        } catch {
          state.promise.reject("SendFailed", error.localizedDescription)
          return
        }
        state.sent += UInt64(chunk.count)
        if state.sent - lastEmit >= 256 * 1024 || state.sent == total {
          lastEmit = state.sent
          DispatchQueue.main.async {
            self.sendEvent("onTransferProgress", [
              "connectionId": connectionId,
              "direction": "send",
              "bytes": Double(state.sent),
              "total": Double(total),
            ])
          }
        }
      }
      state.handle.closeFile()
      if state.sent < total {
        state.promise.reject("TransferInterrupted", "Could not send \(state.sent) of \(total) bytes")
      } else {
        state.promise.resolve(Double(state.sent))
      }
    }
  }

  // MARK: - delegate handlers

  func handleSessionState(_ peerID: MCPeerID, _ state: MCSessionState) {
    let name = peerID.displayName
    lock.lock()
    switch state {
    case .connected:
      connectedPeers[name] = peerID
    case .notConnected:
      connectedPeers.removeValue(forKey: name)
    case .connecting:
      break
    @unknown default:
      break
    }
    lock.unlock()
    let label: String
    switch state {
    case .connected:
      label = "connected"
    case .notConnected:
      label = "disconnected"
    case .connecting:
      label = "connecting"
    @unknown default:
      label = "unknown"
    }
    DispatchQueue.main.async {
      self.sendEvent("onConnection", ["peer": name, "state": label])
    }
  }

  func handleReceivedData(_ data: Data, from peerID: MCPeerID) {
    let name = peerID.displayName
    lock.lock()
    if outgoing[name] == nil, incoming[name] == nil, let pending = LoomedDirectModule.parseOffset(data) {
      pendingOffsets[name] = pending
      lock.unlock()
      return
    }
    if let out = outgoing[name], !out.started {
      guard let offset = LoomedDirectModule.parseOffset(data) else {
        lock.unlock()
        return
      }
      out.started = true
      if offset > out.total {
        let promise = out.promise
        outgoing.removeValue(forKey: name)
        lock.unlock()
        promise.reject("InvalidOffset", "Peer requested an invalid offset")
        return
      }
      lock.unlock()
      startSending(out, peer: peerID, connectionId: name, from: offset)
      return
    }
    if let inc = incoming[name] {
      if inc.total == nil {
        guard let total = LoomedDirectModule.parseOffset(data) else {
          lock.unlock()
          return
        }
        guard total == inc.expected else {
          let promise = inc.promise
          incoming.removeValue(forKey: name)
          lock.unlock()
          promise.reject("SizeMismatch", "Sender size does not match expected size")
          return
        }
        inc.total = total
        if !FileManager.default.fileExists(atPath: inc.url.path) {
          FileManager.default.createFile(atPath: inc.url.path, contents: nil)
        }
        guard let handle = try? FileHandle(forWritingTo: inc.url) else {
          let promise = inc.promise
          incoming.removeValue(forKey: name)
          lock.unlock()
          promise.reject("ReceiveFailed", "Cannot open destination file")
          return
        }
        handle.seekToEndOfFile()
        inc.handle = handle
        lock.unlock()
        return
      }
      inc.handle?.write(data)
      inc.received += UInt64(data.count)
      let total = inc.total ?? 0
      let received = inc.received
      if received >= total {
        inc.handle?.closeFile()
        incoming.removeValue(forKey: name)
        lock.unlock()
        DispatchQueue.main.async {
          self.sendEvent("onTransferProgress", [
            "connectionId": name,
            "direction": "receive",
            "bytes": Double(received),
            "total": Double(total),
          ])
        }
        inc.promise.resolve(Double(received))
      } else {
        lock.unlock()
        if received % (256 * 1024) < UInt64(data.count) {
          DispatchQueue.main.async {
            self.sendEvent("onTransferProgress", [
              "connectionId": name,
              "direction": "receive",
              "bytes": Double(received),
              "total": Double(total),
            ])
          }
        }
      }
      return
    }
    lock.unlock()
  }

  func handleInvitation(from peerID: MCPeerID, handler: @escaping (Bool, MCSession?) -> Void) {
    lock.lock()
    pendingInvitation = handler
    lock.unlock()
    DispatchQueue.main.async {
      self.sendEvent("onInvitation", ["peer": peerID.displayName, "name": peerID.displayName])
    }
  }

  func handleAdvertisingError(_ error: Error) {
    emitError("AdvertisingFailed", error.localizedDescription)
  }

  func handleFoundPeer(_ peerID: MCPeerID) {
    lock.lock()
    foundPeers[peerID.displayName] = peerID
    let names = foundPeers.keys.sorted()
    lock.unlock()
    DispatchQueue.main.async {
      self.sendEvent("onPeers", ["peers": names.map { ["id": $0, "name": $0] }])
    }
  }

  func handleLostPeer(_ peerID: MCPeerID) {
    lock.lock()
    foundPeers.removeValue(forKey: peerID.displayName)
    let names = foundPeers.keys.sorted()
    lock.unlock()
    DispatchQueue.main.async {
      self.sendEvent("onPeers", ["peers": names.map { ["id": $0, "name": $0] }])
    }
  }

  func handleBrowsingError(_ error: Error) {
    emitError("BrowsingFailed", error.localizedDescription)
  }
}

// BLE transport lives in LoomedBle.swift.

private final class SessionDelegate: NSObject, MCSessionDelegate {
  weak var module: LoomedDirectModule?

  func session(_ session: MCSession, peer peerID: MCPeerID, didChange state: MCSessionState) {
    module?.handleSessionState(peerID, state)
  }

  func session(_ session: MCSession, didReceive data: Data, fromPeer peerID: MCPeerID) {
    module?.handleReceivedData(data, from: peerID)
  }

  func session(_ session: MCSession, didReceive stream: InputStream, withName streamName: String, fromPeer peerID: MCPeerID) {
  }

  func session(
    _ session: MCSession,
    didStartReceivingResourceWithName resourceName: String,
    fromPeer peerID: MCPeerID,
    with progress: Progress
  ) {
  }

  func session(
    _ session: MCSession,
    didFinishReceivingResourceWithName resourceName: String,
    fromPeer peerID: MCPeerID,
    at localURL: URL?,
    withError error: Error?
  ) {
  }
}

private final class AdvertiserDelegate: NSObject, MCNearbyServiceAdvertiserDelegate {
  weak var module: LoomedDirectModule?

  func advertiser(
    _ advertiser: MCNearbyServiceAdvertiser,
    didReceiveInvitationFromPeer peerID: MCPeerID,
    withContext context: Data?,
    invitationHandler: @escaping (Bool, MCSession?) -> Void
  ) {
    module?.handleInvitation(from: peerID, handler: invitationHandler)
  }

  func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didNotStartAdvertisingPeer error: Error) {
    module?.handleAdvertisingError(error)
  }
}

private final class BrowserDelegate: NSObject, MCNearbyServiceBrowserDelegate {
  weak var module: LoomedDirectModule?

  func browser(_ browser: MCNearbyServiceBrowser, foundPeer peerID: MCPeerID, withDiscoveryInfo info: [String: String]?) {
    module?.handleFoundPeer(peerID)
  }

  func browser(_ browser: MCNearbyServiceBrowser, lostPeer peerID: MCPeerID) {
    module?.handleLostPeer(peerID)
  }

  func browser(_ browser: MCNearbyServiceBrowser, didNotStartBrowsingForPeers error: Error) {
    module?.handleBrowsingError(error)
  }
}

final class DirectError: Exception {
  init(_ code: String, _ message: String) {
    super.init(name: "LoomedDirectError", description: message, code: code)
  }
}
