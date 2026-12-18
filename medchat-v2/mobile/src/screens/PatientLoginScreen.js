/**
 * Existing patient account login. Guest patients should use the QR/link flow
 * on PatientSetupScreen instead.
 */
import React, { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useAuth } from '../hooks/useAuth';
import ThreadMark from '../components/ThreadMark';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { displayFamily } from '../styles/typography';

const PatientLoginScreen = ({ navigation }) => {
  const { login, isLoading } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (!email.trim() || !password) {
      setError('Введите email и пароль.');
      return;
    }
    setError('');
    try {
      await login(email.trim(), password, true, 'patient');
    } catch (err) {
      setError(err.message || 'Не удалось войти.');
    }
  };

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={styles.backButton}
            accessibilityRole="button"
            accessibilityLabel="Назад"
          >
            <MaterialIcons name="arrow-back" size={23} color={colors.text.primary} />
            <Text style={styles.backText}>Назад</Text>
          </TouchableOpacity>

          <View style={styles.brand}>
            <ThreadMark size={56} strands={3} />
            <Text style={styles.eyebrow}>LOOMED · ПАЦИЕНТ</Text>
            <Text style={styles.title}>Вход пациента</Text>
            <Text style={styles.subtitle}>Войдите в существующий аккаунт Loomed</Text>
          </View>

          <View style={styles.card}>
            <Text style={styles.label}>Email</Text>
            <TextInput
              value={email}
              onChangeText={setEmail}
              accessibilityLabel="Email"
              accessibilityHint="Адрес электронной почты учётной записи"
              placeholder="name@example.com"
              placeholderTextColor={colors.text.tertiary}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              textContentType="username"
              style={styles.input}
              editable={!isLoading}
            />
            <Text style={styles.label}>Пароль</Text>
            <View style={styles.passwordRow}>
              <TextInput
                value={password}
                onChangeText={setPassword}
                accessibilityLabel="Пароль"
                placeholder="Ваш пароль"
                placeholderTextColor={colors.text.tertiary}
                secureTextEntry={!showPassword}
                autoCapitalize="none"
                autoCorrect={false}
                textContentType="password"
                style={[styles.input, styles.passwordInput]}
                editable={!isLoading}
              />
              <TouchableOpacity
                onPress={() => setShowPassword((value) => !value)}
                style={styles.eyeButton}
                accessibilityRole="button"
                accessibilityLabel={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                accessibilityState={{ selected: showPassword }}
              >
                <MaterialIcons name={showPassword ? 'visibility' : 'visibility-off'} size={20} color={colors.text.tertiary} />
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              onPress={() => navigation.navigate('ForgotPassword')}
              style={styles.forgotButton}
              accessibilityRole="button"
              accessibilityLabel="Забыли пароль?"
            >
              <Text style={styles.forgotText}>Забыли пароль?</Text>
            </TouchableOpacity>

            {!!error && <View style={styles.errorBox}><Text style={styles.errorText}>{error}</Text></View>}

            <TouchableOpacity
              style={[styles.submitButton, isLoading && styles.disabled]}
              onPress={submit}
              disabled={isLoading}
              accessibilityRole="button"
              accessibilityLabel="Войти"
              accessibilityState={{ disabled: isLoading, busy: isLoading }}
            >
              {isLoading
                ? <ActivityIndicator color={colors.text.primaryInverse} />
                : <Text style={styles.submitText}>Войти</Text>}
            </TouchableOpacity>
          </View>

          <Text style={styles.helper}>
            Нет аккаунта? Вернитесь назад и подключитесь по приглашению врача — через QR-код или ссылку.
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background.primary },
  flex: { flex: 1 },
  content: { flexGrow: 1, padding: spacing[5], justifyContent: 'center' },
  backButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8, paddingHorizontal: 4, alignSelf: 'flex-start' },
  backText: { color: colors.text.secondary, fontSize: 14, fontWeight: '600' },
  brand: { alignItems: 'center', marginTop: spacing[6], marginBottom: spacing[5] },
  eyebrow: { marginTop: spacing[3], color: colors.text.tertiary, fontSize: 11, letterSpacing: 1.2, textTransform: 'uppercase' },
  title: { marginTop: spacing[1], color: colors.text.primary, fontFamily: displayFamily, fontSize: 28, lineHeight: 34, fontWeight: '600', letterSpacing: -0.3, textAlign: 'center' },
  subtitle: { marginTop: 5, color: colors.text.secondary, fontSize: 13, textAlign: 'center' },
  card: { padding: 20, backgroundColor: colors.surface.primary, borderRadius: colors.radius.large, borderWidth: 1, borderColor: colors.border.primary, gap: 12 },
  label: { marginTop: 4, marginBottom: 2, color: colors.text.secondary, fontSize: 13, lineHeight: 19, fontWeight: '600' },
  input: { minHeight: 48, paddingVertical: 10, paddingHorizontal: 14, borderWidth: 1, borderColor: colors.border.primary, borderRadius: colors.radius.small, color: colors.text.primary, backgroundColor: colors.surface.primary, fontSize: 15, lineHeight: 22 },
  passwordRow: { position: 'relative', justifyContent: 'center' },
  passwordInput: { paddingRight: 48 },
  eyeButton: { position: 'absolute', right: 4, width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  errorBox: { padding: 12, borderRadius: 12, backgroundColor: colors.error[50], borderWidth: 1, borderColor: colors.error[200] },
  errorText: { color: colors.error[700], fontSize: 13, lineHeight: 18 },
  submitButton: { minHeight: 52, marginTop: 12, borderRadius: 13, backgroundColor: colors.primary[600], alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  submitText: { color: colors.text.primaryInverse, fontSize: 15, lineHeight: 22, fontWeight: '700', textAlign: 'center', flexShrink: 1 },
  disabled: { opacity: 0.55 },
  forgotButton: { minHeight: 44, alignSelf: 'flex-end', justifyContent: 'center', paddingHorizontal: 4 },
  forgotText: { color: colors.primary[600], fontSize: 13, fontWeight: '600' },
  helper: { marginTop: 20, color: colors.text.tertiary, fontSize: 12, lineHeight: 19, textAlign: 'center', paddingHorizontal: 4 },
});

export default PatientLoginScreen;
