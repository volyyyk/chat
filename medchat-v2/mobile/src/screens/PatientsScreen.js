/**
 * Patients Screen - doctor's patients (GET /api/doctors/:id/patients)
 */

import React, { useState, useEffect } from 'react';
import { View, Text, FlatList, StyleSheet, SafeAreaView, ActivityIndicator } from 'react-native';
import { useAuth } from '../hooks/useAuth';
import ScreenHeader from '../components/ScreenHeader';
import { apiRequest } from '../services/apiRequest';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, cardStyles } from '../styles/commonStyles';

const PatientsScreen = ({ navigation }) => {
  const { token, user } = useAuth();
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const doctorId = user?.doctorProfile?.id || user?.doctorId;

  useEffect(() => {
    if (!doctorId) {
      setError('Профиль врача не найден');
      return;
    }
    apiRequest(token, 'GET', '/api/doctors/' + doctorId + '/patients')
      .then((res) => setItems(res.data || []))
      .catch((e) => setError(e.message));
  }, [token, doctorId]);

  return (
    <SafeAreaView style={styles.container}>
      <ScreenHeader title="Пациенты" navigation={navigation} />
      {error ? (
        <Text style={[textStyles.body, styles.center]}>{error}</Text>
      ) : !items ? (
        <ActivityIndicator style={styles.center} size="large" color={colors.primary[600]} />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(p) => p.id}
          contentContainerStyle={styles.list}
          ListEmptyComponent={<Text style={[textStyles.body, styles.center]}>Пациентов пока нет</Text>}
          renderItem={({ item }) => (
            <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.item]}>
              <Text style={textStyles.body}>
                {[item.user?.lastName, item.user?.firstName].filter(Boolean).join(' ') || item.user?.email}
              </Text>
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
  item: { padding: spacing[3], marginBottom: spacing[2] },
});

export default PatientsScreen;
