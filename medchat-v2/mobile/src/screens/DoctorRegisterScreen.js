/**
 * MedChat Mobile App - Doctor Register Screen
 * Doctor registration
 */

import React, { useState, useEffect } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, SafeAreaView, TextInput, ActivityIndicator, ScrollView } from 'react-native';
import { Alert } from '../utils/alert';
import { MaterialIcons } from '@expo/vector-icons';
import { useAuth } from '../hooks/useAuth';
import { useForm } from '../hooks/useForm';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles } from '../styles/commonStyles';
import { validationSchemas } from '../hooks/useForm';
import ThreadMark from '../components/ThreadMark';

// Same list the signup endpoint accepts (server/src/validators/auth.js).
const SPECIALTIES = [
  { id: 'therapist', name: 'Терапевт' },
  { id: 'cardiologist', name: 'Кардиолог' },
  { id: 'neurologist', name: 'Невролог' },
  { id: 'pediatrician', name: 'Педиатр' },
  { id: 'endocrinologist', name: 'Эндокринолог' },
  { id: 'gynecologist', name: 'Гинеколог' },
  { id: 'urologist', name: 'Уролог' },
  { id: 'surgeon', name: 'Хирург' },
  { id: 'ophthalmologist', name: 'Офтальмолог' },
  { id: 'dermatologist', name: 'Дерматолог' },
  { id: 'other', name: 'Другое' },
];
const CUSTOM_SPECIALTY_MAX = 100;

const DoctorRegisterScreen = ({ navigation }) => {
  const { registerDoctor, isLoading, error, clearError } = useAuth();
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [selectedSpecialty, setSelectedSpecialty] = useState('');
  const [customSpecialty, setCustomSpecialty] = useState('');
  const [customError, setCustomError] = useState('');

  const { 
    values, 
    errors, 
    touched, 
    isSubmitting, 
    handleChange, 
    handleBlur, 
    handleSubmit,
    setFieldValue,
  } = useForm(
    {
      email: '',
      password: '',
      confirmPassword: '',
      firstName: '',
      lastName: '',
      middleName: '',
      clinicCode: '',
      specialtyId: '',
      phone: '',
      attested: false,
    },
    validationSchemas.doctorRegistration,
    async (values) => {
      if (selectedSpecialty === 'other') {
        const custom = customSpecialty.trim();
        if (custom.length < 2) {
          setCustomError('Укажите вашу профессию или специальность');
          return;
        }
        if (custom.length > CUSTOM_SPECIALTY_MAX) {
          setCustomError(`Слишком длинно — не более ${CUSTOM_SPECIALTY_MAX} символов`);
          return;
        }
      }
      setCustomError('');
      // Prepare data for registration
      const data = {
        email: values.email,
        password: values.password,
        firstName: values.firstName,
        lastName: values.lastName,
        middleName: values.middleName,
        clinicCode: values.clinicCode,
        category: selectedSpecialty,
        customSpecialty: selectedSpecialty === 'other' ? customSpecialty.trim() : undefined,
        phone: values.phone,
        consentGiven: true,
      };

      const result = await registerDoctor(data);

      if (result.success) {
        // Registration successful
        Alert.alert(
          'Успех',
          'Регистрация успешна! Пожалуйста, дождитесь подтверждения от клиники.',
          [
            {
              text: 'OK',
              onPress: () => navigation.replace('DoctorLogin'),
            },
          ]
        );
      }
    }
  );

  // Clear error when screen mounts
  useEffect(() => {
    clearError();
    return () => clearError();
  }, [clearError]);

  // Show error if present
  useEffect(() => {
    if (error) {
      Alert.alert('Ошибка', error);
      clearError();
    }
  }, [error, clearError]);

  // Clinic-code validation is authoritative on the registration endpoint.
  const togglePasswordVisibility = () => {
    setShowPassword(!showPassword);
  };

  const toggleConfirmPasswordVisibility = () => {
    setShowConfirmPassword(!showConfirmPassword);
  };

  const handleSpecialtySelect = (specialtyId) => {
    setSelectedSpecialty(specialtyId);
    setFieldValue('specialtyId', specialtyId);
    setCustomError('');
  };

  const handleLogin = () => {
    navigation.navigate('DoctorLogin');
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <View style={styles.content}>
          {/* Header */}
          <View style={styles.header}>
            <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
              <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
            </TouchableOpacity>
            <Text style={[textStyles.displayHeading, styles.title]}>Регистрация врача</Text>
          </View>

          {/* Logo */}
          <View style={styles.logoContainer}>
            <ThreadMark size={56} strands={3} />
            <Text style={[textStyles.eyebrow, styles.logoEyebrow]}>LOOMED · КАБИНЕТ ВРАЧА</Text>
            <Text style={[textStyles.displayHeading, styles.logoTitle]}>Создайте аккаунт</Text>
          </View>

          {/* Form */}
          <View style={styles.form}>
            {/* Email */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Email *</Text>
              <View style={[styles.inputContainer, touched.email && errors.email && styles.inputError]}>
                <MaterialIcons
                  name="email"
                  size={20}
                  color={colors.text.tertiary}
                  style={styles.inputIcon}
                />
                <TextInput
                  style={[styles.input, textStyles.inputText]}
                  accessibilityLabel="Email"
                  placeholder="Введите email"
                  value={values.email}
                  onChangeText={(text) => handleChange('email', text)}
                  onBlur={() => handleBlur('email')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                />
              </View>
              {touched.email && errors.email && (
                <Text style={[textStyles.caption, styles.errorText]}>{errors.email}</Text>
              )}
            </View>

            {/* Password */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Пароль *</Text>
              <View style={[styles.inputContainer, touched.password && errors.password && styles.inputError]}>
                <MaterialIcons
                  name="lock"
                  size={20}
                  color={colors.text.tertiary}
                  style={styles.inputIcon}
                />
                <TextInput
                  style={[styles.input, textStyles.inputText]}
                  accessibilityLabel="Пароль"
                  placeholder="Введите пароль"
                  value={values.password}
                  onChangeText={(text) => handleChange('password', text)}
                  onBlur={() => handleBlur('password')}
                  secureTextEntry={!showPassword}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <TouchableOpacity
                  style={styles.passwordToggle}
                  onPress={togglePasswordVisibility}
                  accessibilityRole="button"
                  accessibilityLabel={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                  accessibilityState={{ selected: showPassword }}
                >
                  <MaterialIcons
                    name={showPassword ? 'visibility' : 'visibility-off'}
                    size={20}
                    color={colors.text.tertiary}
                  />
                </TouchableOpacity>
              </View>
              <Text style={[textStyles.caption, styles.infoText]}>Минимум 8 символов: заглавная и строчная буквы, цифра и спецсимвол.</Text>
              {touched.password && errors.password && (
                <Text style={[textStyles.caption, styles.errorText]}>{errors.password}</Text>
              )}
            </View>

            {/* Confirm Password */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Подтвердите пароль *</Text>
              <View style={[styles.inputContainer, touched.confirmPassword && errors.confirmPassword && styles.inputError]}>
                <MaterialIcons
                  name="lock"
                  size={20}
                  color={colors.text.tertiary}
                  style={styles.inputIcon}
                />
                <TextInput
                  style={[styles.input, textStyles.inputText]}
                  accessibilityLabel="Подтвердите пароль"
                  placeholder="Подтвердите пароль"
                  value={values.confirmPassword}
                  onChangeText={(text) => handleChange('confirmPassword', text)}
                  onBlur={() => handleBlur('confirmPassword')}
                  secureTextEntry={!showConfirmPassword}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <TouchableOpacity
                  style={styles.passwordToggle}
                  onPress={toggleConfirmPasswordVisibility}
                  accessibilityRole="button"
                  accessibilityLabel={showConfirmPassword ? 'Скрыть пароль' : 'Показать пароль'}
                  accessibilityState={{ selected: showConfirmPassword }}
                >
                  <MaterialIcons
                    name={showConfirmPassword ? 'visibility' : 'visibility-off'}
                    size={20}
                    color={colors.text.tertiary}
                  />
                </TouchableOpacity>
              </View>
              {touched.confirmPassword && errors.confirmPassword && (
                <Text style={[textStyles.caption, styles.errorText]}>{errors.confirmPassword}</Text>
              )}
            </View>

            {/* First Name */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Имя *</Text>
              <View style={[styles.inputContainer, touched.firstName && errors.firstName && styles.inputError]}>
                <MaterialIcons
                  name="person"
                  size={20}
                  color={colors.text.tertiary}
                  style={styles.inputIcon}
                />
                <TextInput
                  style={[styles.input, textStyles.inputText]}
                  accessibilityLabel="Имя"
                  placeholder="Введите имя"
                  value={values.firstName}
                  onChangeText={(text) => handleChange('firstName', text)}
                  onBlur={() => handleBlur('firstName')}
                  autoCapitalize="words"
                  autoCorrect={false}
                />
              </View>
              {touched.firstName && errors.firstName && (
                <Text style={[textStyles.caption, styles.errorText]}>{errors.firstName}</Text>
              )}
            </View>

            {/* Last Name */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Фамилия *</Text>
              <View style={[styles.inputContainer, touched.lastName && errors.lastName && styles.inputError]}>
                <MaterialIcons
                  name="person"
                  size={20}
                  color={colors.text.tertiary}
                  style={styles.inputIcon}
                />
                <TextInput
                  style={[styles.input, textStyles.inputText]}
                  accessibilityLabel="Фамилия"
                  placeholder="Введите фамилию"
                  value={values.lastName}
                  onChangeText={(text) => handleChange('lastName', text)}
                  onBlur={() => handleBlur('lastName')}
                  autoCapitalize="words"
                  autoCorrect={false}
                />
              </View>
              {touched.lastName && errors.lastName && (
                <Text style={[textStyles.caption, styles.errorText]}>{errors.lastName}</Text>
              )}
            </View>

            {/* Middle Name */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Отчество</Text>
              <View style={styles.inputContainer}>
                <MaterialIcons
                  name="person"
                  size={20}
                  color={colors.text.tertiary}
                  style={styles.inputIcon}
                />
                <TextInput
                  style={[styles.input, textStyles.inputText]}
                  accessibilityLabel="Отчество"
                  placeholder="Введите отчество"
                  value={values.middleName}
                  onChangeText={(text) => handleChange('middleName', text)}
                  onBlur={() => handleBlur('middleName')}
                  autoCapitalize="words"
                  autoCorrect={false}
                />
              </View>
            </View>

            {/* Clinic Code */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Код клиники *</Text>
              <View style={[
                styles.inputContainer,
                touched.clinicCode && errors.clinicCode && styles.inputError,
              ]}>
                <MaterialIcons
                  name="business"
                  size={20}
                  color={colors.text.tertiary}
                  style={styles.inputIcon}
                />
                <TextInput
                  style={[styles.input, textStyles.inputText]}
                  accessibilityLabel="Код клиники"
                  placeholder="Введите код клиники"
                  value={values.clinicCode}
                  onChangeText={(text) => handleChange('clinicCode', text.toUpperCase())}
                  onBlur={() => handleBlur('clinicCode')}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  maxLength={20}
                />


              </View>
              {touched.clinicCode && errors.clinicCode && (
                <Text style={[textStyles.caption, styles.errorText]}>{errors.clinicCode}</Text>
              )}
              <Text style={[textStyles.caption, styles.infoText]}>Код клиники проверится при отправке формы.</Text>
            </View>

            {/* Specialty */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Специальность *</Text>
              <Text style={[textStyles.caption, styles.hintText]}>
                Выберите из списка. Если вашей специальности нет — нажмите «Другое».
              </Text>
              {touched.specialtyId && errors.specialtyId && (
                <Text style={[textStyles.caption, styles.errorText]}>{errors.specialtyId}</Text>
              )}

              {/* Specialty options */}
              <View style={styles.optionsContainer}>
                {SPECIALTIES.map((specialty) => {
                  const selected = selectedSpecialty === specialty.id;
                  return (
                    <TouchableOpacity
                      key={specialty.id}
                      style={[styles.option, selected && styles.optionSelected]}
                      onPress={() => handleSpecialtySelect(specialty.id)}
                      accessibilityRole="button"
                      accessibilityLabel={`Специальность: ${specialty.name}`}
                      accessibilityState={{ selected }}
                    >
                      <Text style={[
                        textStyles.bodySmall,
                        selected ? styles.optionTextSelected : styles.optionText,
                      ]}>
                        {specialty.name}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              {selectedSpecialty === 'other' && (
                <View style={styles.customField}>
                  <Text style={[textStyles.label, styles.label]}>Ваша профессия или специальность</Text>
                  <View style={[styles.inputContainer, !!customError && styles.inputError]}>
                    <MaterialIcons
                      name="edit"
                      size={20}
                      color={colors.text.tertiary}
                      style={styles.inputIcon}
                    />
                    <TextInput
                      style={[styles.input, textStyles.inputText]}
                      accessibilityLabel="Ваша профессия или специальность"
                      placeholder="Например: медицинский физик"
                      value={customSpecialty}
                      onChangeText={(text) => { setCustomSpecialty(text); if (customError) setCustomError(''); }}
                      maxLength={CUSTOM_SPECIALTY_MAX}
                    />
                  </View>
                  {!!customError && (
                    <Text style={[textStyles.caption, styles.errorText]} accessibilityRole="alert">{customError}</Text>
                  )}
                </View>
              )}
            </View>

            {/* Phone */}
            <View style={styles.field}>
              <Text style={[textStyles.label, styles.label]}>Телефон</Text>
              <View style={styles.inputContainer}>
                <MaterialIcons
                  name="phone"
                  size={20}
                  color={colors.text.tertiary}
                  style={styles.inputIcon}
                />
                <TextInput
                  style={[styles.input, textStyles.inputText]}
                  accessibilityLabel="Телефон"
                  placeholder="Введите телефон"
                  value={values.phone}
                  onChangeText={(text) => handleChange('phone', text)}
                  onBlur={() => handleBlur('phone')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="phone-pad"
                />
              </View>
            </View>

            {/* Consent */}
            <TouchableOpacity
              style={styles.consentRow}
              onPress={() => handleChange('attested', !values.attested)}
              onBlur={() => handleBlur('attested')}
              accessibilityRole="checkbox"
              accessibilityLabel="Подтверждаю: я практикующий врач этой клиники и данные в заявке верны"
              accessibilityState={{ checked: !!values.attested }}
            >
              <MaterialIcons
                name={values.attested ? 'check-box' : 'check-box-outline-blank'}
                size={24}
                color={touched.attested && errors.attested ? colors.error[500] : colors.primary[600]}
              />
              <Text style={[textStyles.bodySmall, styles.consentText]}>
                Подтверждаю: я практикующий врач этой клиники и данные в заявке верны.
              </Text>
            </TouchableOpacity>
            {touched.attested && errors.attested && (
              <Text style={[textStyles.caption, styles.errorText]} accessibilityRole="alert">{errors.attested}</Text>
            )}

            {/* Submit button */}
            <TouchableOpacity
              style={[buttonStyles.buttonPrimary, buttonStyles.buttonMedium, styles.submitButton]}
              onPress={handleSubmit}
              disabled={isSubmitting || isLoading}
              accessibilityRole="button"
              accessibilityLabel="Зарегистрироваться"
              accessibilityState={{ disabled: isSubmitting || isLoading, busy: isSubmitting }}
            >
              {isSubmitting ? (
                <ActivityIndicator size="small" color={colors.text.primaryInverse} />
              ) : (
                <Text style={buttonStyles.buttonPrimaryText}>Зарегистрироваться</Text>
              )}
            </TouchableOpacity>

            {/* Login link */}
            <View style={styles.loginContainer}>
              <Text style={[textStyles.bodySmall, styles.loginText]}>
                Уже есть аккаунт?
              </Text>
              <TouchableOpacity onPress={handleLogin}>
                <Text style={[textStyles.link, styles.loginLink]}>Войти</Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* Info */}
          <View style={styles.infoContainer}>
            <MaterialIcons name="info" size={16} color={colors.text.tertiary} />
            <Text style={[textStyles.caption, styles.infoText]}>
              После регистрации дождитесь подтверждения от клиники
            </Text>
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background.primary,
  },
  
  scrollContent: {
    flexGrow: 1,
    padding: spacing[4],
    paddingBottom: spacing[6],
  },
  
  content: {
    flex: 1,
  },
  
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: spacing[4],
  },
  
  backButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing[2],
  },
  
  title: {
    color: colors.text.primary,
  },
  
  logoContainer: {
    alignItems: 'center',
    marginBottom: spacing[4],
  },
  
  logoTitle: {
    marginTop: spacing[1],
    color: colors.text.primary,
  },

  logoEyebrow: {
    marginTop: spacing[3],
  },
  
  form: {
    flex: 1,
  },
  
  field: {
    marginBottom: spacing[4],
  },
  
  label: {
    marginBottom: spacing[2],
    color: colors.text.primary,
  },
  
  inputContainer: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.border.primary,
    borderRadius: spacing[2],
    paddingHorizontal: spacing[3],
  },
  
  inputIcon: {
    marginRight: spacing[2],
  },
  
  input: {
    flex: 1,
    minHeight: 48,
    paddingVertical: spacing[2],
    color: colors.text.primary,
  },
  
  inputError: {
    borderColor: colors.error[500],
  },
  
  inputSuccess: {
    borderColor: colors.success[500],
  },
  
  inputErrorIcon: {
    marginLeft: spacing[1],
  },
  
  inputSuccessIcon: {
    marginLeft: spacing[1],
  },
  
  selectContainer: {
    justifyContent: 'space-between',
  },
  
  placeholderText: {
    color: colors.text.tertiary,
  },
  
  passwordToggle: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  
  errorText: {
    marginTop: spacing[1],
    color: colors.text.danger,
  },
  
  successText: {
    marginTop: spacing[1],
    color: colors.text.success,
  },
  
  optionsContainer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: spacing[1],
    gap: spacing[1],
  },
  
  hintText: {
    marginBottom: spacing[2],
    color: colors.text.tertiary,
  },

  customField: {
    marginTop: spacing[3],
  },

  consentRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing[2],
    marginBottom: spacing[2],
  },

  consentText: {
    flex: 1,
    color: colors.text.secondary,
  },

  option: {
    minHeight: 44,
    justifyContent: 'center',
    paddingVertical: spacing[2],
    paddingHorizontal: spacing[3],
    borderWidth: 1,
    borderColor: colors.border.primary,
    borderRadius: spacing[2],
  },
  
  optionSelected: {
    backgroundColor: colors.primary[50],
    borderColor: colors.primary[500],
  },
  
  optionText: {
    color: colors.text.secondary,
  },
  
  optionTextSelected: {
    color: colors.primary[600],
  },
  
  submitButton: {
    marginTop: spacing[2],
    marginBottom: spacing[4],
  },
  
  loginContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
    marginTop: spacing[2],
    paddingTop: spacing[3],
    borderTopWidth: 1,
    borderTopColor: colors.border.primary,
  },
  
  loginText: {
    color: colors.text.secondary,
  },
  
  loginLink: {
    marginLeft: spacing[2],
    paddingVertical: spacing[1],
    color: colors.primary[600],
  },
  
  infoContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: spacing[4],
  },
  
  infoText: {
    marginTop: spacing[1],
    color: colors.text.tertiary,
    lineHeight: 18,
  },
});

export default DoctorRegisterScreen;
