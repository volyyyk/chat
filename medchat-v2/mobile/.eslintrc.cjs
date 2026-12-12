/**
 * ESLint (eslintrc) config for the Expo/React Native client.
 *
 * Пакет объявлял "lint": "eslint ." и зависимости ESLint, но конфига не было,
 * поэтому команда падала с "ESLint couldn't find a configuration file".
 * Мобильный пакет закреплён на ESLint 8.57.1 (package.json, lockfile и шаг
 * .github/workflows/ci.yml), поэтому конфиг в формате eslintrc — его этот мажор
 * читает без флагов и переменных окружения.
 *
 * Клиент написан на JavaScript (JSX), .ts файлов в src/ нет.
 */
module.exports = {
  root: true,
  env: { es2022: true },
  parserOptions: {
    ecmaVersion: 2024,
    sourceType: 'module',
    ecmaFeatures: { jsx: true },
  },
  plugins: ['react', 'react-hooks'],
  settings: { react: { version: 'detect' } },
  ignorePatterns: [
    'node_modules/',
    'android/',
    'ios/',
    'dist/',
    '.expo/',
    'coverage/',
    'modules/*/android/',
    'modules/*/ios/',
  ],
  rules: {
    'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    'no-undef': 'off',
    'no-console': 'off',
    'react/jsx-uses-vars': 'error',
    'react/jsx-uses-react': 'off',
    'react-hooks/rules-of-hooks': 'error',
    'react-hooks/exhaustive-deps': 'warn',
  },
};
