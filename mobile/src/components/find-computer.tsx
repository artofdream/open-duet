import * as Network from 'expo-network';
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { Text } from '@/components/text';
import { findDesktops, neighbours } from '@/lib/discover';
import { serverLabel } from '@/lib/server-url';
import { radius, touch, useStyles, useTheme, type Palette } from '@/lib/theme';

type Search = { state: 'idle' | 'searching' | 'no_network' } | { state: 'done'; found: string[] };

/** Offers the desktop apps found on this Wi-Fi. Choosing one only fills in the address. */
export function FindComputer({ onChoose }: { onChoose: (server: string) => void }) {
  const styles = useStyles(createStyles);
  const theme = useTheme();
  const [search, setSearch] = useState<Search>({ state: 'idle' });

  const run = async () => {
    setSearch({ state: 'searching' });
    const own = await Network.getIpAddressAsync().catch(() => '');
    if (neighbours(own).length === 0) {
      setSearch({ state: 'no_network' });
      return;
    }
    setSearch({ state: 'done', found: await findDesktops(own) });
  };

  return (
    <View style={styles.box}>
      <Pressable accessibilityRole="button" style={({ pressed }) => [styles.button, pressed && styles.pressed]} disabled={search.state === 'searching'} onPress={run}>
        {search.state === 'searching' ? <ActivityIndicator color={theme.text} /> : <Text style={styles.buttonText}>Find my computer on this Wi-Fi</Text>}
      </Pressable>
      {search.state === 'no_network' ? <Text style={styles.note}>Connect this phone to the same Wi-Fi as your computer, then try again.</Text> : null}
      {search.state === 'done' && search.found.length === 0 ? (
        <Text style={styles.note}>No computer answered. Check that phone access is on in the desktop app and both are on the same Wi-Fi.</Text>
      ) : null}
      {search.state === 'done'
        ? search.found.map((server) => (
            <Pressable key={server} accessibilityRole="button" style={({ pressed }) => [styles.button, pressed && styles.pressed]} onPress={() => onChoose(server)}>
              <Text style={styles.buttonText}>Use {serverLabel(server)}</Text>
            </Pressable>
          ))
        : null}
    </View>
  );
}

const createStyles = (p: Palette) =>
  StyleSheet.create({
    box: { gap: 8 },
    button: { minHeight: touch.min, justifyContent: 'center', alignItems: 'center', borderWidth: 1, borderColor: p.inputBorder, borderRadius: radius.field, paddingHorizontal: 12 },
    buttonText: { fontSize: 15, fontWeight: '600', color: p.text },
    pressed: { opacity: 0.85 },
    note: { fontSize: 14, color: p.muted },
  });
