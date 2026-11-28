/**
 * Notifications Settings Screen - sound and vibration toggles
 */

import React, { useState, useEffect } from 'react';
import { View, Text, Switch, StyleSheet, SafeAreaView } from 'react-native';
import { useNotifications } from '../hooks/useNotifications';
import ScreenHeader from '../components/ScreenHeader';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, cardStyles } from '../styles/commonStyles';

const NotificationsSettingsScreen = ({ navigation }) => {
  const { configureSettings, getSettings } = useNotifications();
  const [settings, setSettings] = useState({ sound: true, vibration: true });

  useEffect(() => {
    getSettings()
      .then((saved) => {
        if (saved) {
          setSettings({ sound: saved.sound !== false, vibration: saved.vibration !== false });
        }
      })
      .catch(() => {});
  }, [getSettings]);

  const toggle = async (key, value) => {
    const next = { ...settings, [key]: value };
    setSettings(next);
    try {
      const saved = (await getSettings()) || {};
      await configureSettings({ ...saved, ...next });
    } catch (e) {
      setSettings(settings);
    }
  };

  const row = (key, title) => (
    <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.row]}>
      <Text style={[textStyles.body, styles.rowTitle]}>{title}</Text>
      <Switch value={settings[key]} onValueChange={(v) => toggle(key, v)} />
    </View>
  );

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="Настройки уведомлений" navigation={navigation} />
      <View style={styles.content}>
        {row('sound', 'Звук')}
        {row('vibration', 'Вибрация')}
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  content: { padding: spacing[4] },
  row: { flexDirection: 'row', alignItems: 'center', padding: spacing[3], marginBottom: spacing[2] },
  rowTitle: { flex: 1 },
});

export default NotificationsSettingsScreen;
