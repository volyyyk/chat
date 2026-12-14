'use strict';

/**
 * Signed tombstone commands: the timestamp the initiator actually signed.
 *
 * The signature covers `createdAt`/`expiresAt` (format MCT1), but the row's
 * own `created_at` is the database insert time — a repeated command would then
 * be verified against a different timestamp and fail. This column keeps the
 * signed instant so a repeat is checked against exactly what the device signed.
 *
 * Purely additive: a new nullable column, no changes to existing rows.
 */

/** @type {import('sequelize').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    if (!tables.map(String).includes('message_deletion_commands')) return;

    const columns = await queryInterface.describeTable('message_deletion_commands');
    if (columns.signed_created_at) return;

    await queryInterface.addColumn('message_deletion_commands', 'signed_created_at', {
      type: Sequelize.DATE,
      allowNull: true,
    });
  },

  async down(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    if (!tables.map(String).includes('message_deletion_commands')) return;

    const columns = await queryInterface.describeTable('message_deletion_commands');
    if (!columns.signed_created_at) return;

    await queryInterface.removeColumn('message_deletion_commands', 'signed_created_at');
  },
};
