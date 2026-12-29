/**
 * Consent ledger (152-FZ): each row records one consent given by an account
 * (personal data processing, medical intervention, telemedicine, AI
 * processing) with the document version, source client and withdrawal time.
 * Rows are append-only: withdrawal sets withdrawnAt instead of deleting.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const Consent = sequelize.define(
    'Consent',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      userId: { type: DataTypes.UUID, allowNull: false },
      patientId: { type: DataTypes.UUID, allowNull: true },
      type: {
        type: DataTypes.ENUM('personal_data', 'medical_intervention', 'telemedicine', 'ai_processing'),
        allowNull: false,
      },
      version: { type: DataTypes.STRING(32), allowNull: false },
      fullName: { type: DataTypes.STRING(200), allowNull: true },
      source: {
        type: DataTypes.ENUM('web', 'mobile', 'desktop', 'android', 'guest'),
        allowNull: false,
        defaultValue: 'web',
      },
      acceptedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      withdrawnAt: { type: DataTypes.DATE, allowNull: true },
      ipAddress: { type: DataTypes.STRING(64), allowNull: true },
      createdBy: { type: DataTypes.UUID, allowNull: true },
    },
    {
      tableName: 'consents',
      indexes: [
        { fields: ['user_id', 'type'] },
        { fields: ['patient_id', 'type'] },
      ],
    }
  );
  return Consent;
};
