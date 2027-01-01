import { Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { Text } from '@/components/text';
import type { OutboxItem } from '@/lib/outbox';
import { radius, touch, useStyles, type Palette } from '@/lib/theme';

type Props = { items: OutboxItem[]; onRetry: (id: string) => void; onDiscard: (id: string) => void };

function status(item: OutboxItem): string {
  if (item.state === 'sending') return 'Sending…';
  if (item.state === 'unknown') return 'Not sure this was sent. Check the conversation before sending it again.';
  if (item.state === 'failed') return item.error || 'Your server did not accept this message.';
  return 'Queued. It is sent when the answer ends and your server is reachable.';
}

/** Messages not confirmed by the server, oldest first. */
export function OutboxList({ items, onRetry, onDiscard }: Props) {
  const styles = useStyles(createStyles);
  if (items.length === 0) return null;
  return (
    <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
      {items.map((item) => (
        <View key={item.id} style={styles.item}>
          <Text style={styles.text} numberOfLines={2}>
            {item.text}
          </Text>
          <Text style={item.state === 'unknown' || item.state === 'failed' ? styles.problem : styles.status}>{status(item)}</Text>
          {item.state !== 'sending' ? (
            <View style={styles.actions}>
              {item.state !== 'queued' ? (
                <Pressable accessibilityRole="button" style={styles.action} onPress={() => onRetry(item.id)}>
                  <Text style={styles.actionText}>Send again</Text>
                </Pressable>
              ) : null}
              <Pressable accessibilityRole="button" style={styles.action} onPress={() => onDiscard(item.id)}>
                <Text style={styles.actionText}>Discard</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ))}
    </ScrollView>
  );
}

const createStyles = (p: Palette) =>
  StyleSheet.create({
    list: { maxHeight: 180, flexGrow: 0, paddingHorizontal: 8 },
    item: { backgroundColor: p.surface, borderColor: p.border, borderWidth: 1, borderRadius: radius.card, paddingHorizontal: 12, paddingTop: 8, marginTop: 6 },
    text: { fontSize: 15, color: p.text },
    status: { fontSize: 13, color: p.muted, marginTop: 2, paddingBottom: 4 },
    problem: { fontSize: 13, color: p.danger, marginTop: 2, paddingBottom: 4 },
    actions: { flexDirection: 'row', gap: 20 },
    action: { minHeight: touch.min, justifyContent: 'center' },
    actionText: { fontSize: 15, fontWeight: '600', color: p.accentText },
  });
