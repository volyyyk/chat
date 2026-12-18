/**
 * Virtual waiting room entry with rule-based triage level.
 * Patients join a queue with complaints and optional vitals; clinic staff see
 * the queue ordered by triage priority and arrival time and call the next
 * patient. Triage output is advisory and always flagged as such.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const WaitingRoomEntry = sequelize.define(
    'WaitingRoomEntry',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      clinicId: { type: DataTypes.UUID, allowNull: true },
      doctorId: { type: DataTypes.UUID, allowNull: true },
      patientId: { type: DataTypes.UUID, allowNull: false },
      appointmentId: { type: DataTypes.UUID, allowNull: true },
      reason: { type: DataTypes.TEXT, allowNull: false },
      symptoms: { type: DataTypes.JSONB, allowNull: true },
      ageYears: { type: DataTypes.INTEGER, allowNull: true },
      triageLevel: {
        type: DataTypes.ENUM('emergency', 'urgent', 'semi_urgent', 'routine'),
        allowNull: false,
        defaultValue: 'routine',
      },
      triageScore: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      triageReasons: { type: DataTypes.JSONB, allowNull: true, defaultValue: [] },
      triageRedFlags: { type: DataTypes.JSONB, allowNull: true, defaultValue: [] },
      status: {
        type: DataTypes.ENUM('waiting', 'called', 'in_consultation', 'completed', 'cancelled'),
        allowNull: false,
        defaultValue: 'waiting',
      },
      calledAt: { type: DataTypes.DATE, allowNull: true },
      calledBy: { type: DataTypes.UUID, allowNull: true },
      completedAt: { type: DataTypes.DATE, allowNull: true },
      createdBy: { type: DataTypes.UUID, allowNull: true },
    },
    {
      tableName: 'waiting_room_entries',
      indexes: [
        { fields: ['clinic_id', 'status', 'created_at'] },
        { fields: ['doctor_id', 'status'] },
        { fields: ['patient_id', 'status'] },
      ],
    }
  );
  return WaitingRoomEntry;
};
