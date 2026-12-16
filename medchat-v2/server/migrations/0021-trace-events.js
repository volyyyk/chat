'use strict';

/**
 * LOOMED Trace server storage (spec §4).
 *
 * Diagnostics events come from clients already sanitized by the same field
 * whitelist; the server stores only routing metadata (trace/request ids,
 * component, event type, result, duration, error code) — never message text,
 * file content, tokens or secrets. Rows expire after 72 hours.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('trace_events', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      user_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      event_id: { type: Sequelize.STRING(128), allowNull: false },
      trace_id: { type: Sequelize.STRING(128), allowNull: false },
      request_id: { type: Sequelize.STRING(128), allowNull: true },
      route: { type: Sequelize.STRING(256), allowNull: true },
      account_ref: { type: Sequelize.STRING(128), allowNull: true },
      device_id: { type: Sequelize.STRING(128), allowNull: true },
      component: { type: Sequelize.STRING(120), allowNull: true },
      event_type: { type: Sequelize.STRING(120), allowNull: false },
      result: { type: Sequelize.STRING(32), allowNull: true },
      duration_ms: { type: Sequelize.INTEGER, allowNull: true },
      error_code: { type: Sequelize.STRING(120), allowNull: true },
      policy_version: { type: Sequelize.STRING(64), allowNull: true },
      client_timestamp: { type: Sequelize.DATE, allowNull: true },
      expires_at: { type: Sequelize.DATE, allowNull: false },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
    });

    await queryInterface.addIndex('trace_events', ['user_id', 'event_id'], {
      name: 'trace_events_user_event_idx',
      unique: true,
    });
    await queryInterface.addIndex('trace_events', ['user_id', 'created_at', 'id'], {
      name: 'trace_events_user_created_idx',
    });
    await queryInterface.addIndex('trace_events', ['trace_id'], {
      name: 'trace_events_trace_idx',
    });
    await queryInterface.addIndex('trace_events', ['request_id'], {
      name: 'trace_events_request_idx',
    });
    await queryInterface.addIndex('trace_events', ['expires_at'], {
      name: 'trace_events_expiry_idx',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('trace_events');
  },
};
