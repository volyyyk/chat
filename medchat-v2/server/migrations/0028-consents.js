'use strict';

/**
 * Consent ledger (152-FZ): personal data, medical intervention, telemedicine
 * and AI processing consents with document version, client source and
 * withdrawal timestamp.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('consents', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      user_id: { type: Sequelize.UUID, allowNull: false },
      patient_id: { type: Sequelize.UUID, allowNull: true },
      type: {
        type: Sequelize.ENUM('personal_data', 'medical_intervention', 'telemedicine', 'ai_processing'),
        allowNull: false,
      },
      version: { type: Sequelize.STRING(32), allowNull: false },
      full_name: { type: Sequelize.STRING(200), allowNull: true },
      source: {
        type: Sequelize.ENUM('web', 'mobile', 'desktop', 'android', 'guest'),
        allowNull: false,
        defaultValue: 'web',
      },
      accepted_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      withdrawn_at: { type: Sequelize.DATE, allowNull: true },
      ip_address: { type: Sequelize.STRING(64), allowNull: true },
      created_by: { type: Sequelize.UUID, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
    });

    await queryInterface.addIndex('consents', ['user_id', 'type'], {
      name: 'consents_user_type_idx',
    });
    await queryInterface.addIndex('consents', ['patient_id', 'type'], {
      name: 'consents_patient_type_idx',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('consents');
  },
};
