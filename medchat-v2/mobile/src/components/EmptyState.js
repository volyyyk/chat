/**
 * MedChat Mobile App - Empty State Component
 * Reusable empty state component
 */

import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles } from '../styles/commonStyles';
import ThreadMark from './ThreadMark';

const EmptyState = ({
  title = 'Пока ничего нет',
  subtitle = '',
  showButton = false,
  buttonText = '',
  onButtonPress,
  style,
}) => {
  return (
    <View style={[styles.container, style]}>
      <ThreadMark size={64} strands={5} />
      <Text style={[textStyles.displayHeading, styles.title]}>{title}</Text>
      {subtitle ? (
        <Text style={[textStyles.bodySmall, styles.subtitle]}>
          {subtitle}
        </Text>
      ) : null}
      {showButton && buttonText && onButtonPress && (
        <TouchableOpacity
          style={[buttonStyles.buttonPrimary, buttonStyles.buttonMedium, styles.button]}
          onPress={onButtonPress}
        >
          <Text style={buttonStyles.buttonPrimaryText}>{buttonText}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing[6],
  },
  
  title: {
    marginTop: spacing[3],
    textAlign: 'center',
    color: colors.text.primary,
  },
  
  subtitle: {
    marginTop: spacing[2],
    textAlign: 'center',
    color: colors.text.tertiary,
    maxWidth: '80%',
  },
  
  button: {
    marginTop: spacing[4],
  },
});

export default EmptyState;
