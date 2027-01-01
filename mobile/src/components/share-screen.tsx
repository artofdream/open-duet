import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { Text, TextInput } from '@/components/text';
import { describeApiError, type Thread } from '@/lib/api';
import { forgetShared, readShared, type Shared } from '@/lib/incoming-share';
import { radius, touch, useStyles, useTheme, type Palette } from '@/lib/theme';
import { useApi } from '@/lib/use-api';

/** A share is sent only when the person picks a conversation and taps Send. */
export function ShareScreen() {
  const styles = useStyles(createStyles);
  const theme = useTheme();
  const router = useRouter();
  const api = useApi();
  const [shared, setShared] = useState<Shared | null>(null);
  const [text, setText] = useState('');
  const [threads, setThreads] = useState<Thread[]>([]);
  const [target, setTarget] = useState<number | 'new' | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Kept across a retry, so a failure never creates a second conversation or uploads a file twice.
  const created = useRef<number | null>(null);
  const uploaded = useRef(new Map<string, string>());
  const busy = useRef(false);

  const load = useCallback(() => {
    void readShared().then((next) => {
      created.current = null;
      uploaded.current = new Map();
      setShared(next);
      setText(next.text);
      setTarget(null);
      setError(null);
    });
  }, []);

  useEffect(() => {
    load();
    // Sharing again while this screen is open brings the app back to the front with new content.
    let away = false;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') away = true;
      else if (state === 'active' && away) {
        away = false;
        if (!busy.current) load();
      }
    });
    return () => subscription.remove();
  }, [load]);

  useEffect(() => {
    api?.listThreads().then(setThreads, (err) => setError(describeApiError(err)));
  }, [api]);

  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));

  const cancel = () => {
    forgetShared();
    close();
  };

  const files = shared?.files ?? [];
  const nothing = shared !== null && !shared.text && files.length === 0;
  const canSend = target !== null && text.trim().length > 0 && !sending && !nothing;

  const send = async () => {
    if (!api || !canSend || busy.current) return;
    busy.current = true;
    setSending(true);
    setError(null);
    try {
      let id = target === 'new' ? created.current : target;
      if (id === null) id = created.current = (await api.createThread()).id;
      const ids: string[] = [];
      for (const [index, file] of files.entries()) {
        const key = `${id}:${index}`;
        let attachment = uploaded.current.get(key);
        if (!attachment) {
          try {
            attachment = (await api.uploadAttachment(id, { name: file.name, mime: file.mime, bytes: await file.read() })).id;
          } catch (err) {
            setError(`${file.name}: ${describeApiError(err)}`);
            return;
          }
          uploaded.current.set(key, attachment);
        }
        ids.push(attachment);
      }
      await api.sendTurn(id, text.trim(), ids);
      forgetShared();
      router.replace({ pathname: '/thread/[id]', params: { id: String(id) } });
    } catch (err) {
      setError(describeApiError(err));
    } finally {
      busy.current = false;
      setSending(false);
    }
  };

  const removeFile = (index: number) => {
    uploaded.current = new Map();
    setShared((current) => current && { ...current, files: current.files.filter((_, i) => i !== index) });
  };

  const choice = (value: number | 'new', label: string) => (
    <Pressable
      key={value}
      accessibilityRole="radio"
      accessibilityState={{ checked: target === value }}
      disabled={sending}
      style={[styles.choice, target === value && styles.chosen]}
      onPress={() => setTarget(value)}>
      <Text style={styles.choiceText} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );

  if (!shared) return <ActivityIndicator style={styles.loading} accessibilityLabel="Reading what was shared" />;

  return (
    <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
      {nothing ? <Text style={styles.hint}>There is nothing to send.</Text> : null}
      {shared.problems.map((problem) => (
        <Text key={problem} style={styles.error}>
          {problem}
        </Text>
      ))}
      {!nothing ? (
        <>
          <TextInput
            style={styles.input}
            value={text}
            onChangeText={setText}
            editable={!sending}
            multiline
            maxLength={20_000}
            placeholder="Add a message"
            placeholderTextColor={theme.muted}
            accessibilityLabel="Message"
          />
          {files.map((file, index) => (
            <View key={`${index}-${file.name}`} style={styles.file}>
              <Text style={styles.choiceText} numberOfLines={1}>
                {file.name}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${file.name}`} hitSlop={16} disabled={sending} onPress={() => removeFile(index)}>
                <Text style={styles.hint}>✕</Text>
              </Pressable>
            </View>
          ))}
          <Text style={styles.label}>Send to</Text>
          {choice('new', 'New conversation')}
          {threads.slice(0, 20).map((thread) => choice(thread.id, thread.title || 'Untitled conversation'))}
        </>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {!nothing ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Send" disabled={!canSend} style={[styles.send, !canSend && styles.disabled]} onPress={() => void send()}>
          <Text style={styles.sendText}>{sending ? 'Sending…' : 'Send'}</Text>
        </Pressable>
      ) : null}
      <Pressable accessibilityRole="button" accessibilityLabel="Cancel" disabled={sending} style={styles.cancel} onPress={cancel}>
        <Text style={styles.hint}>Cancel</Text>
      </Pressable>
    </ScrollView>
  );
}

const createStyles = (p: Palette) =>
  StyleSheet.create({
    loading: { flex: 1 },
    container: { padding: 16, paddingBottom: 40, gap: 8 },
    input: { minHeight: 80, borderWidth: 1, borderColor: p.inputBorder, borderRadius: radius.field, padding: 12, fontSize: 16, color: p.text, textAlignVertical: 'top' },
    file: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: touch.min, backgroundColor: p.surface, borderRadius: radius.field, paddingHorizontal: 12 },
    label: { fontSize: 13, fontWeight: '600', color: p.muted, marginTop: 8 },
    choice: { minHeight: touch.min, justifyContent: 'center', borderWidth: 1, borderColor: p.border, borderRadius: radius.field, paddingHorizontal: 12 },
    chosen: { borderColor: p.accent, backgroundColor: p.surfaceStrong },
    choiceText: { fontSize: 16, color: p.text, flexShrink: 1 },
    hint: { fontSize: 14, color: p.muted },
    error: { fontSize: 14, color: p.danger },
    send: { minHeight: touch.min, alignItems: 'center', justifyContent: 'center', borderRadius: radius.field, backgroundColor: p.accent, marginTop: 12 },
    sendText: { fontSize: 16, fontWeight: '600', color: p.onAccent },
    cancel: { minHeight: touch.min, alignItems: 'center', justifyContent: 'center' },
    disabled: { opacity: 0.4 },
  });
