/**
 * Переключатель темы: светлая, тёмная или как в системе.
 */
import React from 'react';
import { useTheme } from '../context/ThemeContext';

const OPTIONS = [
  { value: 'light', label: 'Светлая' },
  { value: 'dark', label: 'Тёмная' },
  { value: 'system', label: 'Как в системе' },
];

const ThemeSwitch = ({ floating = false }) => {
  const { mode, setMode } = useTheme();

  return React.createElement(
    'div',
    {
      className: 'theme-switch' + (floating ? ' theme-switch-floating' : ''),
      role: 'group',
      'aria-label': 'Тема оформления',
    },
    OPTIONS.map((option) =>
      React.createElement(
        'button',
        {
          key: option.value,
          type: 'button',
          className: 'theme-switch-option' + (mode === option.value ? ' is-active' : ''),
          'aria-pressed': mode === option.value,
          onClick: () => setMode(option.value),
        },
        option.label
      )
    )
  );
};

export default ThemeSwitch;
