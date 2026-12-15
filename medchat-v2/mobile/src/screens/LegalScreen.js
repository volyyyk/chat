import React from 'react';
import { View, Text, StyleSheet, SafeAreaView, ScrollView } from 'react-native';
import ScreenHeader from '../components/ScreenHeader';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, cardStyles } from '../styles/commonStyles';
import { OFFER_TEXT, PRIVACY_TEXT } from '../content/legal';

const LegalScreen = ({ navigation, route }) => {
  const type = route.params?.type || 'privacy';
  const isOffer = type === 'offer' || type === 'terms';
  const title = isOffer ? 'Публичная оферта' : 'Политика конфиденциальности';
  const body = isOffer ? OFFER_TEXT : PRIVACY_TEXT;

  const bullets = isOffer
    ? [
        'Сервис соединяет пациентов и врачей',
        'Цена консультации устанавливается врачом',
        'Оплата обрабатывается через приложение',
        'Споры разрешаются через службу поддержки в приложении',
      ]
    : [
        'Данные обрабатываются в соответствии с 152-ФЗ',
        'Сообщения зашифрованы end-to-end, сервер не может их прочитать',
        'Псевдонимная регистрация для пациентов',
        'Пользователь может запросить удаление данных',
      ];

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
        <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.card]}>
          <Text style={[textStyles.h2, styles.documentTitle]}>Полный текст</Text>
          <Text style={textStyles.bodySmall}>{body}</Text>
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
  content: {
    padding: spacing[4],
  },
  card: {
    marginBottom: spacing[4],
  },
  documentTitle: { marginBottom: spacing[2] },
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
});

export default LegalScreen;
