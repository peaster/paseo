import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Asset } from "expo-asset";
import { File } from "expo-file-system";
import {
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
} from "@/components/settings";
import { useVoiceAudioEngineOptional } from "@/contexts/voice-context";
import { useAppSettings } from "@/hooks/use-settings";
import { SPEECH_GAIN_DB, type SpeechVolume } from "@/audio/speech-volume";

const levels = (["original", "louder", "loudest"] as const).map((value) => {
  const db = SPEECH_GAIN_DB[value];
  return { value, label: `${db > 0 ? "+" : ""}${db} dB` };
});

export function VoiceVolumeSection() {
  const { t } = useTranslation();
  const { settings, isLoading, updateSettings } = useAppSettings();
  const engine = useVoiceAudioEngineOptional();
  const preview = useRef<AbortController | null>(null);
  const [playing, setPlaying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [previewError, setPreviewError] = useState("");
  useEffect(() => () => preview.current?.abort(), []);

  const selectVolume = useCallback(
    async (speechVolume: SpeechVolume) => {
      setSaving(true);
      setSaveError("");
      try {
        await updateSettings({ speechVolume });
      } catch (error) {
        setSaveError(`${t("settings.voice.saveError")}. ${String(error)}`);
      } finally {
        setSaving(false);
      }
    },
    [t, updateSettings],
  );

  const playPreview = useCallback(async () => {
    if (!engine || preview.current) return;
    const controller = new AbortController();
    preview.current = controller;
    setPlaying(true);
    setPreviewError("");
    try {
      const asset = Asset.fromModule(require("../../../../assets/audio/voice-volume-preview.wav"));
      await asset.downloadAsync();
      if (controller.signal.aborted) return;
      const file = new File(asset.localUri ?? asset.uri);
      await engine.play(
        {
          purpose: "voicePreview",
          type: "audio/wav",
          size: file.size,
          arrayBuffer: () => file.arrayBuffer(),
        },
        controller.signal,
      );
    } catch (error) {
      if (!controller.signal.aborted) {
        setPreviewError(t("settings.diagnostics.playbackFailed", { message: String(error) }));
      }
    } finally {
      preview.current = null;
      if (!controller.signal.aborted) setPlaying(false);
    }
  }, [engine, t]);

  return (
    <SettingsSection title={t("settings.voice.voiceMode.title")}>
      <SettingsCard>
        <SettingsSelect
          label={t("settings.voice.volume")}
          value={settings.speechVolume}
          options={levels}
          onValueChange={selectVolume}
          disabled={isLoading || saving || playing}
          error={saveError}
        />
        <SettingsAction
          label={t("settings.voice.preview")}
          actionLabel={playing ? t("settings.diagnostics.playing") : t("settings.voice.play")}
          onPress={playPreview}
          disabled={!engine || isLoading || saving || playing}
          error={previewError}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
