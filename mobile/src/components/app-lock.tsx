import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, AppState, Modal, Pressable, StyleSheet, Switch, View } from 'react-native';

import { Text } from '@/components/text';
import { canLock, isLockOn, RELOCK_AFTER_MS, saveLock, unlock } from '@/lib/app-lock';
import { useAuth } from '@/lib/auth-context';
import { radius, touch, useStyles, useTheme, type Palette } from '@/lib/theme';

/** Covers the app until the person unlocks it. `active` is false while the phone is not paired. */
export function AppLockGate({ active, children }: { active: boolean; children: ReactNode }) {
  if (!active) return <>{children}</>;
  return <Gate>{children}</Gate>;
}

function Gate({ children }: { children: ReactNode }) {
  const styles = useStyles(createStyles);
  const theme = useTheme();
  const { signOut } = useAuth();
  const [locked, setLocked] = useState<boolean | null>(null);
  // Nothing is mounted before the first unlock; after that a lock only covers, so drafts survive.
  const [opened, setOpened] = useState(false);
  const prompting = useRef(false);

  const tryUnlock = useCallback(async () => {
    if (prompting.current) return;
    prompting.current = true;
    // A phone whose screen lock was removed has nothing to ask; do not shut its owner out.
    const ok = !(await canLock().catch(() => true)) || (await unlock('Unlock Suparagent'));
    prompting.current = false;
    if (ok) {
      setOpened(true);
      setLocked(false);
    }
  }, []);

  useEffect(() => {
    void isLockOn().then((on) => {
      setLocked(on);
      if (on) void tryUnlock();
      else setOpened(true);
    });
    let leftAt: number | null = null;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') leftAt ??= Date.now();
      else if (state === 'active' && leftAt !== null) {
        const long = Date.now() - leftAt >= RELOCK_AFTER_MS;
        leftAt = null;
        // Read again: the setting may have changed since the app opened.
        if (long)
          void isLockOn().then((on) => {
            if (!on) return;
            setLocked(true);
            void tryUnlock();
          });
      }
    });
    return () => subscription.remove();
  }, [tryUnlock]);

  if (locked === null) return <ActivityIndicator style={styles.fill} />;

  return (
    <>
      {opened ? children : <View style={styles.fill} />}
      <Modal visible={locked} animationType="none" onRequestClose={() => undefined}>
        <View style={[styles.cover, { backgroundColor: theme.background }]}>
          <Text style={styles.title}>Suparagent is locked</Text>
          <Pressable accessibilityRole="button" style={styles.button} onPress={() => void tryUnlock()}>
            <Text style={styles.buttonText}>Unlock</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.link} onPress={() => void signOut()}>
            <Text style={styles.linkText}>Sign out instead</Text>
          </Pressable>
        </View>
      </Modal>
    </>
  );
}

/** The switch in Settings. Turning the lock on or off asks the phone to unlock first. */
export function AppLockSetting() {
  const styles = useStyles(createStyles);
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    void isLockOn().then(setOn);
  }, []);

  const toggle = async (next: boolean) => {
    setBusy(true);
    setProblem(null);
    try {
      if (!(await canLock())) {
        if (next) return setProblem('Set up a screen lock on this phone first.');
      } else if (!(await unlock(next ? 'Turn on app lock' : 'Turn off app lock'))) return;
      await saveLock(next);
      setOn(next);
    } catch {
      setProblem('Could not change the app lock.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <View style={styles.row}>
        <View style={styles.rowBody}>
          <Text style={styles.rowText}>App lock</Text>
          <Text style={styles.hint}>Ask for your fingerprint, face or passcode to open the app.</Text>
        </View>
        <Switch accessibilityLabel="App lock" value={on} disabled={busy} onValueChange={(value) => void toggle(value)} />
      </View>
      {problem ? <Text style={styles.problem}>{problem}</Text> : null}
    </>
  );
}

const createStyles = (p: Palette) =>
  StyleSheet.create({
    fill: { flex: 1, backgroundColor: p.background },
    cover: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, padding: 24 },
    title: { fontSize: 18, fontWeight: '600', color: p.text },
    button: { minHeight: touch.min, minWidth: 160, alignItems: 'center', justifyContent: 'center', borderRadius: radius.field, backgroundColor: p.accent },
    buttonText: { fontSize: 16, fontWeight: '600', color: p.onAccent },
    link: { minHeight: touch.min, justifyContent: 'center' },
    linkText: { fontSize: 14, color: p.muted },
    row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: touch.min, marginTop: 8, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.border },
    rowBody: { flex: 1, paddingRight: 12 },
    rowText: { fontSize: 16, fontWeight: '600', color: p.text },
    hint: { fontSize: 13, color: p.muted },
    problem: { fontSize: 14, color: p.notice },
  });
