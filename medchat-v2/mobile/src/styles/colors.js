/**
 * MedChat Mobile App - Color Palette
 * Color definitions for the application
 */

// Primary colors
const primary = {
  50: '#E9F1ED',
  100: '#DCE9E2',
  200: '#BFD8CC',
  300: '#9AC2B1',
  400: '#6FA491',
  500: '#4A8672',
  600: '#2F6B5A',
  700: '#245A4B',
  800: '#1E4A3D',
  900: '#183B31',
  950: '#102A23',
};

// Secondary colors (тёплый камень — для подложек, не для акцента)
const secondary = {
  50: '#F6F2E9',
  100: '#EFEAE0',
  200: '#E2DBCE',
  300: '#CFC7B8',
  400: '#A9A192',
  500: '#7C776C',
  600: '#5E5A52',
  700: '#46433D',
  800: '#2E2C28',
  900: '#1B211F',
  950: '#121614',
};

// Success colors (тот же зелёный, что акцент)
const success = {
  50: '#EAF2EE',
  100: '#DCE9E2',
  200: '#BFD8CC',
  300: '#9AC2B1',
  400: '#4A8672',
  500: '#2F6B5A',
  600: '#26614F',
  700: '#1E4A3D',
  800: '#183B31',
  900: '#102A23',
};

// Warning colors (тёплая охра)
const warning = {
  50: '#FBF5E8',
  100: '#FBF3E2',
  200: '#F0E1C0',
  300: '#E0C795',
  400: '#C69B4E',
  500: '#A9761B',
  600: '#8C6114',
  700: '#7A5310',
  800: '#5E400D',
  900: '#452F0A',
};

// Error colors (кирпич, не «светофор»)
const error = {
  50: '#FBEFEC',
  100: '#F6DCD6',
  200: '#EFC4BA',
  300: '#E3A395',
  400: '#CE7160',
  500: '#B03A2A',
  600: '#9B2C1F',
  700: '#7F2418',
  800: '#661D13',
  900: '#4F160F',
};

// Neutral colors
const neutral = {
  50: '#FAF8F3',
  100: '#F3EFE7',
  200: '#E7E1D5',
  300: '#D5CDBE',
  400: '#A7A093',
  500: '#7C776C',
  600: '#5E5A52',
  700: '#46433D',
  800: '#2E2C28',
  900: '#1B211F',
};

// Gray colors
const gray = {
  50: '#FAF8F3',
  100: '#F3EFE7',
  200: '#E7E1D5',
  300: '#D5CDBE',
  400: '#A7A093',
  500: '#7C776C',
  600: '#5E5A52',
  700: '#46433D',
  800: '#2E2C28',
  900: '#1B211F',
};

// Semantic colors
const semantic = {
  info: primary[500],
  success: success[500],
  warning: warning[500],
  error: error[500],
  
  infoLight: primary[100],
  successLight: success[100],
  warningLight: warning[100],
  errorLight: error[100],
  
  infoDark: primary[700],
  successDark: success[700],
  warningDark: warning[700],
  errorDark: error[700],
};

// Background colors
const background = {
  primary: '#F7F4EF',
  secondary: '#F1ECE2',
  tertiary: '#E7E1D5',
  
  primaryDark: '#1B2023',
  secondaryDark: '#14181A',
  tertiaryDark: '#0F1214',
};

// Surface colors
const surface = {
  primary: '#FFFCF7',
  secondary: '#F6F2E9',
  tertiary: '#EFEAE0',
  
  primaryDark: '#1e293b',
  secondaryDark: '#0f172a',
};

// Text colors
const text = {
  primary: '#1B211F',
  secondary: '#464E48',
  tertiary: '#636A62',
  
  primaryInverse: '#FFFDF9',
  secondaryInverse: '#f1f5f9',
  tertiaryInverse: '#cbd5e1',
  
  primaryDark: '#ECEFEA',
  secondaryDark: '#B7BEB6',
  tertiaryDark: '#9AA29A',

  success: '#26614F',
  warning: '#7A5310',
  danger: '#9B2C1F',
};

// Border colors
const border = {
  primary: '#E0D9CC',
  secondary: '#CFC7B8',
  tertiary: '#A9A192',
  
  primaryDark: '#334155',
  secondaryDark: '#475569',
};

// Overlay colors
const overlay = {
  light: 'rgba(0, 0, 0, 0.1)',
  medium: 'rgba(0, 0, 0, 0.3)',
  dark: 'rgba(0, 0, 0, 0.5)',
  opaque: '#000000',
  
  lightInverse: 'rgba(255, 255, 255, 0.1)',
  mediumInverse: 'rgba(255, 255, 255, 0.3)',
  darkInverse: 'rgba(255, 255, 255, 0.5)',
};

// Chat-specific colors
const chat = {
  // Patient message bubble
  patientBubble: primary[600],
  patientBubbleText: text.primaryInverse,
  
  // Doctor message bubble
  doctorBubble: '#F1ECE2',
  doctorBubbleText: text.primary,
  
  // System message
  systemBubble: gray[100],
  systemBubbleText: text.secondary,
  
  // Input bar
  inputBackground: surface.secondary,
  inputBorder: border.primary,
  inputText: text.primary,
  inputPlaceholder: text.tertiary,
  
  // Chat list
  chatListItemBackground: surface.primary,
  chatListItemHover: surface.secondary,
  chatListItemActive: primary[50],
  
  // Unread badge
  unreadBadge: error[500],
  unreadBadgeText: text.primaryInverse,
  
  // Typing indicator
  typingIndicator: text.tertiary,
  
  // File upload
  fileUploadBackground: surface.tertiary,
  fileUploadBorder: border.secondary,
  
  // Convenient time overlay
  convenientTimeBackground: overlay.light,
  convenientTimeText: text.secondary,
};

// Button colors
const button = {
  primary: {
    background: primary[600],
    text: text.primaryInverse,
    hover: primary[700],
    active: primary[800],
    disabled: primary[300],
  },
  
  secondary: {
    background: surface.secondary,
    text: text.primary,
    hover: surface.tertiary,
    active: surface.primary,
    disabled: surface.tertiary,
    border: border.primary,
  },
  
  outline: {
    background: 'transparent',
    text: text.primary,
    border: border.primary,
    hover: border.secondary,
    active: border.tertiary,
    disabled: border.tertiary,
  },
  
  ghost: {
    background: 'transparent',
    text: text.primary,
    hover: surface.secondary,
    active: surface.tertiary,
    disabled: text.tertiary,
  },
  
  danger: {
    background: error[500],
    text: text.primaryInverse,
    hover: error[600],
    active: error[700],
    disabled: error[300],
  },
  
  success: {
    background: success[500],
    text: text.primaryInverse,
    hover: success[600],
    active: success[700],
    disabled: success[300],
  },
  
  // Sizes
  small: {
    height: 32,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  
  medium: {
    height: 44,
    paddingHorizontal: 16,
    fontSize: 16,
  },
  
  large: {
    height: 56,
    paddingHorizontal: 24,
    fontSize: 18,
  },
  
  // Radius
  radius: {
    small: 4,
    medium: 4,
    large: 10,
    full: 9999,
  },
};

// Input colors
const input = {
  background: surface.primary,
  border: border.primary,
  text: text.primary,
  placeholder: text.tertiary,
  
  focus: {
    border: primary[500],
    shadow: primary[500],
  },
  
  error: {
    border: error[500],
    text: error[500],
  },
  
  disabled: {
    background: surface.tertiary,
    border: border.tertiary,
    text: text.tertiary,
  },
  
  // Sizes
  small: {
    height: 36,
    fontSize: 14,
  },
  
  medium: {
    height: 44,
    fontSize: 16,
  },
  
  large: {
    height: 52,
    fontSize: 18,
  },
};

// Card colors
const card = {
  background: surface.primary,
  border: border.primary,
  shadow: {
    color: 'rgba(0, 0, 0, 0.1)',
    offset: { width: 0, height: 1 },
    radius: 4,
    elevation: 2,
  },
  
  hover: {
    shadow: {
      color: 'rgba(0, 0, 0, 0.15)',
      offset: { width: 0, height: 2 },
      radius: 8,
      elevation: 4,
    },
  },
};

// Navigation colors
const navigation = {
  background: surface.primary,
  border: border.primary,
  
  active: {
    icon: primary[600],
    text: primary[600],
  },
  
  inactive: {
    icon: text.tertiary,
    text: text.tertiary,
  },
  
  badge: {
    background: error[500],
    text: text.primaryInverse,
  },
};

// Modal colors
const modal = {
  background: surface.primary,
  overlay: overlay.medium,
  
  header: {
    background: surface.secondary,
    border: border.primary,
    text: text.primary,
  },
  
  footer: {
    background: surface.secondary,
    border: border.primary,
  },
};

// Loading colors
const loading = {
  primary: primary[600],
  secondary: text.secondary,
  background: overlay.light,
};

// Theme colors
const lightTheme = {
  name: 'light',
  background: background.primary,
  surface: surface.primary,
  text: text.primary,
  primary: primary[600],
  secondary: secondary[600],
  success: success[500],
  warning: warning[500],
  error: error[500],
};

const darkTheme = {
  name: 'dark',
  background: background.primaryDark,
  surface: surface.primaryDark,
  text: text.primaryDark,
  primary: primary[400],
  secondary: secondary[400],
  success: success[400],
  warning: warning[400],
  error: error[400],
};

// Night surfaces: MD3 dark theme values with no equivalent in the scales above.
const night = {
  background: '#14181A',
  surface: '#1B2023',
  errorText: '#F0A08F',
};

// Values that belong to a drawing rather than to the UI theme: the loader
// animation (SVG strokes and gradient stops) and the QR code contrast pair.
// They live here so no screen or component carries a raw hex value.
const illustration = {
  screen: '#F7F4EF',
  heading: '#1B211F',
  hairline: '#DFD8CB',
  ink: '#1B211F',
  inkSoft: '#464E48',
  success: { soft: '#BFD8CC', mid: '#4A8672', deep: '#2F6B5A' },
  error: { soft: '#EFC4BA', mid: '#CE7160', deep: '#9B2C1F' },
};

// QR codes need pure contrast: scanners are less forgiving than eyes.
const qr = {
  foreground: '#000000',
  background: '#ffffff',
};

// Export all colors
// Screens import { colors }: expose every palette group under one object.
const colors = {
  shadow: card.shadow,
  night,
  illustration,
  qr,
  primary,
  secondary,
  success,
  warning,
  error,
  neutral,
  gray,
  semantic,
  background,
  surface,
  text,
  border,
  overlay,
  chat,
  button,
  input,
  card,
  navigation,
  modal,
  loading,
  lightTheme,
  darkTheme,
};

export {
  colors,
  night,
  illustration,
  qr,
  primary,
  secondary,
  success,
  warning,
  error,
  neutral,
  gray,
  semantic,
  background,
  surface,
  text,
  border,
  overlay,
  chat,
  button,
  input,
  card,
  navigation,
  modal,
  loading,
  lightTheme,
  darkTheme,
};
