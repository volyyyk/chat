/**
 * Forgot Password Screen - requests a reset email (POST /api/auth/forgot-password)
 */

import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, SafeAreaView, ActivityIndicator,
  KeyboardAvoidingView, ScrollView, Platform,
} from 'react-native';
import ScreenHeader from '../components/ScreenHeader';
import { apiRequest } from '../services/apiRequest';
import { Alert } from '../utils/alert';
import { validateEmail } from '../utils/validators';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles } from '../styles/commonStyles';

const ForgotPasswordScreen = ({ navigation }) => {
  const [email, setEmail] = useState('');
  const [sending, setSending] = useState(false);

  const send = async () => {
    if (!email.trim()) {
      Alert.alert('Восстановление пароля', 'Введите email');
      return;
    }
    if (!validateEmail(email.trim())) {
      Alert.alert('Восстановление пароля', 'Введите корректный email, например name@example.ru');
      return;
    }
    setSending(true);
    try {
      await apiRequest(null, 'POST', '/api/auth/forgot-password', { email: email.trim() });
      Alert.alert('Готово', 'Если такой email зарегистрирован, мы отправили на него письмо со ссылкой.',
        [{ text: 'OK', onPress: () => navigation.goBack() }]);
    } catch (e) {
      Alert.alert('Ошибка', e.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="Восстановление пароля" navigation={navigation} />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 80 : 0}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={textStyles.bodySmall}>Укажите email, с которым вы регистрировались.</Text>
        <TextInput
          style={styles.input}
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          keyboardType="email-address"
          placeholder="email"
        />
        <TouchableOpacity style={[buttonStyles.buttonPrimary, styles.button]} onPress={send} disabled={sending}>
          {sending ? <ActivityIndicator color={colors.text.primaryInverse} /> : <Text style={styles.buttonText}>Отправить</Text>}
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
    padding: spacing[3], marginVertical: spacing[3], color: colors.text.primary,
  },
  button: { minHeight: 52, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing[4], paddingVertical: spacing[3] },
  buttonText: { color: colors.text.primaryInverse, fontWeight: '600', lineHeight: 22, textAlign: 'center', flexShrink: 1 },
});

export default ForgotPasswordScreen;
