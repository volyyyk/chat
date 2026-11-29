/**
 * Custom webpack config to fix deprecated @react-native-vector-icons/material-design-icons import
 * in @expo/vector-icons@18. The expo export:web requires this because the fallback code
 * tries to import from a path that no longer exists.
 *
 * Usage: just put this file in the project root. Expo CLI will auto-detect it.
 */
const createWebpackConfigAsync = require('@expo/webpack-config/webpack').default;

module.exports = async function (env = {}) {
  const config = await createWebpackConfigAsync(env);

  // Provide the old react-native-vector-icons material-design-icons path
  // for @expo/vector-icons which uses it as a fallback.
  if (config.resolve && config.resolve.alias) {
    config.resolve.alias['@react-native-vector-icons/material-design-icons'] =
      require.resolve('@expo/vector-icons/build/vendor/react-native-vector-icons');
  } else {
    config.resolve = {
      ...config.resolve,
      alias: {
        '@react-native-vector-icons/material-design-icons':
          require.resolve('@expo/vector-icons/build/vendor/react-native-vector-icons'),
      },
    };
  }

  return config;
};