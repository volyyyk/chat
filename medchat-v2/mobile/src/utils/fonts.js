/**
 * MedChat Mobile App - Font Configuration
 * Load and manage custom fonts
 */

import * as Font from 'expo-font';

// Font names
const FONT_NAMES = {
  REGULAR: 'Inter-Regular',
  MEDIUM: 'Inter-Medium',
  SEMIBOLD: 'Inter-SemiBold',
  BOLD: 'Inter-Bold',
  LIGHT: 'Inter-Light',
};

// The Inter .ttf files were never committed (assets/fonts is absent), so the
// bundle could not even resolve. Until they are added, use the system font:
// loadFonts is a no-op and getFontFamily returns undefined (React Native default).
// To enable Inter: add assets/fonts/Inter-*.ttf and map them in FONT_FILES.
const FONT_FILES = {};

const loadFonts = async () => {
  const entries = Object.entries(FONT_FILES);
  if (entries.length) await Font.loadAsync(Object.fromEntries(entries));
};

// Font family getter
const getFontFamily = (weight = 'regular') => {
  const name = {
    light: FONT_NAMES.LIGHT,
    regular: FONT_NAMES.REGULAR,
    medium: FONT_NAMES.MEDIUM,
    semibold: FONT_NAMES.SEMIBOLD,
    bold: FONT_NAMES.BOLD,
  }[String(weight).toLowerCase()] || FONT_NAMES.REGULAR;
  return FONT_FILES[name] ? name : undefined;
};

// Check if font is loaded
const isFontLoaded = async (fontName) => {
  try {
    if (!FONT_FILES[fontName]) return false;
    await Font.loadAsync({ [fontName]: FONT_FILES[fontName] });
    return true;
  } catch (error) {
    return false;
  }
};

// Export font utilities
module.exports = {
  FONT_NAMES,
  FONT_FILES,
  loadFonts,
  getFontFamily,
  isFontLoaded,
};
