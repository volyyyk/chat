/**
 * Transactions Screen - doctor transactions (GET /api/payments/doctor/transactions)
 */

import React, { useState, useEffect } from 'react';
import { View, Text, FlatList, StyleSheet, SafeAreaView, ActivityIndicator } from 'react-native';
import { useAuth } from '../hooks/useAuth';
import ScreenHeader from '../components/ScreenHeader';
import { apiRequest } from '../services/apiRequest';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, cardStyles } from '../styles/commonStyles';

const TransactionsScreen = ({ navigation }) => {
  const { token } = useAuth();
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    apiRequest(token, 'GET', '/api/payments/doctor/transactions')
      .then((res) => setItems(res.data || []))
      .catch((e) => setError(e.message));
  }, [token]);

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="Транзакции" navigation={navigation} />
      {error ? (
        <Text style={[textStyles.body, styles.center]}>{error}</Text>
      ) : !items ? (
        <ActivityIndicator style={styles.center} size="large" color={colors.primary[600]} />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(t) => t.id}
          contentContainerStyle={styles.list}
          ListEmptyComponent={<Text style={[textStyles.body, styles.center]}>Транзакций пока нет</Text>}
          renderItem={({ item }) => (
            <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.item]}>
              <View style={styles.itemText}>
                <Text style={textStyles.body}>{item.description || item.type}</Text>
                <Text style={textStyles.bodySmall}>
                  {new Date(item.createdAt).toLocaleString('ru-RU')}
                </Text>
              </View>
              <Text style={textStyles.body}>{item.amount} {item.currency}</Text>
            </View>
          )}
        />
      )}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  center: { marginTop: spacing[6], textAlign: 'center' },
  list: { paddingHorizontal: spacing[4], paddingBottom: spacing[6] },
  item: { flexDirection: 'row', alignItems: 'center', padding: spacing[3], marginBottom: spacing[2] },
  itemText: { flex: 1, marginRight: spacing[2] },
});

export default TransactionsScreen;
