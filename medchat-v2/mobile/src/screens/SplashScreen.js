/**
 * MedChat Mobile App - Splash Screen
 * Initial loading screen
 */

import React, { useEffect } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useAuth } from '../hooks/useAuth';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { displayFamily } from '../styles/typography';
import ThreadMark from '../components/ThreadMark';

const SplashScreen = ({ navigation }) => {
  const { isInitialized, isAuthenticated, user } = useAuth();

  useEffect(() => {
    if (isInitialized) {
      // Navigate based on auth state
      if (isAuthenticated) {
        // Check user role and navigate accordingly
        if (user?.role === 'doctor') {
          navigation.replace('DoctorMain');
        } else {
          navigation.replace('PatientMain');
        }
      } else {
        // Check if we need to show onboarding
        navigation.replace('ModeSelection');
      }
    }
  }, [isInitialized, isAuthenticated, user, navigation]);

  return (
    <View style={styles.container}>
      <ThreadMark size={104} strands={5} animated />
      <Text style={styles.wordmark}>Loomed</Text>
      <Text style={styles.caption}>Переписка, которая остаётся между вами</Text>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background.primary,
    paddingHorizontal: spacing[6],
  },
  wordmark: {
    marginTop: spacing[4],
    fontFamily: displayFamily,
    fontSize: 30,
    lineHeight: 36,
    letterSpacing: -0.3,
    color: colors.text.primary,
  },
  caption: {
    marginTop: spacing[2],
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    color: colors.text.tertiary,
  },
});

export default SplashScreen;
