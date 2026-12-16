/**
 * Feedback Screen - opens the mail app with a prefilled message to support
 */

import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, SafeAreaView, Linking,
  KeyboardAvoidingView, ScrollView, Platform,
} from 'react-native';
import { Alert } from '../utils/alert';
import ScreenHeader from '../components/ScreenHeader';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles } from '../styles/commonStyles';
import config from '../config/config';

const SUPPORT_EMAIL = config.SUPPORT_EMAIL;

const FeedbackScreen = ({ navigation }) => {
  const [text, setText] = useState('');

  const send = async () => {
    if (!SUPPORT_EMAIL) {
      Alert.alert('Обратная связь', 'Почтовый адрес поддержки не настроен в этой сборке');
      return;
    }
    if (!text.trim()) {
      Alert.alert('Обратная связь', 'Напишите сообщение');
      return;
    }
    const url = 'mailto:' + SUPPORT_EMAIL + '?subject=' + encodeURIComponent('Loomed: обратная связь')
      + '&body=' + encodeURIComponent(text.trim());
    try {
      await Linking.openURL(url);
    } catch (e) {
      Alert.alert('Не удалось открыть почту', 'Напишите нам на ' + SUPPORT_EMAIL);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="Обратная связь" navigation={navigation} />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 80 : 0}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={textStyles.bodySmall}>
          Опишите проблему или идею. Не указывайте медицинские данные: письмо уйдёт обычной почтой.
        </Text>
        <TextInput style={styles.input} value={text} onChangeText={setText} multiline />
        <TouchableOpacity style={[buttonStyles.buttonPrimary, styles.button]} onPress={send}>
          <Text style={styles.buttonText}>Написать в поддержку</Text>
        </TouchableOpacity>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  flex: { flex: 1 },
  content: { padding: spacing[4] },
  input: {
    borderWidth: 1, borderColor: colors.border.primary, borderRadius: spacing[2],
    padding: spacing[3], marginVertical: spacing[3], minHeight: 120, color: colors.text.primary,
  },
  button: { minHeight: 52, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing[4], paddingVertical: spacing[3] },
  buttonText: { color: colors.text.primaryInverse, fontWeight: '600', lineHeight: 22, textAlign: 'center', flexShrink: 1 },
});

export default FeedbackScreen;
