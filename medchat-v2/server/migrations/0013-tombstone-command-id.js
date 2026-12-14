'use strict';

/**
 * Signed tombstone commands: the client-chosen command id.
 *
 * The initiator's device generates the command id and signs the canonical
 * command (format MCT1, see src/utils/tombstoneSignature.js). Every
 * per-device row of one command carries the same id, which makes a replayed
 * or re-signed command distinguishable from the original one. Nullable:
 * tombstones issued before this column exist keep their server-generated ids.
 *
 * Purely additive: a new nullable column, no changes to existing rows.
 */

/** @type {import('sequelize').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    if (!tables.map(String).includes('message_deletion_commands')) return;

    const columns = await queryInterface.describeTable('message_deletion_commands');
    if (columns.command_id) return;

    await queryInterface.addColumn('message_deletion_commands', 'command_id', {
      type: Sequelize.UUID,
      allowNull: true,
    });
    await queryInterface.addIndex('message_deletion_commands', ['command_id'], {
      name: 'message_deletion_commands_command_id_idx',
    });
  },

  async down(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    if (!tables.map(String).includes('message_deletion_commands')) return;

    const columns = await queryInterface.describeTable('message_deletion_commands');
    if (!columns.command_id) return;

    await queryInterface.removeIndex('message_deletion_commands', 'message_deletion_commands_command_id_idx');
    await queryInterface.removeColumn('message_deletion_commands', 'command_id');
  },
};
