'use strict';

/**
 * Ephemeral relay storage.
 *
 * Loomed keeps message history and files on the devices. The server is a relay:
 * it holds an undelivered payload only until every addressed device confirms it
 * received and stored the data locally, and never longer than 72 hours.
 *
 * - `messages.expires_at` bounds how long an undelivered payload may live.
 * - `message_deliveries` is one row per addressed device; `device_key_id` is the
 *   recipient device key id for v3 envelopes and '' for legacy per-user boxes.
 * - `file_deliveries` does the same for files, so a file is deleted only after
 *   every addressed device acknowledged the complete file.
 *
 * Purely additive: existing rows have NULL expires_at and are not touched by the
 * sweeper, so a deploy never deletes history written by an older release.
 */

/** @type {import('sequelize').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const messageColumns = await queryInterface.describeTable('messages');
    if (!messageColumns.expires_at) {
      await queryInterface.addColumn('messages', 'expires_at', {
        type: Sequelize.DATE,
        allowNull: true,
      });
    }
    if (!messageColumns.purged_at) {
      await queryInterface.addColumn('messages', 'purged_at', {
        type: Sequelize.DATE,
        allowNull: true,
      });
    }

    const tables = await queryInterface.showAllTables();
    const has = (name) => tables.map(String).includes(name);

    if (!has('message_deliveries')) {
      await queryInterface.createTable('message_deliveries', {
        id: {
          type: Sequelize.UUID,
          defaultValue: Sequelize.UUIDV4,
          primaryKey: true,
        },
        message_id: {
          type: Sequelize.UUID,
          allowNull: false,
          references: { model: 'messages', key: 'id' },
          onDelete: 'CASCADE',
        },
        chat_id: {
          type: Sequelize.UUID,
          allowNull: true,
        },
        recipient_user_id: {
          type: Sequelize.UUID,
          allowNull: false,
        },
        device_key_id: {
          type: Sequelize.STRING,
          allowNull: false,
          defaultValue: '',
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
      await queryInterface.addIndex('message_deliveries', {
        name: 'message_deliveries_target_unique',
        unique: true,
        fields: ['message_id', 'recipient_user_id', 'device_key_id'],
      });
      await queryInterface.addIndex('message_deliveries', {
        name: 'message_deliveries_expires_idx',
        fields: ['expires_at'],
      });
      await queryInterface.addIndex('message_deliveries', {
        name: 'message_deliveries_recipient_idx',
        fields: ['recipient_user_id', 'acked_at'],
      });
    }

    if (!has('file_deliveries')) {
      await queryInterface.createTable('file_deliveries', {
        id: {
          type: Sequelize.UUID,
          defaultValue: Sequelize.UUIDV4,
          primaryKey: true,
        },
        file_id: {
          type: Sequelize.UUID,
          allowNull: false,
          references: { model: 'files', key: 'id' },
          onDelete: 'CASCADE',
        },
        recipient_user_id: {
          type: Sequelize.UUID,
          allowNull: false,
        },
        device_key_id: {
          type: Sequelize.STRING,
          allowNull: false,
          defaultValue: '',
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
      await queryInterface.addIndex('file_deliveries', {
        name: 'file_deliveries_target_unique',
        unique: true,
        fields: ['file_id', 'recipient_user_id', 'device_key_id'],
      });
      await queryInterface.addIndex('file_deliveries', {
        name: 'file_deliveries_expires_idx',
        fields: ['expires_at'],
      });
    }

    const mIndexes = await queryInterface.showIndex('messages').catch(() => []);
    if (!mIndexes.some((index) => index.name === 'messages_expires_idx')) {
      await queryInterface.addIndex('messages', {
        name: 'messages_expires_idx',
        fields: ['expires_at'],
      });
    }
  },

  async down(queryInterface) {
    const tables = await queryInterface.showAllTables();
    const has = (name) => tables.map(String).includes(name);
    if (has('file_deliveries')) await queryInterface.dropTable('file_deliveries');
    if (has('message_deliveries')) await queryInterface.dropTable('message_deliveries');
    const messageColumns = await queryInterface.describeTable('messages');
    if (messageColumns.purged_at) await queryInterface.removeColumn('messages', 'purged_at');
    if (messageColumns.expires_at) await queryInterface.removeColumn('messages', 'expires_at');
  },
};
