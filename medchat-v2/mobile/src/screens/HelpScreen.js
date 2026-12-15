import React from 'react';
import { View, Text, StyleSheet, SafeAreaView, ScrollView } from 'react-native';
import ScreenHeader from '../components/ScreenHeader';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, cardStyles } from '../styles/commonStyles';

const faqs = [
  { q: 'Как начать чат с врачом по QR?', a: 'Отсканируйте QR-код в приложении врача.' },
  { q: 'Как прикрепить файлы?', a: 'Нажмите значок скрепки в поле ввода.' },
  { q: 'Что такое E2E-шифрование?', a: 'Сообщения видны только вам и врачу.' },
  { q: 'Как восстановить чаты на новом устройстве?', a: 'Используйте функцию Transfer в настройках.' },
  { q: 'Как записаться на прием?', a: 'Выберите врача и удобное время в разделе "Запись".' },
  { q: 'Как связаться с поддержкой?', a: 'Откройте «Обратная связь» в разделе «Поддержка» — письмо из приложения придёт в поддержку Loomed.' }
];

const HelpScreen = ({ navigation }) => (
  <SafeAreaView style={styles.container}>
    <ScreenHeader title="Помощь" navigation={navigation} />
    <ScrollView contentContainerStyle={styles.scrollContent}>
      {faqs.map((item, i) => (
        <View key={i} style={[cardStyles.cardBase, cardStyles.cardElevated, styles.card]}>
          <Text style={[textStyles.h2, styles.question]}>{item.q}</Text>
          <Text style={[textStyles.body, styles.answer]}>{item.a}</Text>
        </View>
      ))}
    </ScrollView>
  </SafeAreaView>
);

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  scrollContent: { padding: spacing[4] },
  card: { marginBottom: spacing[3] },
  question: { marginBottom: spacing[2], fontWeight: 'bold' },
  answer: { color: colors.text.secondary }
});

export default HelpScreen;