// Records a message and puts its words in the message box. Nothing is sent to the conversation: the person reads
// the words and sends them themselves. The recording goes to their server only after they agreed to the provider
// it names, and the phone deletes its own copy afterwards.

import Feather from '@expo/vector-icons/Feather';
import { RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioRecorder } from 'expo-audio';
import { File } from 'expo-file-system';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet } from 'react-native';

import { ApiError, describeApiError, type Api } from '@/lib/api';
import { stopReading } from '@/lib/read-aloud';
import { radius, touch, useStyles, useTheme, type Palette } from '@/lib/theme';

export type DictationApi = Pick<Api, 'session' | 'audioCapabilities' | 'transcribe'>;

const MAX_SECONDS = 5 * 60;

// Agreement lasts until the app is closed, and is per server and provider.
const agreed = new Set<string>();

function ask(label: string, retention: string): Promise<boolean> {
  return new Promise((resolve) =>
    Alert.alert(
      `Send your recording to ${label}?`,
      retention ? `${retention}\n\nThe phone sends the recording to your server to be turned into text.` : 'The phone sends the recording to your server to be turned into text.',
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Agree', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );
}

function problem(error: unknown): string {
  // A server from before this feature refuses or does not know the route.
  if (error instanceof ApiError && (error.status === 403 || error.status === 404 || error.status === 405)) {
    return 'Your server does not offer dictation to this phone. Update it and try again.';
  }
  return describeApiError(error);
}

type State = 'idle' | 'starting' | 'recording' | 'working';

/** Held by the message box, not by the button: the box redraws its buttons as the text grows, and a recording
 * must survive that. */
export function useDictation(api: DictationApi | undefined, onText: (text: string) => void) {
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const [state, setState] = useState<State>('idle');
  const provider = useRef('');
  const limit = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(limit.current);
    };
  }, []);

  const start = async () => {
    if (!api) return;
    setState('starting');
    try {
      const capabilities = await api.audioCapabilities();
      if (!capabilities.available) {
        Alert.alert('Dictation', 'Your server cannot transcribe audio yet. It needs ffmpeg, and either local Whisper or a transcription key.');
        return setState('idle');
      }
      const key = `${api.session.server}|${capabilities.provider}`;
      if (!agreed.has(key)) {
        if (!(await ask(capabilities.provider_label, capabilities.retention))) return setState('idle');
        agreed.add(key);
      }
      if (!(await requestRecordingPermissionsAsync()).granted) {
        Alert.alert('Dictation', 'Allow Suparagent to use the microphone in the phone settings, then try again.');
        return setState('idle');
      }
      provider.current = capabilities.provider;
      stopReading();
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      if (!mounted.current) return;
      recorder.record();
      setState('recording');
      limit.current = setTimeout(() => void finish(), MAX_SECONDS * 1000);
    } catch (error) {
      Alert.alert('Dictation', problem(error));
      setState('idle');
    }
  };

  const finish = async () => {
    if (!api) return;
    clearTimeout(limit.current);
    setState('working');
    try {
      await recorder.stop();
      await setAudioModeAsync({ allowsRecording: false });
      if (!recorder.uri) throw new Error('nothing was recorded');
      const file = new File(recorder.uri);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const { text } = await api.transcribe({ name: 'dictation.m4a', mime: 'audio/mp4', bytes }, provider.current);
        if (text) onText(text);
        else Alert.alert('Dictation', 'No speech was heard.');
      } finally {
        try {
          file.delete();
        } catch {
          // the system clears the cache folder
        }
      }
    } catch (error) {
      Alert.alert('Dictation', problem(error));
    }
    if (mounted.current) setState('idle');
  };

  return { state, toggle: () => void (state === 'recording' ? finish() : start()) };
}

export function DictateButton({ state, toggle }: ReturnType<typeof useDictation>) {
  const styles = useStyles(createStyles);
  const theme = useTheme();
  const busy = state === 'starting' || state === 'working';
  const recording = state === 'recording';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={recording ? 'Stop recording' : 'Dictate'}
      accessibilityState={{ busy, selected: recording }}
      disabled={busy}
      style={[styles.button, recording && styles.recording]}
      onPress={toggle}>
      {busy ? <ActivityIndicator accessibilityLabel="Transcribing" /> : <Feather name={recording ? 'square' : 'mic'} size={recording ? 14 : 20} color={recording ? theme.danger : theme.muted} />}
    </Pressable>
  );
}

const createStyles = (p: Palette) =>
  StyleSheet.create({
    button: { width: touch.min, height: touch.min, borderRadius: radius.round, alignItems: 'center', justifyContent: 'center' },
    recording: { borderWidth: 1.5, borderColor: p.danger },
  });
