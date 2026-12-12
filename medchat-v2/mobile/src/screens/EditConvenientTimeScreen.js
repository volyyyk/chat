/**
 * Edit Convenient Time Screen - doctor's response-time text
 * (PUT /api/doctors/:id/working-hours, field convenientResponseTime)
 */

import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, SafeAreaView, ActivityIndicator,
  KeyboardAvoidingView, Platform, ScrollView,
} from 'react-native';
import { Alert } from '../utils/alert';
import { useAuth } from '../hooks/useAuth';
import ScreenHeader from '../components/ScreenHeader';
import { apiRequest } from '../services/apiRequest';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles } from '../styles/commonStyles';

const EditConvenientTimeScreen = ({ navigation }) => {
  const { token, user } = useAuth();
  const doctor = user?.doctorProfile;
  const [text, setText] = useState(doctor?.convenientResponseTime || '');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!doctor?.id) {
      Alert.alert('Ошибка', 'Профиль врача не найден');
      return;
    }
    setSaving(true);
    try {
      await apiRequest(token, 'PUT', '/api/doctors/' + doctor.id + '/working-hours', {
        workingHours: doctor.workingHours || [],
        convenientResponseTime: text.trim(),
      });
      Alert.alert('Готово', 'Сохранено', [{ text: 'OK', onPress: () => navigation.goBack() }]);
    } catch (e) {
      Alert.alert('Ошибка', e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="Удобное время ответа" navigation={navigation} />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={80}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text style={textStyles.bodySmall}>
            Этот текст пациенты видят в вашей карточке, например: «Отвечаю в течение 2 часов с 9:00 до 18:00».
          </Text>
          <TextInput
            style={styles.input}
            accessibilityLabel="Удобное время ответа"
            value={text}
            onChangeText={setText}
            multiline
            maxLength={255}
          />
          <TouchableOpacity style={[buttonStyles.buttonPrimary, styles.button]} onPress={save} disabled={saving}>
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
  input: {
    borderWidth: 1, borderColor: colors.border.primary, borderRadius: spacing[2],
    padding: spacing[3], marginVertical: spacing[3], minHeight: 80, color: colors.text.primary,
  },
  button: { minHeight: 52, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing[4], paddingVertical: spacing[3] },
  buttonText: { color: colors.text.primaryInverse, fontWeight: '600', lineHeight: 22, textAlign: 'center', flexShrink: 1 },
});

export default EditConvenientTimeScreen;
