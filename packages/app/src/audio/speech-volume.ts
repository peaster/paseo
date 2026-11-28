import { encodeMonoPcm16Wav, parsePcm16Wav, type Pcm16Wav } from "@/utils/pcm16-wav";
import { parsePcmSampleRate } from "./pcm";

export const SPEECH_GAIN_DB = { original: 0, louder: 3, loudest: 6 } as const;
export type SpeechVolume = keyof typeof SPEECH_GAIN_DB;

export async function renderSpeechVolume(input: {
  buffer: ArrayBuffer;
  type: string;
  volume: SpeechVolume;
  decodeFile: (bytes: Uint8Array, type: string) => Promise<Pcm16Wav>;
}) {
  const bytes = new Uint8Array(input.buffer);
  const db = SPEECH_GAIN_DB[input.volume];
  if (db === 0) return { bytes, type: input.type };
  if (input.type.startsWith("audio/pcm")) {
    const rate = parsePcmSampleRate(input.type) ?? 24000;
    return { bytes: applySpeechGain(bytes, rate, db), type: input.type };
  }
  const wav = parsePcm16Wav(input.buffer) ?? (await input.decodeFile(bytes, input.type));
  const { samples } = wav;
  const pcm = applySpeechGain(
    new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength),
    wav.sampleRate,
    db,
  );
  return { bytes: encodeMonoPcm16Wav(pcm, wav.sampleRate), type: "audio/wav" };
}

/** Limit peaks with 5 ms lookahead and a 60 ms release. Each TTS segment is available
 * in full before playback, so looking ahead adds no silence or latency to the audio. */
export function applySpeechGain(pcm: Uint8Array, sampleRate: number, db: number): Uint8Array {
  if (db === 0) return pcm;
  const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const frames = Math.floor(pcm.byteLength / 2);
  const gains = new Float32Array(frames);
  const requested = 10 ** (db / 20);
  const ceiling = 32767 * 10 ** (-1 / 20);
  const attackStep = requested / (sampleRate * 0.005);
  const releaseStep = requested / (sampleRate * 0.06);
  let gain = requested;
  for (let i = frames - 1; i >= 0; i--) {
    const peak = Math.abs(samples.getInt16(i * 2, true));
    gain = Math.min(requested, gain + attackStep, ceiling / peak);
    gains[i] = gain;
  }
  const output = new Uint8Array(frames * 2);
  const view = new DataView(output.buffer);
  gain = requested;
  for (let i = 0; i < frames; i++) {
    gain = Math.min(gains[i], gain + releaseStep);
    view.setInt16(i * 2, Math.round(samples.getInt16(i * 2, true) * gain), true);
  }
  return output;
}
