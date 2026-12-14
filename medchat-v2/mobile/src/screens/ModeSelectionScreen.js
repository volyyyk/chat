/**
 * MedChat Mobile App - Mode Selection Screen
 * Choose between patient and doctor mode
 */

import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, SafeAreaView } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles } from '../styles/commonStyles';
import ThreadMark from '../components/ThreadMark';

const ModeSelectionScreen = ({ navigation }) => {
  const handlePatientMode = () => {
    navigation.navigate('PatientSetup');
  };

  const handleDoctorMode = () => {
    navigation.navigate('DoctorLogin');
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.content}>
        <View style={styles.header}>
          <ThreadMark size={76} strands={5} animated />
          <Text style={[textStyles.eyebrow, styles.eyebrow]}>
            Loomed · переписка о здоровье
          </Text>
          <Text style={[textStyles.displayTitle, styles.title]}>
            Спокойный разговор
          </Text>
          <Text style={[textStyles.bodySmall, styles.subtitle]}>
            Переписка и вложения хранятся на устройствах собеседников.
          </Text>
        </View>

        <View style={styles.modeContainer}>
          <TouchableOpacity
            style={[styles.modeCard, styles.patientMode]}
            onPress={handlePatientMode}
            accessibilityRole="button"
          >
            <View style={styles.modeIcon}>
              <MaterialIcons name="person-outline" size={22} color={colors.primary[700]} />
            </View>
            <View style={styles.modeCopy}>
              <Text style={[textStyles.h4, styles.modeTitle]}>Я пациент</Text>
              <Text style={[textStyles.bodySmall, styles.modeDescription]}>
                Отсканируйте QR-код врача или откройте ссылку для чата
              </Text>
            </View>
            <MaterialIcons name="chevron-right" size={22} color={colors.text.tertiary} />
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.modeCard}
            onPress={handleDoctorMode}
            accessibilityRole="button"
          >
            <View style={[styles.modeIcon, styles.modeIconQuiet]}>
              <MaterialIcons name="local-hospital" size={22} color={colors.text.secondary} />
            </View>
            <View style={styles.modeCopy}>
              <Text style={[textStyles.h4, styles.modeTitle]}>Я врач</Text>
              <Text style={[textStyles.bodySmall, styles.modeDescription]}>
                Вход в аккаунт или регистрация
              </Text>
            </View>
            <MaterialIcons name="chevron-right" size={22} color={colors.text.tertiary} />
          </TouchableOpacity>
        </View>

        <TouchableOpacity
          style={styles.patientLogin}
          onPress={() => navigation.navigate('PatientLogin')}
        >
          <Text style={styles.patientLoginText}>Уже есть аккаунт пациента? Войти</Text>
        </TouchableOpacity>

        <View style={styles.footer}>
          <Text style={[textStyles.caption, styles.footerText]}>
            Тестовая версия: используйте только синтетические данные.
          </Text>
          <Text style={[textStyles.caption, styles.footerText]}>
            Не используйте приложение для хранения реальных медицинских данных.
          </Text>
        </View>
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background.primary,
  },

  content: {
    flex: 1,
    padding: spacing[6],
    justifyContent: 'center',
  },

  header: {
    alignItems: 'flex-start',
    marginBottom: spacing[8],
  },

  eyebrow: {
    marginTop: spacing[4],
  },

  title: {
    marginTop: spacing[2],
  },

  subtitle: {
    marginTop: spacing[2],
    color: colors.text.secondary,
  },

  modeContainer: {
    gap: spacing[3],
  },

  modeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing[4],
    borderRadius: colors.radius.large,
    borderWidth: 1,
    borderColor: colors.border.primary,
    backgroundColor: colors.surface.primary,
  },

  patientMode: {
    borderColor: colors.primary[300],
  },

  modeIcon: {
    width: 40,
    height: 40,
    borderRadius: colors.radius.small,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.primary[50],
    marginRight: spacing[3],
  },

  modeIconQuiet: {
    backgroundColor: colors.background.secondary,
  },

  modeCopy: {
    flex: 1,
  },

  modeTitle: {
    color: colors.text.primary,
  },

  modeDescription: {
    marginTop: spacing[1],
    color: colors.text.secondary,
  },

  patientLogin: {
    alignSelf: 'flex-start',
    marginTop: spacing[4],
    paddingVertical: spacing[2],
    minHeight: 44,
    justifyContent: 'center',
  },

  patientLoginText: {
    color: colors.primary[700],
    fontSize: 14,
    fontWeight: '600',
  },

  footer: {
    marginTop: spacing[8],
    paddingTop: spacing[4],
    borderTopWidth: 1,
    borderTopColor: colors.border.primary,
  },

  footerText: {
    color: colors.text.tertiary,
    marginVertical: spacing[1],
  },
});

export default ModeSelectionScreen;
