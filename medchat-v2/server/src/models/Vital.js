/**
 * Remote patient monitoring (RPM) vital sign measurement.
 * Values are entered manually or imported from wearable exports
 * (Apple Health, Google Fit / Health Connect); the server classifies each
 * reading against adult thresholds and never replaces a doctor's assessment.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const Vital = sequelize.define(
    'Vital',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      patientId: { type: DataTypes.UUID, allowNull: false },
      recordedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      source: {
        type: DataTypes.ENUM('manual', 'apple_health', 'google_fit', 'health_connect', 'device'),
        allowNull: false,
        defaultValue: 'manual',
      },
      type: {
        type: DataTypes.ENUM(
          'heart_rate',
          'blood_pressure',
          'oxygen_saturation',
          'temperature',
          'glucose',
          'weight',
          'steps',
          'sleep_minutes',
          'respiratory_rate'
        ),
        allowNull: false,
      },
      value: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
      secondaryValue: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      unit: { type: DataTypes.STRING(20), allowNull: false },
      flag: { type: DataTypes.STRING(20), allowNull: true },
      notes: { type: DataTypes.STRING(255), allowNull: true },
      createdBy: { type: DataTypes.UUID, allowNull: true },
    },
    {
      tableName: 'vitals',
      indexes: [
        { fields: ['patient_id', 'recorded_at'] },
        { fields: ['patient_id', 'type', 'recorded_at'] },
      ],
    }
  );
  return Vital;
};
