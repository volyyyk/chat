'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('waiting_room_entries', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      clinic_id: { type: Sequelize.UUID, allowNull: true },
      doctor_id: { type: Sequelize.UUID, allowNull: true },
      patient_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'patients', key: 'id' },
        onDelete: 'CASCADE',
      },
      appointment_id: { type: Sequelize.UUID, allowNull: true },
      reason: { type: Sequelize.TEXT, allowNull: false },
      symptoms: { type: Sequelize.JSONB, allowNull: true },
      age_years: { type: Sequelize.INTEGER, allowNull: true },
      triage_level: {
        type: Sequelize.ENUM('emergency', 'urgent', 'semi_urgent', 'routine'),
        allowNull: false,
        defaultValue: 'routine',
      },
      triage_score: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
      triage_reasons: { type: Sequelize.JSONB, allowNull: true, defaultValue: [] },
      triage_red_flags: { type: Sequelize.JSONB, allowNull: true, defaultValue: [] },
      status: {
        type: Sequelize.ENUM('waiting', 'called', 'in_consultation', 'completed', 'cancelled'),
        allowNull: false,
        defaultValue: 'waiting',
      },
      called_at: { type: Sequelize.DATE, allowNull: true },
      called_by: { type: Sequelize.UUID, allowNull: true },
      completed_at: { type: Sequelize.DATE, allowNull: true },
      created_by: { type: Sequelize.UUID, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('waiting_room_entries', ['clinic_id', 'status', 'created_at'], { name: 'waiting_room_clinic_status_idx' });
    await queryInterface.addIndex('waiting_room_entries', ['doctor_id', 'status'], { name: 'waiting_room_doctor_idx' });
    await queryInterface.addIndex('waiting_room_entries', ['patient_id', 'status'], { name: 'waiting_room_patient_idx' });
  },
  async down(queryInterface) {
    await queryInterface.dropTable('waiting_room_entries');
  },
};
