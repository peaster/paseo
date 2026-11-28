import type {
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
  AudioPlaybackSource,
} from "./audio-engine-types";

import { createAudioPlayer, setAudioModeAsync } from "expo-audio";
import { Platform } from "react-native";
import { File, Paths } from "expo-file-system";
import { queryClient } from "@/data/query-client";
import { loadAppSettingsFromStorage } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { parsePcm16Wav } from "@/utils/pcm16-wav";
import { renderSpeechVolume } from "./speech-volume";
import { playFile } from "./file-playback";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "./native-audio-engine";

// AVPlayer needs a file extension to recognize local encoded audio on iOS.
const FILE_EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
};

let nextFileId = 0;

function playbackFile(mimeType: string) {
  const extension = FILE_EXTENSIONS[mimeType.split(";")[0].trim()] ?? "audio";
  return new File(Paths.cache, `paseo-audio-${Date.now()}-${nextFileId++}.${extension}`);
}

async function prepareSpeech(audio: AudioPlaybackSource) {
  const [buffer, settings] = await Promise.all([
    audio.arrayBuffer(),
    queryClient.ensureQueryData({
      queryKey: APP_SETTINGS_QUERY_KEY,
      queryFn: () => loadAppSettingsFromStorage(),
    }),
  ]);
  return renderSpeechVolume({
    buffer,
    type: audio.type,
    volume: settings.speechVolume,
    decodeFile: decodeSpeechFile,
  });
}

async function decodeSpeechFile(bytes: Uint8Array, type: string) {
  const source = playbackFile(type);
  const decoded = playbackFile("audio/wav");
  try {
    source.write(bytes);
    const { decodeSpeechFileIOS } = await import("@getpaseo/expo-two-way-audio");
    await decodeSpeechFileIOS(source.uri, decoded.uri);
    const wav = parsePcm16Wav(await decoded.arrayBuffer());
    if (!wav) throw new Error("Unable to decode spoken audio");
    return wav;
  } finally {
    if (source.exists) source.delete();
    if (decoded.exists) decoded.delete();
  }
}

async function playEncodedAudio(
  bytes: Uint8Array,
  mimeType: string,
  signal: AbortSignal,
  context: { isCaptureActive(): boolean; mixWithOthers: boolean },
): Promise<number> {
  // Capture owns its audio session while active. File playback alone must not
  // initialize the microphone or the native two-way engine.
  if (!context.isCaptureActive()) {
    await setAudioModeAsync({
      playsInSilentMode: true,
      allowsRecording: false,
      interruptionMode: context.mixWithOthers ? "mixWithOthers" : "duckOthers",
      interruptionModeAndroid: "duckOthers",
    });
  }
  if (signal.aborted) throw new Error("Playback stopped");
  const file = playbackFile(mimeType);
  try {
    file.write(bytes);
    const player = createAudioPlayer(file.uri, {
      updateInterval: 100,
      keepAudioSessionActive: context.isCaptureActive(),
    });
    return await playFile(player, signal);
  } finally {
    if (file.exists) file.delete();
  }
}

export function createAudioEngine(
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
): AudioEngine {
  const native: NativeAudioEngineDeps["native"] = require("@getpaseo/expo-two-way-audio");
  return createNativeAudioEngine(
    { native, playEncodedAudio, prepareSpeech: Platform.OS === "ios" ? prepareSpeech : undefined },
    callbacks,
    options,
  );
}
