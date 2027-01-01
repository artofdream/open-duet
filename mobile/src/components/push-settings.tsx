// The Settings switch for push alerts. Off until the person turns it on.

import { useEffect, useState } from 'react';
import { StyleSheet, Switch, View } from 'react-native';

import { Text } from '@/components/text';
import { useAuth } from '@/lib/auth-context';
import { disablePush, enablePush, PushError, readPushEnabled } from '@/lib/push';
import { touch, useStyles, type Palette } from '@/lib/theme';

export function PushSettings() {
  const styles = useStyles(createStyles);
  const { state } = useAuth();
  const server = state.status === 'paired' && !state.hosted ? state.server : null;
  const token = state.status === 'paired' && !state.hosted ? state.token : null;
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!server || !token) return;
    let cancelled = false;
    readPushEnabled({ server, token }).then(
      (value) => { if (!cancelled) setEnabled(value); },
      () => {},  // shown when the person tries the switch
    );
    return () => { cancelled = true; };
  }, [server, token]);

  if (!server || !token) return null;

  const change = async (value: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await (value ? enablePush : disablePush)({ server, token });
      setEnabled(value);
    } catch (failure) {
      setError(failure instanceof PushError ? failure.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View>
      <View style={styles.row}>
        <View style={styles.body}>
          <Text style={styles.title}>Alerts</Text>
          <Text style={styles.hint}>Tell this phone when an agent needs approval, finishes or fails. Sent through Expo and Apple or Google, without any conversation text.</Text>
        </View>
        <Switch accessibilityLabel="Alerts" value={enabled} disabled={busy} onValueChange={(value) => void change(value)} />
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const createStyles = (p: Palette) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', minHeight: touch.min, marginTop: 8, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.border },
    body: { flex: 1, paddingRight: 12 },
    title: { fontSize: 16, fontWeight: '600', color: p.text },
    hint: { fontSize: 13, color: p.muted },
    error: { fontSize: 14, color: p.notice },
  });
