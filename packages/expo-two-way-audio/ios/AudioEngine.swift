import AVFoundation
import Foundation

class AudioEngine {
    private var avAudioEngine = AVAudioEngine()
    private var speechPlayer = AVAudioPlayerNode()
    private var engineConfigChangeObserver: Any?
    private var sessionInterruptionObserver: Any?
    private var mediaServicesResetObserver: Any?
    
    public private(set) var voiceIOFormat: AVAudioFormat
    public private(set) var isRecording = false
    public private(set) var isSessionActive = false
    private var mixesWithOtherAudio = true
    private var tapsInstalled = false
    // Only the microphone tap uses this streaming converter.
    private var inputConverter: AVAudioConverter?
    private var resumeCaptureAfterInterruption = false
    // Expo calls arrive on the JS thread. Route and interruption notifications arrive on main.
    private let sessionLock = NSRecursiveLock()
    
    public var onMicDataCallback: ((Data) -> Void)?
    public var onInputVolumeCallback: ((Float) -> Void)?
    public var onOutputVolumeCallback: ((Float) -> Void)?
    public var onAudioInterruptionCallback: ((String) -> Void)?
    
    private var inputLevelTimer: Timer?
    private var outputLevelTimer: Timer?
    
    private var inputBuffer = [Float](repeating: 0, count: 2048)
    private var outputBuffer = [Float](repeating: 0, count: 2048)
    private var inputBufferIndex = 0
    private var outputBufferIndex = 0
    
    private var hasFirstInputBeenDiscarded = false
    private var discardRecording = false
    private var discardFirstInputMillis = 2000

    /// Buffers scheduled on `speechPlayer` that have not finished rendering yet.
    ///
    /// `AVAudioPlayerNode.isPlaying` cannot answer "is audio still in flight": it stays true from
    /// `play()` until an explicit `stop()`/`pause()`, and draining every scheduled buffer does not
    /// clear it. Using it as the release guard meant the session was never handed back after the
    /// first spoken response. Decremented from the scheduling completion handler, which runs on an
    /// AVAudioEngine-internal thread, so all access goes through `playbackCountLock`.
    private var pendingPlaybackBuffers = 0
    private let playbackCountLock = NSLock()

    private var hasPendingPlayback: Bool {
        playbackCountLock.lock()
        defer { playbackCountLock.unlock() }
        return pendingPlaybackBuffers > 0
    }
    
    enum AudioEngineError: Error {
        case audioFormatError
    }
    
    init() throws {
        avAudioEngine.attach(speechPlayer)
        
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1) else {
            throw AudioEngineError.audioFormatError
        }
        voiceIOFormat = format
        print("Voice IO format: \(String(describing: voiceIOFormat))")
        
        engineConfigChangeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: avAudioEngine,
            queue: nil) { [weak self] _ in
                // Return to Core Audio before restarting or reconfiguring its graph.
                DispatchQueue.main.async { [weak self] in self?.checkEngineIsRunning() }
            }
        sessionInterruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: nil) { [weak self] notification in
                DispatchQueue.main.async { [weak self] in self?.handleAudioSessionInterruption(notification) }
            }
        mediaServicesResetObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: nil) { [weak self] _ in
                DispatchQueue.main.async { [weak self] in self?.handleMediaServicesWereReset() }
            }
    }
    
    deinit {
        if let observer = engineConfigChangeObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = sessionInterruptionObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = mediaServicesResetObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }
    
    private func activateAudioSessionIfNeeded(mixWithOthers: Bool) -> Bool {
        if isSessionActive && mixesWithOtherAudio == mixWithOthers && avAudioEngine.isRunning {
            return true
        }
        let session = AVAudioSession.sharedInstance()
        // A voice-processing I/O unit implicitly puts iOS into voiceChat mode, even
        // if the app explicitly requests the default mode. Switch units while stopped.
        avAudioEngine.stop()
        do {
            if mixWithOthers && !mixesWithOtherAudio && avAudioEngine.inputNode.isVoiceProcessingEnabled {
                try avAudioEngine.inputNode.setVoiceProcessingEnabled(false)
            }
            let options: AVAudioSession.CategoryOptions = mixWithOthers
                ? [.defaultToSpeaker, .mixWithOthers, .allowBluetoothA2DP]
                : [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
            try session.setCategory(.playAndRecord,
                                    mode: mixWithOthers ? .default : .voiceChat,
                                    options: options)
            #if os(iOS)
            if #available(iOS 18.2, *), mixWithOthers, session.isEchoCancelledInputAvailable {
                // This input preference preserves the normal built-in speaker tuning.
                do {
                    try session.setPrefersEchoCancelledInput(true)
                } catch {
                    print("Echo-cancelled input unavailable: \(error)")
                }
            }
            #endif
            try session.setActive(true)
            isSessionActive = true
            mixesWithOtherAudio = mixWithOthers
            let input = avAudioEngine.inputNode
            if !mixWithOthers {
                if !input.isVoiceProcessingEnabled {
                    try input.setVoiceProcessingEnabled(true)
                }
                input.isVoiceProcessingInputMuted = !isRecording
            }
            if !tapsInstalled {
                let hardwareFormat = input.inputFormat(forBus: 0)
                guard hardwareFormat.sampleRate > 0, hardwareFormat.channelCount > 0 else {
                    throw AudioEngineError.audioFormatError
                }
                installTaps()
            }
            try avAudioEngine.start()
            let outputs = session.currentRoute.outputs.map { $0.portType.rawValue }
            let mixing = session.categoryOptions.contains(.mixWithOthers)
            print("Paseo audio: mode=\(session.mode.rawValue) mix=\(mixing) output=\(outputs) rate=\(session.sampleRate)")
            return true
        } catch {
            print("Could not start audio session: \(error)")
            isRecording = false
            speechPlayer.stop()
            resetPendingPlayback()
            deactivateSession()
            return false
        }
    }

    /// Release the voice route so headphones can return to music quality. The ambient
    /// category also keeps foreground reactivation from interrupting another app.
    func releaseAudioSession() {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        // The native engine is a singleton shared by every JS-side engine wrapper, so it is the
        // only layer that knows whether *anything* is still using the session. Never release
        // while capture or playback is live — the JS callers each only see their own queue.
        guard isSessionActive, !isRecording, !hasPendingPlayback else { return }
        deactivateSession()
    }

    private func deactivateSession() {
        avAudioEngine.pause()

        let session = AVAudioSession.sharedInstance()
        if isSessionActive {
            do {
                try session.setActive(false, options: [.notifyOthersOnDeactivation])
            } catch {
                print("Could not deactivate the audio session: \(error.localizedDescription)")
            }
        }
        do {
            try session.setCategory(.ambient, options: [.mixWithOthers])
        } catch {
            print("Could not reset the audio category: \(error.localizedDescription)")
        }

        isSessionActive = false
    }

    private func installTaps() {
        let input = avAudioEngine.inputNode
        // Leave the main mixer connected at the system's playback format. Only
        // Paseo's speech player and the PCM we send to the daemon use 16 kHz mono.
        avAudioEngine.connect(speechPlayer, to: avAudioEngine.mainMixerNode, format: voiceIOFormat)

        inputConverter = nil
        input.installTap(onBus: 0, bufferSize: 2048, format: nil) { [weak self] buffer, _ in
            guard let self = self, self.isRecording, !self.discardRecording,
                  let pcm = self.voiceBuffer(from: buffer) else { return }
            self.processMicrophoneBuffer(pcm)
            self.updateInputVolume()
        }
        
        speechPlayer.installTap(onBus: 0, bufferSize: 2048, format: voiceIOFormat) { [weak self] buffer, _ in
            self?.processOutputBuffer(buffer)
            self?.updateOutputVolume()
        }
        
        tapsInstalled = true
    }

    private func voiceBuffer(from input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        if input.format == voiceIOFormat { return input }
        if inputConverter?.inputFormat != input.format {
            inputConverter = AVAudioConverter(from: input.format, to: voiceIOFormat)
        }
        let frames = ceil(Double(input.frameLength) * voiceIOFormat.sampleRate / input.format.sampleRate)
        guard let converter = inputConverter, frames > 0,
              let pcm = AVAudioPCMBuffer(pcmFormat: voiceIOFormat,
                                         frameCapacity: AVAudioFrameCount(frames)) else { return nil }
        var supplied = false
        let status = converter.convert(to: pcm, error: nil) { _, inputStatus in
            if supplied {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        return status != .error && pcm.frameLength > 0 ? pcm : nil
    }
    
    func processMicrophoneBuffer(_ buffer: AVAudioPCMBuffer) {
        guard let channelData = buffer.floatChannelData?[0] else {
            print("Error: Could not access channel data")
            return
        }
        
        let frameCount = Int(buffer.frameLength)
        var int16Samples = [Int16](repeating: 0, count: frameCount)
        
        // Convert float samples to Int16 and update input buffer for volume calculation
        for i in 0..<frameCount {
            let floatSample = max(-1.0, min(1.0, channelData[i]))
            int16Samples[i] = Int16(floatSample * Float(Int16.max))
            
            inputBuffer[inputBufferIndex] = floatSample
            inputBufferIndex = (inputBufferIndex + 1) % inputBuffer.count
        }
        
        // Create Data object from Int16 samples
        let data = Data(bytes: int16Samples, count: frameCount * MemoryLayout<Int16>.size)
        
        // Send the data to the callback
        onMicDataCallback?(data)
    }
    
    func processOutputBuffer(_ buffer: AVAudioPCMBuffer) {
        guard let channelData = buffer.floatChannelData?[0] else {
            print("Error: Could not access channel data")
            return
        }
        
        let frameCount = Int(buffer.frameLength)
        
        // Update output buffer for volume calculation
        for i in 0..<frameCount {
            let floatSample = max(-1.0, min(1.0, channelData[i]))
            outputBuffer[outputBufferIndex] = floatSample
            outputBufferIndex = (outputBufferIndex + 1) % outputBuffer.count
        }
    }
    
    func playPCMData(_ pcmData: Data) {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        guard activateAudioSessionIfNeeded(mixWithOthers: isRecording && mixesWithOtherAudio) else { return }

        // The voice-processing unit needs a short interval to adapt to its first playback.
        if avAudioEngine.inputNode.isVoiceProcessingEnabled && !hasFirstInputBeenDiscarded {
            self.hasFirstInputBeenDiscarded = true
            self.discardRecording = true
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(discardFirstInputMillis)) {
                self.discardRecording = false
            }
        }
        
        guard let buffer = createBuffer(from: pcmData) else {
            print("Failed to create audio buffer")
            return
        }
        playbackCountLock.lock()
        pendingPlaybackBuffers += 1
        playbackCountLock.unlock()
        speechPlayer.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self = self else { return }
            self.playbackCountLock.lock()
            if self.pendingPlaybackBuffers > 0 {
                self.pendingPlaybackBuffers -= 1
            }
            self.playbackCountLock.unlock()
        }

        if !speechPlayer.isPlaying {
            speechPlayer.play()
        }
    }

    
    private func createBuffer(from data: Data) -> AVAudioPCMBuffer? {
        let frameCount = UInt32(data.count) / 2 // 16-bit input = 2 bytes per frame
        
        guard let buffer = AVAudioPCMBuffer(pcmFormat: voiceIOFormat, frameCapacity: frameCount) else {
            return nil
        }
        
        buffer.frameLength = frameCount
        
        data.withUnsafeBytes { (rawBufferPointer: UnsafeRawBufferPointer) in
            if let sourcePtr = rawBufferPointer.baseAddress?.assumingMemoryBound(to: Int16.self),
               let destPtr = buffer.floatChannelData?[0] {
                for i in 0..<Int(frameCount) {
                    destPtr[i] = Float(sourcePtr[i]) / Float(Int16.max)
                }
            }
        }
        
        return buffer
    }
    
    func bypassVoiceProcessing(_ bypass: Bool) {
        guard tapsInstalled, avAudioEngine.inputNode.isVoiceProcessingEnabled else { return }
        let input = avAudioEngine.inputNode
        input.isVoiceProcessingBypassed = bypass
    }
    
    func toggleRecording(_ val: Bool, mixWithOthers: Bool = true) -> Bool {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        resumeCaptureAfterInterruption = false
        isRecording = val
        if !isRecording {
            if tapsInstalled && avAudioEngine.inputNode.isVoiceProcessingEnabled {
                avAudioEngine.inputNode.isVoiceProcessingInputMuted = true
            }
            // Reset input buffer, so that volume levels report 0
            inputBuffer = [Float](repeating: 0, count: 2048)
            updateInputVolume()
        } else {
            guard activateAudioSessionIfNeeded(mixWithOthers: mixWithOthers) else { return false }
            if avAudioEngine.inputNode.isVoiceProcessingEnabled {
                avAudioEngine.inputNode.isVoiceProcessingInputMuted = false
            }
        }
        print("Recording \(isRecording ? "started" : "stopped")")
        
        return isRecording
    }
    
    func stopRecordingAndPlayer(){
        toggleRecording(false)
        speechPlayer.stop()
        resetPendingPlayback()
        updateOutputVolume()
        releaseAudioSession()
    }

    /// `stop()` discards whatever is still scheduled, so the pending count has to be cleared with
    /// it. Leaving it non-zero would block every later release.
    private func resetPendingPlayback() {
        playbackCountLock.lock()
        pendingPlaybackBuffers = 0
        playbackCountLock.unlock()
    }

    func resumeRecordingAndPlayer(){
        guard toggleRecording(true, mixWithOthers: mixesWithOtherAudio) else { return }
        speechPlayer.play()
    }
    
    func tearDown() {
        stopRecordingAndPlayer()
        avAudioEngine.stop()
    }
    
    var isPlaying: Bool {
        return speechPlayer.isPlaying
    }

    func stopPlayback() {
        speechPlayer.stop()
        resetPendingPlayback()
        // Clear any scheduled buffers
        outputBuffer = [Float](repeating: 0, count: 2048)
        updateOutputVolume()
        print("Playback stopped")
    }

    func pausePlayback() {
        speechPlayer.pause()
        print("Playback paused")
    }

    func resumePlayback() {
        if avAudioEngine.isRunning && !speechPlayer.isPlaying {
            speechPlayer.play()
            print("Playback resumed")
        }
    }
    
    private func checkEngineIsRunning() {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        // Starting the engine implicitly reactivates the audio session. Never do that while the
        // session is released, or a stray configuration-change notification (which releasing
        // itself can trigger, since it changes the category) would silently grab the user's
        // audio back and undo the release.
        guard isSessionActive, !avAudioEngine.isRunning else { return }
        let wasRecording = isRecording
        if !activateAudioSessionIfNeeded(mixWithOthers: mixesWithOtherAudio) && wasRecording {
            onAudioInterruptionCallback?("blocked")
        }
    }
    
    private func handleAudioSessionInterruption(_ notification: Notification) {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        guard let userInfo = notification.userInfo,
              let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeValue) else { return }

        switch type {
        case .began:
            guard isSessionActive else { return }
            let wasRecording = isRecording
            self.stopRecordingAndPlayer()
            resumeCaptureAfterInterruption = wasRecording
            onAudioInterruptionCallback?("began")
        case .ended:
            guard resumeCaptureAfterInterruption else { return }
            resumeCaptureAfterInterruption = false
            let optionsValue = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            if AVAudioSession.InterruptionOptions(rawValue: optionsValue).contains(.shouldResume),
               toggleRecording(true, mixWithOthers: mixesWithOtherAudio) {
                onAudioInterruptionCallback?("ended")
            } else {
                onAudioInterruptionCallback?("blocked")
            }
        @unknown default:
            fatalError("Unknown type: \(type)")
        }
    }
    
    private func handleMediaServicesWereReset() {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        let wasActive = isSessionActive
        isSessionActive = false
        self.avAudioEngine.stop()
        if tapsInstalled {
            avAudioEngine.inputNode.removeTap(onBus: 0)
            speechPlayer.removeTap(onBus: 0)
            tapsInstalled = false
        }
        resetPendingPlayback()
        guard wasActive else { return }
        let wasRecording = isRecording
        if !activateAudioSessionIfNeeded(mixWithOthers: mixesWithOtherAudio) && wasRecording {
            onAudioInterruptionCallback?("blocked")
        }
    }
    
    private func updateInputVolume() {
        let volume = calculateRMSLevel(from: inputBuffer)
        onInputVolumeCallback?(volume)
    }
    
    private func updateOutputVolume() {
        let volume = calculateRMSLevel(from: outputBuffer)
        onOutputVolumeCallback?(volume)
    }
    
    private func calculateRMSLevel(from buffer: [Float]) -> Float {
        let epsilon: Float = 1e-5 // To avoid log(0)
        let rmsValue = sqrt(buffer.reduce(0) { $0 + $1 * $1 } / Float(buffer.count))
        
        // Convert to decibels
        let dbValue = 20 * log10(max(rmsValue, epsilon))
        
        // Normalize decibel value to 0-1 range
        // Assuming minimum audible is -60dB and maximum is 0dB
        let minDb: Float = -80.0
        let normalizedValue = max(0.0, min(1.0, (dbValue - minDb) / abs(minDb)))
        
        // Optional: Apply exponential factor to push smaller values down
        let expFactor: Float = 2.0 // Adjust this value to change the curve
        let adjustedValue = pow(normalizedValue, expFactor)
        
        return adjustedValue
    }
}
