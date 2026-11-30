/**
 * Balance Screen - doctor balance (GET /api/payments/doctor/balance)
 */

import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, SafeAreaView, ActivityIndicator, TouchableOpacity } from 'react-native';
import { useAuth } from '../hooks/useAuth';
import ScreenHeader from '../components/ScreenHeader';
import { apiRequest } from '../services/apiRequest';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, cardStyles } from '../styles/commonStyles';

const BalanceScreen = ({ navigation }) => {
  const { token } = useAuth();
  const [balance, setBalance] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    apiRequest(token, 'GET', '/api/payments/doctor/balance')
      .then((res) => setBalance(res.data))
      .catch((e) => setError(e.message));
  }, [token]);

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="Баланс" navigation={navigation} />
      {error ? (
        <Text style={[textStyles.body, styles.center]}>{error}</Text>
      ) : !balance ? (
        <ActivityIndicator style={styles.center} size="large" color={colors.primary[600]} />
      ) : (
        <View style={styles.content}>
          <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.card]}>
            <Text style={textStyles.bodySmall}>Доступно</Text>
            <Text style={textStyles.h2}>{balance.available} {balance.currency}</Text>
            <Text style={textStyles.bodySmall}>В резерве: {balance.reserved} {balance.currency}</Text>
          </View>
          <TouchableOpacity onPress={() => navigation.navigate('Transactions')} style={styles.transactionsButton}>
            <Text style={textStyles.link}>История транзакций</Text>
          </TouchableOpacity>
        </View>
      )}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  center: { marginTop: spacing[6], textAlign: 'center' },
  content: { padding: spacing[4] },
  card: { padding: spacing[4], marginBottom: spacing[4] },
  transactionsButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing[2] },
});

export default BalanceScreen;
