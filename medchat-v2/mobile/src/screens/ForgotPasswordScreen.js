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
  const [error, setError] = useState('');

  const send = async () => {
    const trimmed = email.trim();
    if (!trimmed) {
      setError('Введите email');
      return;
    }
    if (!validateEmail(trimmed)) {
      setError('Введите корректный email, например name@example.ru');
      return;
    }
    setError('');
    setSending(true);
    try {
      await apiRequest(null, 'POST', '/api/auth/forgot-password', { email: trimmed });
      Alert.alert('Готово', 'Если такой email зарегистрирован, мы отправили на него письмо со ссылкой.',
        [{ text: 'OK', onPress: () => navigation.goBack() }]);
    } catch (e) {
      setError(e.message || 'Не удалось отправить письмо. Попробуйте ещё раз.');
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
          style={[styles.input, !!error && styles.inputError]}
          value={email}
          onChangeText={(text) => { setEmail(text); if (error) setError(''); }}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          textContentType="emailAddress"
          autoComplete="email"
          accessibilityLabel="Email"
          placeholder="name@example.ru"
          editable={!sending}
        />
        {!!error && <Text style={styles.errorText} accessibilityRole="alert">{error}</Text>}
        <TouchableOpacity
          style={[buttonStyles.buttonPrimary, styles.button]}
          onPress={send}
          disabled={sending}
          accessibilityRole="button"
          accessibilityLabel="Отправить письмо"
          accessibilityState={{ disabled: sending, busy: sending }}
        >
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
    padding: spacing[3], marginTop: spacing[3], marginBottom: spacing[2], minHeight: 52, color: colors.text.primary,
  },
  inputError: { borderColor: colors.error[500] },
  errorText: { color: colors.error[700], fontSize: 13, lineHeight: 18, marginBottom: spacing[2] },
  button: { minHeight: 52, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing[4], paddingVertical: spacing[3] },
  buttonText: { color: colors.text.primaryInverse, fontWeight: '600', lineHeight: 22, textAlign: 'center', flexShrink: 1 },
});

export default ForgotPasswordScreen;
