/**
 * ESLint flat config для Expo/React Native клиента.
 * Пакет объявлял "lint": "eslint ." и зависимости ESLint, но конфига не было,
 * поэтому команда падала с "ESLint couldn't find a configuration file".
 * Клиент написан на JavaScript (JSX), .ts файлов в src/ нет.
 */
const react = require('eslint-plugin-react');
const reactHooks = require('eslint-plugin-react-hooks');

const base = require('./.eslintrc.cjs');

module.exports = [
  { ignores: base.ignorePatterns },
  {
    files: ['**/*.{js,jsx,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: base.parserOptions.ecmaVersion,
      sourceType: base.parserOptions.sourceType,
      parserOptions: { ecmaFeatures: base.parserOptions.ecmaFeatures },
    },
    plugins: { react, 'react-hooks': reactHooks },
    settings: base.settings,
    rules: base.rules,
  },
];
