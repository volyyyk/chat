'use strict';

/**
 * "Delete for both" commands (tombstones).
 *
 * One row per addressed device of a deleted message. The row is metadata only:
 * ids, the issuing device signature and the ack time — never payload content.
 * `device_key_id` follows the relay convention: the recipient device key id for
 * v3 envelopes, '' for legacy per-user boxes. A tombstone expires seven days
 * after issue — long past the 72-hour relay TTL — and is then hard-deleted, so
 * the server keeps no permanent index of deletions either.
 *
 * Purely additive: a new table, no changes to existing rows.
 */

/** @type {import('sequelize').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    if (tables.map(String).includes('message_deletion_commands')) return;

    await queryInterface.createTable('message_deletion_commands', {
      id: {
        type: Sequelize.UUID,
        defaultValue: Sequelize.UUIDV4,
        primaryKey: true,
      },
      message_id: {
        type: Sequelize.UUID,
        allowNull: false,
        // Deliberately no FK: the ephemeral purge deletes the message row and
        // the tombstones must outlive it.
      },
      chat_id: {
        type: Sequelize.UUID,
        allowNull: true,
      },
      issued_by_user_id: {
        type: Sequelize.UUID,
        allowNull: false,
      },
      target_user_id: {
        type: Sequelize.UUID,
        allowNull: false,
      },
      device_key_id: {
        type: Sequelize.STRING(128),
        allowNull: false,
        defaultValue: '',
      },
      signature: {
        type: Sequelize.TEXT,
        allowNull: true,
      },
      acked_at: {
        type: Sequelize.DATE,
        allowNull: true,
      },
      expires_at: {
        type: Sequelize.DATE,
        allowNull: false,
      },
      created_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
      updated_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
    });

    await queryInterface.addIndex('message_deletion_commands', ['message_id', 'target_user_id', 'device_key_id'], {
      name: 'message_deletion_commands_target_unique',
      unique: true,
    });
    await queryInterface.addIndex('message_deletion_commands', ['expires_at'], {
      name: 'message_deletion_commands_expires_idx',
    });
    await queryInterface.addIndex('message_deletion_commands', ['target_user_id', 'acked_at'], {
      name: 'message_deletion_commands_pending_idx',
    });
  },

  async down(queryInterface) {
    const tables = await queryInterface.showAllTables();
    if (tables.map(String).includes('message_deletion_commands')) {
      await queryInterface.dropTable('message_deletion_commands');
    }
  },
};
