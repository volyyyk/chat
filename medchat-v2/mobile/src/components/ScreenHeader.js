/**
 * ScreenHeader - back button + title, shared by simple screens
 */

import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles } from '../styles/commonStyles';
import { displayFamily } from '../styles/typography';

const ScreenHeader = ({ title, navigation }) => (
  <View style={styles.header}>
    <TouchableOpacity
      onPress={() => (navigation.canGoBack() ? navigation.goBack() : null)}
      style={styles.backButton}
      accessibilityRole="button"
      accessibilityLabel="Назад"
    >
      <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
    </TouchableOpacity>
    <Text style={[textStyles.h4, styles.title]}>{title}</Text>
  </View>
);

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: spacing[4], paddingTop: spacing[4], paddingBottom: spacing[2],
  },
  backButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing[1],
    marginLeft: -spacing[2],
  },
  title: { color: colors.text.primary, fontFamily: displayFamily, fontWeight: '600' },
});

export default ScreenHeader;
