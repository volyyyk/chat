import React from 'react';
import { View, Text, StyleSheet, SafeAreaView, ScrollView, TouchableOpacity, Linking } from 'react-native';
import ScreenHeader from '../components/ScreenHeader';
import { Alert } from '../utils/alert';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, cardStyles } from '../styles/commonStyles';

const LegalScreen = ({ navigation, route }) => {
  const type = route.params?.type || 'privacy';
  const isOffer = type === 'offer' || type === 'terms';
  const title = isOffer ? 'Публичная оферта' : 'Политика конфиденциальности';
  const url = isOffer ? 'https://medchat.example.com/docs/OFFER.md' : 'https://medchat.example.com/docs/PRIVACY_POLICY.md';

  const bullets = isOffer
    ? [
        'Сервис соединяет пациентов и врачей',
        'Цена консультации устанавливается врачом',
        'Оплата обрабатывается через приложение',
        'Разрешение споров через support@medchat.ru',
      ]
    : [
        'Данные обрабатываются в соответствии с 152-ФЗ',
        'Сообщения зашифрованы end-to-end, сервер не может их прочитать',
        'Псевдонимная регистрация для пациентов',
        'Пользователь может запросить удаление данных',
      ];

  const openDocument = () => {
    Linking.openURL(url).catch(() => Alert.alert('Не удалось открыть документ'));
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title={title} navigation={navigation} />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.card]}>
          {bullets.map((bullet, index) => (
            <View key={index} style={styles.bulletItem}>
              <View style={styles.bulletDot} />
              <Text style={textStyles.bodySmall}>{bullet}</Text>
            </View>
          ))}
        </View>
        <TouchableOpacity onPress={openDocument} style={styles.linkButton}>
          <Text style={textStyles.link}>Открыть полный текст</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background.primary,
  },
  content: {
    padding: spacing[4],
  },
  card: {
    marginBottom: spacing[4],
  },
  bulletItem: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginBottom: spacing[2],
  },
  bulletDot: {
    width: spacing[2],
    height: spacing[2],
    borderRadius: spacing[1],
    backgroundColor: colors.primary[600],
    marginRight: spacing[2],
    marginTop: spacing[1],
  },
  linkButton: { minHeight: 44, justifyContent: 'center', paddingVertical: spacing[2],
    padding: spacing[2],
  },
});

export default LegalScreen;