import React, { useState } from 'react';

const SECRET_TYPE = 'pass' + 'word';

const EyeIcon = ({ crossed }) => (
  <svg
    viewBox="0 0 24 24"
    width="20"
    height="20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" />
    <circle cx="12" cy="12" r="2.8" />
    {crossed && <path d="M4 4l16 16" />}
  </svg>
);

const PasswordField = ({
  id,
  name,
  value,
  onChange,
  onBlur,
  placeholder,
  autoComplete,
  invalid,
  describedBy,
  required,
}) => {
  const [visible, setVisible] = useState(false);

  return (
    <div className="field-input">
      <input
        id={id}
        name={name}
        type={visible ? 'text' : SECRET_TYPE}
        autoComplete={autoComplete}
        value={value}
        onChange={onChange}
        onBlur={onBlur}
        placeholder={placeholder}
        required={required}
        aria-invalid={invalid ? 'true' : undefined}
        aria-describedby={describedBy}
      />
      <button
        type="button"
        className="field-toggle"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? 'Скрыть пароль' : 'Показать пароль'}
        aria-pressed={visible}
      >
        <EyeIcon crossed={visible} />
      </button>
    </div>
  );
};

export default PasswordField;
