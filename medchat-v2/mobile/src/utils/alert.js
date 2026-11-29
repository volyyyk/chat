/**
 * Alert that also works on the web build.
 *
 * react-native-web ships `Alert.alert` as an empty function, so in the browser
 * every message and confirmation (errors, "exit?", ...) silently did nothing.
 * On web we fall back to the browser dialogs; on Android/iOS this is the usual
 * React Native Alert with the same arguments.
 *
 * Usage is identical to React Native:
 *   Alert.alert('Ошибка', 'Текст');                                  // one "OK"
 *   Alert.alert('Выход?', 'Текст', [                                  // "OK" / "Cancel"
 *     { text: 'Отмена', style: 'cancel' },
 *     { text: 'Выйти', onPress: () => logout() },
 *   ]);
 * A button with style 'cancel' is the "Cancel" answer, the other button is "OK".
 * `Alert.prompt` is iOS-only and is not provided here.
 */
import { Alert as RNAlert, Platform } from 'react-native';

const webAlert = (title, message, buttons = []) => {
  if (typeof window === 'undefined' || typeof window.alert !== 'function') return;
  const text = [title, message].filter(Boolean).join('\n');
  if (buttons.length === 0) {
    window.alert(text);
    return;
  }
  const cancel = buttons.find((button) => button.style === 'cancel');
  const accept = buttons.find((button) => button !== cancel);
  if (cancel && accept) {
    (window.confirm(text) ? accept : cancel).onPress?.();
    return;
  }
  window.alert(text);
  buttons[0].onPress?.();
};

export const Alert = {
  alert: (title, message, buttons) =>
    Platform.OS === 'web'
      ? webAlert(title, message, buttons)
      : RNAlert.alert(title, message, buttons),
};

export default Alert;
