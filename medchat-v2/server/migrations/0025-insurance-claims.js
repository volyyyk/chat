'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('insurance_claims', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      claim_number: { type: Sequelize.STRING(40), allowNull: false, unique: true },
      patient_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'patients', key: 'id' },
        onDelete: 'CASCADE',
      },
      appointment_id: { type: Sequelize.UUID, allowNull: true },
      clinic_id: { type: Sequelize.UUID, allowNull: true },
      insurer_name: { type: Sequelize.STRING(200), allowNull: false },
      policy_number: { type: Sequelize.STRING(120), allowNull: false },
      amount: { type: Sequelize.DECIMAL(12, 2), allowNull: false },
      currency: { type: Sequelize.STRING(3), allowNull: false, defaultValue: 'RUB' },
      services: { type: Sequelize.JSONB, allowNull: true, defaultValue: [] },
      diagnosis: { type: Sequelize.TEXT, allowNull: true },
      status: {
        type: Sequelize.ENUM('submitted', 'in_review', 'approved', 'rejected', 'paid'),
        allowNull: false,
        defaultValue: 'submitted',
      },
      submitted_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      reviewed_by: { type: Sequelize.UUID, allowNull: true },
      reviewed_at: { type: Sequelize.DATE, allowNull: true },
      decision_notes: { type: Sequelize.TEXT, allowNull: true },
      paid_at: { type: Sequelize.DATE, allowNull: true },
      created_by: { type: Sequelize.UUID, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('insurance_claims', ['patient_id', 'created_at'], { name: 'claims_patient_created_idx' });
    await queryInterface.addIndex('insurance_claims', ['status', 'created_at'], { name: 'claims_status_idx' });
    await queryInterface.addIndex('insurance_claims', ['clinic_id', 'status'], { name: 'claims_clinic_idx' });
  },
  async down(queryInterface) {
    await queryInterface.dropTable('insurance_claims');
  },
};
