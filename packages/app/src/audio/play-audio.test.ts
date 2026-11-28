import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { parsePcm16Wav } from "@/utils/pcm16-wav";
import { createPlayAudio } from "./play-audio";
import { playPcm16, parsePcmSampleRate, resampleToPcm16 } from "./pcm";
import { playFile, type FilePlaybackStatus, type FilePlayer } from "./file-playback";
import { applySpeechGain, renderSpeechVolume } from "./speech-volume";

const source = { base64: "UklGRg==", mimeType: "audio/wav" };

test("speech gain raises quiet speech at both levels and limits isolated peaks without clipping", () => {
  const samples = new Int16Array(4800).fill(4000);
  samples[2400] = -32000;
  const speech = new Uint8Array(samples.buffer);
  expect(applySpeechGain(speech, 24000, 0)).toBe(speech);
  for (const db of [3, 6] as const) {
    const boosted = new Int16Array(applySpeechGain(speech, 24000, db).buffer);
    const quietLevel = Math.round(4000 * 10 ** (db / 20));
    expect(boosted[0]).toBe(quietLevel);
    expect(boosted[2399]).toBeLessThan(quietLevel);
    expect(Math.abs(boosted[2400])).toBe(Math.round(32767 * 10 ** (-1 / 20)));
    expect(boosted[4799]).toBe(quietLevel);
    expect(boosted.length).toBe(samples.length);
  }
  expect(samples[0]).toBe(4000);
});

test("the bundled voice preview and a PCM reply have the same gain at every level", async () => {
  const file = new URL("../../assets/audio/voice-volume-preview.wav", import.meta.url);
  const buffer = Uint8Array.from(readFileSync(file)).buffer;
  const original = parsePcm16Wav(buffer)!;
  function rms(samples: Int16Array) {
    return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
  }
  const decodeFile = vi.fn();
  let lastRms = 0;
  for (const volume of ["original", "louder", "loudest"] as const) {
    const preview = await renderSpeechVolume({ buffer, type: "audio/wav", volume, decodeFile });
    const reply = await renderSpeechVolume({
      buffer: original.samples.slice().buffer,
      type: `audio/pcm;rate=${original.sampleRate}`,
      volume,
      decodeFile,
    });
    const wav = parsePcm16Wav(Uint8Array.from(preview.bytes).buffer)!;
    expect(wav.sampleRate).toBe(original.sampleRate);
    expect(Buffer.from(wav.samples.buffer).equals(reply.bytes)).toBe(true);
    const level = rms(wav.samples);
    expect(level).toBeGreaterThan(lastRms);
    lastRms = level;
  }
  expect(decodeFile).not.toHaveBeenCalled();
});

test("compressed speech is decoded only when a boost is selected", async () => {
  const buffer = new Uint8Array([1, 2, 3]).buffer;
  const decodeFile = vi
    .fn()
    .mockResolvedValue({ sampleRate: 16000, samples: new Int16Array([1200]) });
  const compressed = { buffer, type: "audio/mpeg", decodeFile };
  const original = await renderSpeechVolume({ ...compressed, volume: "original" });
  expect(original.bytes.buffer).toBe(buffer);
  expect(original.type).toBe(compressed.type);
  expect(decodeFile).not.toHaveBeenCalled();
  const boosted = await renderSpeechVolume({ ...compressed, volume: "loudest" });
  expect(decodeFile).toHaveBeenCalledWith(new Uint8Array(buffer), compressed.type);
  expect(boosted.type).toBe("audio/wav");
  const wav = parsePcm16Wav(Uint8Array.from(boosted.bytes).buffer)!;
  expect(wav.sampleRate).toBe(16000);
  expect(wav.samples[0]).toBe(Math.round(1200 * 10 ** (6 / 20)));
});

test("passes RPC file bytes to the shared engine and awaits completion", async () => {
  const owner = new AbortController();
  let finish!: () => void;
  const played = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let completed = false;
  const play = createPlayAudio(
    {
      async play(audio, signal) {
        expect(signal).toBe(owner.signal);
        expect(audio.type).toBe("audio/wav");
        expect(audio.size).toBe(4);
        expect(new Uint8Array(await audio.arrayBuffer())).toEqual(new Uint8Array([82, 73, 70, 70]));
        await played;
        return 1;
      },
    },
    owner.signal,
  );
  const result = play(source).then(() => {
    completed = true;
    return undefined;
  });
  await Promise.resolve();
  expect(completed).toBe(false);
  finish();
  await result;
  expect(completed).toBe(true);
});

test.each([
  { ...source, base64: "garbage!" },
  { ...source, base64: "" },
  { ...source, mimeType: "text/plain" },
])("rejects invalid input before reaching a decoder: %o", async (input) => {
  const play = createPlayAudio(
    {
      play() {
        throw new Error("Reached decoder");
      },
    },
    new AbortController().signal,
  );
  await expect(play(input)).rejects.toThrow(/^Audio must/);
});

test("rejects calls from an unloaded plugin", async () => {
  const owner = new AbortController();
  owner.abort(new Error("Plugin unloaded"));
  const play = createPlayAudio(
    {
      play() {
        throw new Error("Reached decoder");
      },
    },
    owner.signal,
  );
  await expect(play(source)).rejects.toThrow("Playback stopped");
});

test("voice PCM retains its native output and 16 kHz samples", async () => {
  const pcm = new Uint8Array([0, 0, 255, 127, 0, 128]);
  let written: Uint8Array | undefined;
  const duration = await playPcm16(
    pcm,
    "audio/pcm;rate=16000;bits=16",
    new AbortController().signal,
    {
      resumePlayback() {},
      playPCMData(bytes) {
        written = bytes;
      },
      stopPlayback() {},
    },
  );
  expect(written).toEqual(pcm);
  expect(duration).toBe(3 / 16000);
});

test("voice PCM cancellation stops native output and rejects", async () => {
  let stopped = false;
  const owner = new AbortController();
  const result = playPcm16(new Uint8Array(32000), "audio/pcm;rate=16000;bits=16", owner.signal, {
    resumePlayback() {},
    playPCMData() {},
    stopPlayback() {
      stopped = true;
    },
  });
  owner.abort();
  await expect(result).rejects.toThrow("Playback stopped");
  expect(stopped).toBe(true);
});

function filePlayer() {
  let listener: (status: FilePlaybackStatus) => void = () => {};
  let removed = false;
  let started = false;
  const player: FilePlayer = {
    play() {
      started = true;
    },
    remove() {
      removed = true;
    },
    addListener(_event, callback) {
      listener = callback;
      return {
        remove() {
          listener = () => {};
        },
      };
    },
  };
  return {
    player,
    status: (status: Partial<FilePlaybackStatus>) =>
      listener({
        playbackState: "ready",
        duration: 1,
        didJustFinish: false,
        isLoaded: true,
        ...status,
      }),
    removed: () => removed,
    started: () => started,
  };
}

test("native file playback waits for completion and releases its player", async () => {
  const h = filePlayer();
  const promise = playFile(h.player, new AbortController().signal);
  expect(h.started()).toBe(true);
  h.status({ didJustFinish: true });
  await expect(promise).resolves.toBe(1);
  expect(h.removed()).toBe(true);
});

test("native decoder errors reject and release the player", async () => {
  const h = filePlayer();
  const promise = playFile(h.player, new AbortController().signal);
  h.status({ playbackState: "failed" });
  await expect(promise).rejects.toThrow("could not be decoded");
  expect(h.removed()).toBe(true);
});

test("native cancellation releases playback and settles the caller", async () => {
  const h = filePlayer();
  const owner = new AbortController();
  const promise = playFile(h.player, owner.signal);
  owner.abort(new Error("Plugin unloaded"));
  await expect(promise).rejects.toThrow("Playback stopped");
  expect(h.removed()).toBe(true);
});

test.each(["audio/pcm;rate=16000;bits=16", "AUDIO/PCM; rate=16000"])(
  "rejects raw PCM instead of initializing voice capture: %s",
  async (mimeType) => {
    const play = createPlayAudio(
      {
        play: async () => {
          throw new Error("Reached engine");
        },
      },
      new AbortController().signal,
    );
    await expect(play({ base64: "AAAAAA==", mimeType })).rejects.toThrow(
      "Pass an audio file, such as WAV or MP3",
    );
  },
);

// Voice capture and browser dictation use this same PCM boundary.
test("capture PCM preserves clipping, signed samples, and empty input", () => {
  expect(resampleToPcm16(new Float32Array([-2, -1, -0.5, 0, 0.5, 1, 2]), 16000, 16000)).toEqual(
    new Int16Array([-32768, -32768, -16384, 0, 16384, 32767, 32767]),
  );
  expect(resampleToPcm16(new Float32Array(), 48000, 16000)).toEqual(new Int16Array());
});

test("capture PCM resamples with interpolation and preserves the last sample", () => {
  expect(resampleToPcm16(new Float32Array([-1, 0, 1]), 24000, 16000)).toEqual(
    new Int16Array([-32768, 16384]),
  );
  expect(resampleToPcm16(new Float32Array([0, 1]), 8000, 16000)).toEqual(
    new Int16Array([0, 16384, 32767, 32767]),
  );
});

test("voice playback shares PCM sample-rate parsing", () => {
  expect(parsePcmSampleRate("audio/pcm;rate=16000;bits=16")).toBe(16000);
  expect(parsePcmSampleRate("audio/PCM;RATE=48000")).toBe(48000);
  expect(parsePcmSampleRate("audio/pcm")).toBeNull();
  expect(parsePcmSampleRate("audio/pcm;rate=0")).toBeNull();
});
