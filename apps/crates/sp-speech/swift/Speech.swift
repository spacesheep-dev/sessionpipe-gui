// SPDX-License-Identifier: Apache-2.0
import AVFoundation
import Foundation
import Speech

private let EVENT_START: Int32 = 1
private let EVENT_RESULT_PARTIAL: Int32 = 2
private let EVENT_RESULT_FINAL: Int32 = 3
private let EVENT_ERROR: Int32 = 4
private let EVENT_END: Int32 = 5

public typealias SpeechCallback = @convention(c) (UInt64, Int32, UnsafePointer<UInt8>?, Int) -> Void

private final class SessionState {
  var callback: SpeechCallback?
  var activeRunId: UInt64 = 0
  var audioEngine: AVAudioEngine?
  var tapInstalled: Bool = false
  var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
  var recognitionTask: SFSpeechRecognitionTask?
  var stopping: Bool = false
  var finished: Bool = true
  var emittedAny: Bool = false
}

private let queue = DispatchQueue(label: "dev.spacesheep.sessionpipe.speech")
private let state = SessionState()

private func emit(_ runId: UInt64, _ kind: Int32, _ text: String? = nil) {
  guard let cb = state.callback else { return }
  guard let text = text, !text.isEmpty else {
    cb(runId, kind, nil, 0)
    return
  }
  let bytes = Array(text.utf8)
  bytes.withUnsafeBufferPointer { buf in
    cb(runId, kind, buf.baseAddress, buf.count)
  }
}

private func teardownAudio() {
  if let engine = state.audioEngine {
    if engine.isRunning {
      engine.stop()
    }
    if state.tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      state.tapInstalled = false
    }
    state.audioEngine = nil
  }
  #if os(iOS)
  try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  #endif
}

private func teardownSession(cancelTask: Bool) {
  teardownAudio()
  state.recognitionRequest?.endAudio()
  state.recognitionRequest = nil
  if cancelTask {
    state.recognitionTask?.cancel()
  }
  state.recognitionTask = nil
}

private func finishRun(_ runId: UInt64) {
  guard state.activeRunId == runId && !state.finished else { return }
  state.finished = true
  state.activeRunId = 0
  teardownSession(cancelTask: false)
  emit(runId, EVENT_END)
}

private func failRun(_ runId: UInt64, code: String) {
  guard state.activeRunId == runId && !state.finished else { return }
  state.finished = true
  state.activeRunId = 0
  teardownSession(cancelTask: true)
  emit(runId, EVENT_ERROR, code)
  emit(runId, EVENT_END)
}

private func requestSpeechPermission(_ completion: @escaping (Bool) -> Void) {
  switch SFSpeechRecognizer.authorizationStatus() {
  case .authorized:
    completion(true)
  case .denied, .restricted:
    completion(false)
  case .notDetermined:
    SFSpeechRecognizer.requestAuthorization { status in
      completion(status == .authorized)
    }
  @unknown default:
    completion(false)
  }
}

#if os(iOS)
private func requestMicPermission(_ completion: @escaping (Bool) -> Void) {
  switch AVAudioApplication.shared.recordPermission {
  case .granted:
    completion(true)
  case .denied:
    completion(false)
  case .undetermined:
    AVAudioApplication.requestRecordPermission { granted in
      completion(granted)
    }
  @unknown default:
    completion(false)
  }
}
#elseif os(macOS)
private func requestMicPermission(_ completion: @escaping (Bool) -> Void) {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized:
    completion(true)
  case .denied, .restricted:
    completion(false)
  case .notDetermined:
    AVCaptureDevice.requestAccess(for: .audio) { granted in
      completion(granted)
    }
  @unknown default:
    completion(false)
  }
}
#endif

private func mapError(_ error: Error, stopping: Bool, emittedAny: Bool) -> String? {
  let ns = error as NSError
  let desc = ns.localizedDescription.lowercased()

  if stopping && (emittedAny || ns.code == 216 || ns.code == 203 || ns.code == 301 || desc.contains("cancel")) {
    return nil
  }
  if ns.code == 1110 || desc.contains("no speech") {
    return "no-speech"
  }
  if ns.domain == NSURLErrorDomain
    || ns.code == 4
    || ns.code == 201
    || ns.code == 1101
    || ns.code == 1107
    || desc.contains("network")
    || desc.contains("internet")
    || desc.contains("siri")
  {
    return "network"
  }
  if ns.domain == NSOSStatusErrorDomain
    || ns.domain == AVFoundationErrorDomain
    || desc.contains("audio")
  {
    return "audio-capture"
  }
  return "unknown"
}

private func beginRecognition(runId: UInt64, lang: String?) {
  guard state.activeRunId == runId && !state.finished else { return }
  if state.stopping {
    finishRun(runId)
    return
  }

  let recognizer: SFSpeechRecognizer? = {
    if let lang = lang, let r = SFSpeechRecognizer(locale: Locale(identifier: lang)) {
      return r
    }
    return SFSpeechRecognizer()
  }()

  guard let recognizer = recognizer else {
    failRun(runId, code: "language-not-supported")
    return
  }
  guard recognizer.isAvailable else {
    failRun(runId, code: "network")
    return
  }

  #if os(iOS)
  do {
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.record, mode: .measurement, options: .duckOthers)
    try session.setActive(true, options: .notifyOthersOnDeactivation)
  } catch {
    failRun(runId, code: "audio-capture")
    return
  }
  #endif

  let engine = AVAudioEngine()
  let inputNode = engine.inputNode
  let format = inputNode.outputFormat(forBus: 0)
  guard format.sampleRate > 0 && format.channelCount > 0 else {
    failRun(runId, code: "audio-capture")
    return
  }

  let request = SFSpeechAudioBufferRecognitionRequest()
  request.shouldReportPartialResults = true

  state.audioEngine = engine
  state.recognitionRequest = request

  inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak request] buffer, _ in
    request?.append(buffer)
  }
  state.tapInstalled = true

  engine.prepare()
  do {
    try engine.start()
  } catch {
    failRun(runId, code: "audio-capture")
    return
  }

  emit(runId, EVENT_START)

  let task = recognizer.recognitionTask(with: request) { result, error in
    queue.async {
      guard state.activeRunId == runId && !state.finished else { return }
      if let result = result {
        let text = result.bestTranscription.formattedString
        state.emittedAny = true
        if result.isFinal {
          emit(runId, EVENT_RESULT_FINAL, text)
          finishRun(runId)
          return
        }
        emit(runId, EVENT_RESULT_PARTIAL, text)
      }
      if let error = error {
        if let code = mapError(error, stopping: state.stopping, emittedAny: state.emittedAny) {
          failRun(runId, code: code)
        } else {
          finishRun(runId)
        }
      }
    }
  }
  state.recognitionTask = task
}

private func startOnQueue(runId: UInt64, lang: String?) {
  if state.activeRunId != 0 {
    let prevId = state.activeRunId
    let wasFinished = state.finished
    state.finished = true
    state.activeRunId = 0
    teardownSession(cancelTask: true)
    if !wasFinished {
      emit(prevId, EVENT_END)
    }
  }

  state.activeRunId = runId
  state.stopping = false
  state.finished = false
  state.emittedAny = false

  requestSpeechPermission { speechGranted in
    queue.async {
      guard state.activeRunId == runId && !state.finished else { return }
      if !speechGranted {
        failRun(runId, code: "not-allowed")
        return
      }
      requestMicPermission { micGranted in
        queue.async {
          guard state.activeRunId == runId && !state.finished else { return }
          if !micGranted {
            failRun(runId, code: "not-allowed")
            return
          }
          beginRecognition(runId: runId, lang: lang)
        }
      }
    }
  }
}

@_cdecl("spspeech_register_callback")
public func spspeech_register_callback(_ cb: SpeechCallback) {
  queue.sync {
    state.callback = cb
  }
}

@_cdecl("spspeech_available")
public func spspeech_available() -> Int32 {
  if SFSpeechRecognizer() != nil || SFSpeechRecognizer(locale: Locale(identifier: "en-US")) != nil {
    return 1
  }
  return 0
}

@_cdecl("spspeech_start")
public func spspeech_start(_ runId: UInt64, _ lang: UnsafePointer<CChar>?) -> Int32 {
  let langStr: String? = lang.flatMap { ptr in
    let s = String(cString: ptr).trimmingCharacters(in: .whitespacesAndNewlines)
    return s.isEmpty ? nil : s
  }
  queue.async {
    startOnQueue(runId: runId, lang: langStr)
  }
  return 0
}

@_cdecl("spspeech_stop")
public func spspeech_stop(_ runId: UInt64) {
  queue.async {
    guard state.activeRunId == runId && !state.finished else { return }
    state.stopping = true
    if state.recognitionRequest == nil {
      finishRun(runId)
      return
    }
    teardownAudio()
    state.recognitionRequest?.endAudio()
  }
}

@_cdecl("spspeech_abort")
public func spspeech_abort(_ runId: UInt64) {
  queue.async {
    guard state.activeRunId == runId else { return }
    state.finished = true
    state.activeRunId = 0
    teardownSession(cancelTask: true)
  }
}
