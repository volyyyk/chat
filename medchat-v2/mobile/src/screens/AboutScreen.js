import React from 'react';
import { View, Text, StyleSheet, SafeAreaView, ScrollView } from 'react-native';
import ScreenHeader from '../components/ScreenHeader';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, cardStyles } from '../styles/commonStyles';
import config from '../config/config';

const VERSION = '1.0.0';

const AboutScreen = ({ navigation }) => {
  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="О приложении" navigation={navigation} />
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={[textStyles.h2, { marginBottom: spacing[2] }]}>Loomed</Text>
        <Text style={[textStyles.body, { marginBottom: spacing[3] }]}>
          Безопасная телемедицина со сквозным шифрованием. Общайтесь с врачами из дома.
          Храните историю и файлы в одном месте.
        </Text>
        <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.card]}>
          <Text style={[textStyles.bodySmall, { marginBottom: spacing[2] }]}>
            •Сквозное шифрование чатов
          </Text>
          <Text style={[textStyles.bodySmall, { marginBottom: spacing[2] }]}>
            • Отправка файлов в чате
          </Text>
          <Text style={[textStyles.bodySmall, { marginBottom: spacing[2] }]}>
            • Запись на прием к врачу
          </Text>
        </View>
        {config.SUPPORT_EMAIL ? (
          <Text style={[textStyles.bodySmall, { marginTop: spacing[3] }]}>
            Поддержка: {config.SUPPORT_EMAIL}
          </Text>
        ) : null}
        <Text style={[textStyles.bodySmall, { marginTop: spacing[2], color: colors.text.secondary }]}>
          Версия {VERSION}
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  content: { padding: spacing[4] },
  card: { padding: spacing[3], borderRadius: 8 },
});

export default AboutScreen;