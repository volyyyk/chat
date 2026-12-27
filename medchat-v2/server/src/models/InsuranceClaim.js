/**
 * Insurance claim linked to a patient visit (and optionally an appointment
 * and clinic). Stored on the server only as billing metadata; clinical text
 * is supplied by the doctor through authenticated endpoints.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const InsuranceClaim = sequelize.define(
    'InsuranceClaim',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      claimNumber: { type: DataTypes.STRING(40), allowNull: false, unique: true },
      patientId: { type: DataTypes.UUID, allowNull: false },
      appointmentId: { type: DataTypes.UUID, allowNull: true },
      clinicId: { type: DataTypes.UUID, allowNull: true },
      insurerName: { type: DataTypes.STRING(200), allowNull: false },
      policyNumber: { type: DataTypes.STRING(120), allowNull: false },
      amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
      currency: { type: DataTypes.STRING(3), allowNull: false, defaultValue: 'RUB' },
      services: { type: DataTypes.JSONB, allowNull: true, defaultValue: [] },
      diagnosis: { type: DataTypes.TEXT, allowNull: true },
      status: {
        type: DataTypes.ENUM('submitted', 'in_review', 'approved', 'rejected', 'paid'),
        allowNull: false,
        defaultValue: 'submitted',
      },
      submittedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      reviewedBy: { type: DataTypes.UUID, allowNull: true },
      reviewedAt: { type: DataTypes.DATE, allowNull: true },
      decisionNotes: { type: DataTypes.TEXT, allowNull: true },
      paidAt: { type: DataTypes.DATE, allowNull: true },
      createdBy: { type: DataTypes.UUID, allowNull: true },
    },
    {
      tableName: 'insurance_claims',
      indexes: [
        { fields: ['patient_id', 'created_at'] },
        { fields: ['status', 'created_at'] },
        { fields: ['clinic_id', 'status'] },
      ],
    }
  );
  return InsuranceClaim;
};
