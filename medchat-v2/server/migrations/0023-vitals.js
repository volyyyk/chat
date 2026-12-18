'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('vitals', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      patient_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'patients', key: 'id' },
        onDelete: 'CASCADE',
      },
      recorded_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      source: {
        type: Sequelize.ENUM('manual', 'apple_health', 'google_fit', 'health_connect', 'device'),
        allowNull: false,
        defaultValue: 'manual',
      },
      type: {
        type: Sequelize.ENUM(
          'heart_rate', 'blood_pressure', 'oxygen_saturation', 'temperature',
          'glucose', 'weight', 'steps', 'sleep_minutes', 'respiratory_rate'
        ),
        allowNull: false,
      },
      value: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
      secondary_value: { type: Sequelize.DECIMAL(10, 2), allowNull: true },
      unit: { type: Sequelize.STRING(20), allowNull: false },
      flag: { type: Sequelize.STRING(20), allowNull: true },
      notes: { type: Sequelize.STRING(255), allowNull: true },
      created_by: { type: Sequelize.UUID, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('vitals', ['patient_id', 'recorded_at'], { name: 'vitals_patient_recorded_idx' });
    await queryInterface.addIndex('vitals', ['patient_id', 'type', 'recorded_at'], { name: 'vitals_patient_type_idx' });
  },
  async down(queryInterface) {
    await queryInterface.dropTable('vitals');
  },
};
