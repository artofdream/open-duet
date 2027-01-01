import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, View } from 'react-native';

import { Button } from '@/components/form';
import { Text } from '@/components/text';
import { canManageAgents } from '@/lib/agents';
import { useAuth } from '@/lib/auth-context';
import { describeRoutineError, routineStatusLine, runLine, runsOnlyFromWeb, type Routine, type RoutineRun } from '@/lib/routines';
import { touch, useStyles, type Palette } from '@/lib/theme';
import { useApi } from '@/lib/use-api';

// Routines, for a phone paired with "Chat, files and agents": tap one for its recent runs and "Run now".
export default function Routines() {
  const api = useApi();
  const router = useRouter();
  const styles = useStyles(createStyles);
  const { state } = useAuth();
  const allowed = state.status === 'paired' && canManageAgents(state.scopes);
  const [routines, setRoutines] = useState<Routine[] | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [runs, setRuns] = useState<RoutineRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!api || !allowed) return;
    try {
      const [list, recent] = await Promise.all([api.listRoutines(), open === null ? null : api.listRoutineRuns(open)]);
      setRoutines(list);
      setRuns(recent);
      setError(null);
    } catch (err) {
      setError(describeRoutineError(err));
      setRoutines((current) => current ?? []);
    }
  }, [api, allowed, open]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const refresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const toggle = (id: number) => {
    setRuns(null);
    setOpen((current) => (current === id ? null : id));
  };

  const run = async (id: number) => {
    if (!api) return;
    setBusy(true);
    setError(null);
    try {
      await api.runRoutine(id);
      await load();
    } catch (err) {
      setError(describeRoutineError(err));
    } finally {
      setBusy(false);
    }
  };

  if (!allowed) {
    return (
      <View style={styles.center}>
        <Text style={styles.empty}>This phone was not paired to use routines. On your server open Settings → Devices, create a code with Access set to “Chat, files and agents”, and pair again.</Text>
      </View>
    );
  }

  return (
    <View style={styles.flex}>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      {routines === null ? (
        <View style={styles.center}>
          <ActivityIndicator />
        </View>
      ) : (
        <FlatList
          data={routines}
          keyExtractor={(routine) => String(routine.id)}
          extraData={[open, runs, busy]}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
          ListEmptyComponent={<Text style={styles.empty}>No routines yet. Create one in the web app.</Text>}
          renderItem={({ item }) => (
            <View style={styles.row}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: open === item.id }}
                style={({ pressed }) => [styles.rowMain, pressed && styles.pressed]}
                onPress={() => toggle(item.id)}
              >
                <Text style={styles.name}>{item.name}</Text>
                <Text style={styles.meta}>{routineStatusLine(item)}</Text>
              </Pressable>
              {open === item.id ? (
                <View style={styles.detail}>
                  {runsOnlyFromWeb(item) ? (
                    <Text style={styles.meta}>This routine acts without asking, so it can only be started from the web app.</Text>
                  ) : (
                    <Button label="Run now" spoken={`Run ${item.name} now`} busy={busy} onPress={() => void run(item.id)} />
                  )}
                  {runs === null ? <ActivityIndicator /> : runs.length === 0 ? <Text style={styles.meta}>No runs yet.</Text> : null}
                  {runs?.map((recent) => (
                    <Pressable
                      key={recent.id}
                      accessibilityRole="button"
                      disabled={recent.thread_id === null}
                      style={styles.run}
                      onPress={() => router.push({ pathname: '/thread/[id]', params: { id: String(recent.thread_id) } })}
                    >
                      <Text style={styles.runText}>{runLine(recent)}</Text>
                      {recent.error ? <Text style={styles.meta}>{recent.error}</Text> : null}
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          )}
        />
      )}
    </View>
  );
}

const createStyles = (p: Palette) =>
  StyleSheet.create({
    flex: { flex: 1 },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
    error: { color: p.danger, padding: 12, fontSize: 14 },
    empty: { color: p.muted, fontSize: 15, padding: 20, textAlign: 'center' },
    row: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: p.border },
    rowMain: { paddingHorizontal: 16, paddingVertical: 12, minHeight: touch.min },
    pressed: { backgroundColor: p.surface },
    name: { fontSize: 16, fontWeight: '600', color: p.text },
    meta: { fontSize: 13, color: p.muted, marginTop: 2 },
    detail: { paddingHorizontal: 16, paddingBottom: 12, gap: 8 },
    run: { minHeight: touch.min, justifyContent: 'center' },
    runText: { fontSize: 14, color: p.text },
  });
