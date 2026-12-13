/**
 * Profile Screen - edit name and phone (PUT /api/users/me)
 */

import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, SafeAreaView,
  ScrollView, ActivityIndicator, KeyboardAvoidingView, Platform,
} from 'react-native';
import { Alert } from '../utils/alert';
import { useAuth } from '../hooks/useAuth';
import ScreenHeader from '../components/ScreenHeader';
import { apiRequest } from '../services/apiRequest';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles } from '../styles/commonStyles';

const ProfileScreen = ({ navigation }) => {
  const { user, token } = useAuth();
  const [firstName, setFirstName] = useState(user?.firstName || '');
  const [lastName, setLastName] = useState(user?.lastName || '');
  const [phone, setPhone] = useState(user?.phone || '');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!firstName.trim()) {
      Alert.alert('Профиль', 'Введите имя');
      return;
    }
    setSaving(true);
    try {
      await apiRequest(token, 'PUT', '/api/users/me', {
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        phone: phone.trim(),
      });
      Alert.alert('Профиль', 'Сохранено');
    } catch (e) {
      Alert.alert('Ошибка', e.message);
    } finally {
      setSaving(false);
    }
  };

  const field = (label, value, setter, props = {}) => (
    <View style={styles.field}>
      <Text style={textStyles.bodySmall}>{label}</Text>
      <TextInput style={styles.input} accessibilityLabel={label} value={value} onChangeText={setter} {...props} />
    </View>
  );

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="Профиль" navigation={navigation} />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={80}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text style={[textStyles.bodySmall, styles.email]}>{user?.email}</Text>
          {field('Имя', firstName, setFirstName)}
          {field('Фамилия', lastName, setLastName)}
          {field('Телефон', phone, setPhone, { keyboardType: 'phone-pad' })}
          <TouchableOpacity
            style={[buttonStyles.buttonPrimary, styles.button]}
            accessibilityRole="button"
            accessibilityState={{ disabled: saving, busy: saving }}
            onPress={save}
            disabled={saving}
          >
            {saving ? <ActivityIndicator color={colors.text.primaryInverse} /> : <Text style={styles.buttonText}>Сохранить</Text>}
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
  email: { marginBottom: spacing[3] },
  field: { marginBottom: spacing[3] },
  input: {
    borderWidth: 1, borderColor: colors.border.primary, borderRadius: spacing[2],
    padding: spacing[3], marginTop: spacing[1], color: colors.text.primary,
  },
  button: { minHeight: 52, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing[4], paddingVertical: spacing[3], marginTop: spacing[2] },
  buttonText: { color: colors.text.primaryInverse, fontWeight: '600', lineHeight: 22, textAlign: 'center', flexShrink: 1 },
});

export default ProfileScreen;
