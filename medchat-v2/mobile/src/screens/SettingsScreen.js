/**
 * MedChat Mobile App - Settings Screen
 * Application settings
 */

import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, SafeAreaView, ScrollView, Switch } from 'react-native';
import { Alert } from '../utils/alert';
import { MaterialIcons } from '@expo/vector-icons';
import { useAuth } from '../hooks/useAuth';
import { useTheme } from '../context/ThemeContext';
import { useNotifications } from '../hooks/useNotifications';
import { database } from '../services/database';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, cardStyles } from '../styles/commonStyles';
import config from '../config/config';
import { paymentService } from '../services/paymentService';

const SettingsScreen = ({ navigation }) => {
  const { user, token, logout } = useAuth();
  const [topupBusy, setTopupBusy] = useState(false);
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const { settings, configureSettings, getSettings } = useNotifications();
  const [notificationSettings, setNotificationSettings] = useState({
    newMessage: true,
    appointmentReminder: true,
    fileUpload: true,
    system: true,
    sound: true,
    vibration: true,
  });
  const [convenientTime, setConvenientTime] = useState(config.DEFAULT_CONVENIENT_TIME);
  const [isLoading, setIsLoading] = useState(true);

  // Load settings
  useEffect(() => {
    const loadSettings = async () => {
      try {
        setIsLoading(true);
        
        // Load notification settings
        const savedSettings = await getSettings();
        if (savedSettings) {
          setNotificationSettings({
            newMessage: savedSettings.newMessage !== false,
            appointmentReminder: savedSettings.appointmentReminder !== false,
            fileUpload: savedSettings.fileUpload !== false,
            system: savedSettings.system !== false,
            sound: savedSettings.sound !== false,
            vibration: savedSettings.vibration !== false,
          });
        }

        // Load convenient time (for doctors)
        if (user?.role === 'doctor') {
          const saved = await database.getSetting('convenientTime', null).catch(() => null);
          setConvenientTime(saved || user?.convenientTime || config.DEFAULT_CONVENIENT_TIME);
        }
      } catch (err) {
        console.error('Error loading settings:', err);
      } finally {
        setIsLoading(false);
      }
    };

    loadSettings();
  }, [getSettings, user]);

  // Save notification settings
  const handleNotificationToggle = useCallback(async (key, value) => {
    const newSettings = { ...notificationSettings, [key]: value };
    setNotificationSettings(newSettings);

    try {
      await configureSettings(newSettings);
    } catch (err) {
      console.error('Error saving notification settings:', err);
      // Revert if error
      setNotificationSettings({ ...notificationSettings, [key]: !value });
    }
  }, [notificationSettings, configureSettings]);

  // Navigate to profile
  const handleProfilePress = useCallback(() => {
    navigation.navigate('Profile');
  }, [navigation]);

  // Navigate to backup
  const handleBackupPress = useCallback(() => {
    navigation.navigate('Backup');
  }, [navigation]);

  // Navigate to balance
  const handleBalancePress = useCallback(() => {
    navigation.navigate('Balance');
  }, [navigation]);

  // Navigate to notifications settings
  const handleNotificationsPress = useCallback(() => {
    navigation.navigate('NotificationsSettings');
  }, [navigation]);

  // Navigate to legal
  const handleLegalPress = useCallback((type) => {
    navigation.navigate('Legal', { type });
  }, [navigation]);

  // Handle logout
  const handleLogout = useCallback(async () => {
    Alert.alert(
      'Выход',
      'Вы уверены, что хотите выйти?',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Выйти',
          style: 'destructive',
          onPress: async () => {
            await logout();
            navigation.replace('ModeSelection');
          },
        },
      ]
    );
  }, [logout, navigation]);

  // Render section
  const renderSection = useCallback((title, children) => {
    return (
      <View style={styles.section}>
        <Text style={[textStyles.h5, styles.sectionTitle]}>{title}</Text>
        {children}
      </View>
    );
  }, []);

  // Render setting item
  const renderSettingItem = useCallback((icon, title, subtitle, onPress, disabled = false) => {
    return (
      <TouchableOpacity
        style={[cardStyles.cardBase, styles.settingItem, disabled && styles.settingItemDisabled]}
        onPress={onPress}
        disabled={disabled}
      >
        <View style={styles.settingIcon}>
          <MaterialIcons name={icon} size={24} color={colors.text.secondary} />
        </View>
        <View style={styles.settingInfo}>
          <Text style={[textStyles.body, styles.settingTitle]}>{title}</Text>
          {subtitle && (
            <Text style={[textStyles.caption, styles.settingSubtitle]}>{subtitle}</Text>
          )}
        </View>
        <MaterialIcons name="chevron-right" size={24} color={colors.text.tertiary} />
      </TouchableOpacity>
    );
  }, []);

  // Render toggle setting
  const renderToggleSetting = useCallback((icon, title, subtitle, value, onToggle, disabled = false) => {
    return (
      <View style={[cardStyles.cardBase, styles.settingItem, disabled && styles.settingItemDisabled]}>
        <View style={styles.settingIcon}>
          <MaterialIcons name={icon} size={24} color={colors.text.secondary} />
        </View>
        <View style={styles.settingInfo}>
          <Text style={[textStyles.body, styles.settingTitle]}>{title}</Text>
          {subtitle && (
            <Text style={[textStyles.caption, styles.settingSubtitle]}>{subtitle}</Text>
          )}
        </View>
        <Switch
          value={value}
          onValueChange={onToggle}
          disabled={disabled}
          trackColor={{ false: colors.border.tertiary, true: colors.primary[600] }}
          thumbColor={value ? colors.primary[600] : colors.border.tertiary}
        />
      </View>
    );
  }, []);

  // Render doctor-specific settings
  const renderDoctorSettings = useCallback(() => {
    if (user?.role !== 'doctor') return null;

    return (
      <>
        {renderSection('Рабочее время', (
          <View style={styles.convenientTimeContainer}>
            <View style={styles.convenientTimeInfo}>
              <MaterialIcons name="schedule" size={24} color={colors.text.secondary} />
              <View style={styles.convenientTimeText}>
                <Text style={[textStyles.body, styles.convenientTimeTitle]}>
                  Удобное время для ответов
                </Text>
                <Text style={[textStyles.caption, styles.convenientTimeValue]}>
                  {convenientTime}
                </Text>
              </View>
            </View>
            <TouchableOpacity
              style={styles.convenientTimeEdit}
              onPress={() => navigation.navigate('EditConvenientTime')}
            >
              <Text style={[textStyles.link, styles.editLink]}>Изменить</Text>
            </TouchableOpacity>
          </View>
        ))}

        {renderSection('Финансы', (
          <>
            {renderSettingItem('account-balance-wallet', 'Баланс', 'Управление балансом', handleBalancePress)}
            {renderSettingItem('receipt', 'Транзакции', 'История транзакций', () => navigation.navigate('Transactions'))}
          </>
        ))}

        {renderSection('Управление', (
          <>
            {renderSettingItem('qr-code', 'Мой QR-код', 'Сгенерировать QR-код для пациентов', () => navigation.navigate('QRCode'))}
            {renderSettingItem('group', 'Пациенты', 'Список всех пациентов', () => navigation.navigate('Patients'))}
            {renderSettingItem('backup', 'Экспорт/Импорт', 'Экспорт и импорт данных', handleBackupPress)}
            {renderSettingItem('phone-android', 'Сопряжение устройств', 'Перенести ключ и чаты на новое устройство по QR', () => navigation.navigate('DevicePairing'))}
          </>
        ))}

        {renderSection('Клинические инструменты', (
          <>
            {renderSettingItem('people-outline', 'Приёмная', 'Очередь пациентов и вызов на приём', () => navigation.navigate('WaitingRoom'))}
            {renderSettingItem('auto-awesome', 'ИИ-инструменты', 'Выжимка переписки, расшифровка голоса, черновик рецепта', () => navigation.navigate('AiTools'))}
          </>
        ))}
      </>
    );
  }, [user, convenientTime, navigation, handleBalancePress, handleBackupPress]);

  // Render patient-specific settings
  const renderPatientSettings = useCallback(() => {
    if (user?.role !== 'patient') return null;

    return (
      <>
        {renderSection('Чаты', (
          <>
            {renderSettingItem('qr-code-scanner', 'Отсканировать QR', 'Добавить новый чат', () => navigation.navigate('PatientSetup'))}
            {renderSettingItem('chat', 'Все чаты', 'Список всех чатов', () => navigation.navigate('Chats'))}
            {renderSettingItem('phone-android', 'Сопряжение устройств', 'Перенести ключ и чаты на новое устройство по QR', () => navigation.navigate('DevicePairing'))}
          </>
        ))}

        {renderSection('Здоровье', (
          <>
            {renderSettingItem('people-outline', 'Приёмная', 'Встать в очередь к врачу онлайн', () => navigation.navigate('WaitingRoom'))}
            {renderSettingItem('monitor-heart', 'Показатели здоровья', 'Давление, пульс, сахар, вес', () => navigation.navigate('Vitals'))}
            {renderSettingItem('auto-awesome', 'ИИ-инструменты', 'Выжимка переписки и расшифровка голосовых', () => navigation.navigate('AiTools'))}
          </>
        ))}
      </>
    );
  }, [user, navigation]);

  // Main render
  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Header */}
        <View style={styles.header}>
          <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
            <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
          </TouchableOpacity>
          <Text style={[textStyles.displayHeading, styles.headerTitle]}>Настройки</Text>
        </View>

        {/* User info */}
        <View style={styles.userInfoContainer}>
          <View style={styles.userInfo}>
            <View style={styles.userInfoAvatar}>
              <MaterialIcons name="account-circle" size={48} color={colors.primary[600]} />
            </View>
            <View style={styles.userInfoText}>
              <Text style={[textStyles.h4, styles.userInfoName]} numberOfLines={2}>
                {user ? `${user.lastName || ''} ${user.firstName || ''}`.trim() || 'Пользователь' : 'Пользователь'}
              </Text>
              <Text style={[textStyles.bodySmall, styles.userInfoRole]}>
                {user?.role === 'doctor' ? 'Врач' : 'Пациент'}
              </Text>
            </View>
          </View>
        </View>

        {renderSettingItem('person', 'Профиль', 'Управление профилем', handleProfilePress)}
        {renderSettingItem('bug-report', 'Диагностика и Trace', 'Журнал событий, проверка и экспорт отчёта', () => navigation.navigate('Diagnostics'))}

        {/* Appearance: светлая, тёмная или системная тема */}
        {renderSection('Оформление', (
          <View style={[cardStyles.cardBase, styles.themeCard]}>
            <Text style={[textStyles.bodySmall, styles.themeHint]}>
              Светлая, тёмная или как в системе.
            </Text>
            <View style={styles.themeOptions}>
              {[
                { value: 'light', label: 'Светлая' },
                { value: 'dark', label: 'Тёмная' },
                { value: 'system', label: 'Как в системе' },
              ].map((option) => (
                <TouchableOpacity
                  key={option.value}
                  style={[styles.themeOption, themeMode === option.value && styles.themeOptionActive]}
                  onPress={() => setThemeMode(option.value)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: themeMode === option.value }}
                >
                  <Text style={[
                    textStyles.bodySmall,
                    styles.themeOptionText,
                    themeMode === option.value && styles.themeOptionTextActive,
                  ]}>
                    {option.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ))}

        {/* Notifications section */}
        {renderSection('Уведомления', (
          <>
            {renderToggleSetting(
              'notifications',
              'Новые сообщения',
              'Получать уведомления о новых сообщениях',
              notificationSettings.newMessage,
              (value) => handleNotificationToggle('newMessage', value)
            )}
            {renderToggleSetting(
              'event',
              'Напоминания о записях',
              'Получать напоминания о предстоящих записях',
              notificationSettings.appointmentReminder,
              (value) => handleNotificationToggle('appointmentReminder', value)
            )}
            {renderToggleSetting(
              'attach-file',
              'Новые файлы',
              'Получать уведомления о новых файлах',
              notificationSettings.fileUpload,
              (value) => handleNotificationToggle('fileUpload', value)
            )}
            {renderToggleSetting(
              'system-update',
              'Системные уведомления',
              'Получать системные уведомления',
              notificationSettings.system,
              (value) => handleNotificationToggle('system', value)
            )}
            
            <TouchableOpacity
              style={[cardStyles.cardBase, styles.settingItem]}
              onPress={handleNotificationsPress}
            >
              <View style={styles.settingIcon}>
                <MaterialIcons name="notifications" size={24} color={colors.text.secondary} />
              </View>
              <View style={styles.settingInfo}>
                <Text style={[textStyles.body, styles.settingTitle]}>Настройки уведомлений</Text>
                <Text style={[textStyles.caption, styles.settingSubtitle]}>
                  Звук, вибрация и другие параметры
                </Text>
              </View>
              <MaterialIcons name="chevron-right" size={24} color={colors.text.tertiary} />
            </TouchableOpacity>
          </>
        ))}

        {renderDoctorSettings()}
        {renderPatientSettings()}

        {/* Test balance section */}
        {user?.role !== 'guest' && renderSection('Тестовый баланс', (
          <>
            <Text style={[textStyles.caption, styles.settingSubtitle, { marginBottom: spacing[2] }]}>
              Имитация оплаты на сервере: создаётся платёж с чеком и начисляется 1000 ₽.
              Деньги вымышленные — реальная оплата не проводится.
            </Text>
            <TouchableOpacity
              style={[buttonStyles.buttonPrimary, { opacity: topupBusy ? 0.6 : 1 }]}
              disabled={topupBusy}
              onPress={async () => {
                setTopupBusy(true);
                const res = await paymentService.testTopUp(token);
                setTopupBusy(false);
                if (res.success) {
                  const receiptNo = res.payment && res.payment.receipt ? res.payment.receipt.number : '';
                  const available = res.balance && res.balance.available != null
                    ? `${Number(res.balance.available).toLocaleString('ru-RU')} ₽`
                    : '';
                  Alert.alert(
                    'Платёж проведён (имитация)',
                    `Зачислено +${res.payment ? res.payment.amount : 1000} ₽` +
                      (receiptNo ? `, чек №${receiptNo}` : '') +
                      (available ? `\nБаланс: ${available}` : '')
                  );
                } else {
                  Alert.alert('Ошибка', res.message || 'Не удалось провести тестовый платёж');
                }
              }}
            >
              <Text style={buttonStyles.buttonPrimaryText}>
                {topupBusy ? 'Проводим платёж...' : '+1000 ₽'}
              </Text>
            </TouchableOpacity>
          </>
        ))}

        {/* Legal section */}
        {renderSection('Правовая информация', (
          <>
            {renderSettingItem(
              'description',
              'Пользовательское соглашение',
              'Условия использования приложения',
              () => handleLegalPress('terms')
            )}
            {renderSettingItem(
              'privacy-tip',
              'Политика конфиденциальности',
              'Как мы обрабатываем ваши данные',
              () => handleLegalPress('privacy')
            )}
            {renderSettingItem(
              'gavel',
              'Оферта',
              'Договор оферты',
              () => handleLegalPress('offer')
            )}
          </>
        ))}

        {/* About section */}
        {renderSection('О приложении', (
          <>
            {renderSettingItem(
              'info',
              'О Loomed',
              `Версия ${config.APP_VERSION}`,
              () => navigation.navigate('About')
            )}
            {renderSettingItem(
              'help',
              'Справка',
              'Часто задаваемые вопросы',
              () => navigation.navigate('Help')
            )}
            {renderSettingItem(
              'feedback',
              'Обратная связь',
              'Сообщить о проблеме или предложить идею',
              () => navigation.navigate('Feedback')
            )}
          </>
        ))}

        {/* Logout */}
        <View style={styles.logoutContainer}>
          <TouchableOpacity
            style={[cardStyles.cardBase, styles.logoutButton]}
            onPress={handleLogout}
          >
            <View style={styles.settingIcon}>
              <MaterialIcons name="logout" size={24} color={colors.error[500]} />
            </View>
            <Text style={[textStyles.body, styles.logoutText]}>Выйти</Text>
          </TouchableOpacity>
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
    padding: spacing[4],
    paddingTop: spacing[6],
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
  
  headerTitle: {
    color: colors.text.primary,
  },
  
  userInfoContainer: {
    marginBottom: spacing[4],
  },
  
  userInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: spacing[16],
    padding: spacing[3],
    backgroundColor: colors.surface.primary,
    borderRadius: spacing[3],
    borderWidth: 1,
    borderColor: colors.border.primary,
  },
  
  userInfoAvatar: {
    marginRight: spacing[3],
  },
  
  userInfoText: {
    flex: 1,
    minWidth: 0,
  },
  
  userInfoName: {
    color: colors.text.primary,
  },
  
  userInfoRole: {
    color: colors.text.secondary,
    marginTop: spacing[0.5],
  },
  
  section: {
    marginBottom: spacing[4],
  },
  
  sectionTitle: {
    marginBottom: spacing[2],
    color: colors.text.secondary,
  },
  
  settingItem: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: spacing[14],
    paddingVertical: spacing[3],
    paddingHorizontal: spacing[3],
    marginBottom: spacing[2],
  },
  
  settingItemDisabled: {
    opacity: 0.5,
  },
  
  settingIcon: {
    marginRight: spacing[2],
  },
  
  settingInfo: {
    flex: 1,
    minWidth: 0,
    marginRight: spacing[2],
  },
  
  settingTitle: {
    color: colors.text.primary,
  },
  
  settingSubtitle: {
    color: colors.text.tertiary,
    marginTop: spacing[0.5],
  },
  
  convenientTimeContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: spacing[14],
    padding: spacing[3],
    backgroundColor: colors.surface.primary,
    borderRadius: spacing[3],
    borderWidth: 1,
    borderColor: colors.border.primary,
  },
  
  convenientTimeInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  
  convenientTimeText: {
    marginLeft: spacing[2],
  },
  
  convenientTimeTitle: {
    color: colors.text.primary,
  },
  
  convenientTimeValue: {
    color: colors.text.secondary,
    marginTop: spacing[0.5],
  },
  
  convenientTimeEdit: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing[2],
    marginLeft: spacing[2],
  },
  
  editLink: {
    color: colors.primary[600],
  },
  
  logoutContainer: {
    marginBottom: spacing[4],
  },
  
  logoutButton: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: spacing[14],
    paddingVertical: spacing[3],
    paddingHorizontal: spacing[3],
    backgroundColor: colors.error[50],
    borderWidth: 1,
    borderColor: colors.error[200],
    borderRadius: spacing[3],
  },
  
  logoutText: {
    color: colors.error[600],
  },
  themeCard: {
    padding: spacing[3],
    gap: spacing[3],
    borderRadius: spacing[3],
  },
  themeHint: {
    color: colors.text.secondary,
  },
  themeOptions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing[2],
  },
  themeOption: {
    flexGrow: 1,
    flexBasis: spacing[24],
    minHeight: 44,
    paddingVertical: spacing[2],
    paddingHorizontal: spacing[2],
    borderRadius: spacing[2],
    borderWidth: 1,
    borderColor: colors.border.primary,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background.secondary,
  },
  themeOptionActive: {
    borderColor: colors.primary[600],
    backgroundColor: colors.primary[50],
  },
  themeOptionText: {
    color: colors.text.secondary,
    fontWeight: '600',
  },
  themeOptionTextActive: {
    color: colors.primary[700],
  },
});

export default SettingsScreen;
