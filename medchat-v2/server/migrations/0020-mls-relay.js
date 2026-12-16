'use strict';

/**
 * MLS relay (RFC 9420) over the same ephemeral rules as the message relay:
 *
 * - KeyPackages are one-time, short-lived (24h) and handed out by a locked
 *   claim so two group adds can never take the same package.
 * - Group state is routing metadata only (epoch, membership, device ids);
 *   the server never sees group secrets.
 * - MLS messages (proposals, commits, application ciphertext) live at most
 *   72 hours and are deleted as soon as every active device of the group
 *   except the sender acknowledged local storage.
 *
 * snake_case columns because the sequelize instance sets
 * `define.underscored = true` (src/config/database.js).
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('mls_key_packages', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      user_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      device_id: { type: Sequelize.STRING(128), allowNull: false },
      ciphersuite: { type: Sequelize.INTEGER, allowNull: false },
      key_package: { type: Sequelize.TEXT, allowNull: false, comment: 'Public KeyPackage (base64)' },
      key_package_ref: { type: Sequelize.STRING(128), allowNull: false },
      consumed_by_user_id: { type: Sequelize.UUID, allowNull: true },
      consumed_by_device_id: { type: Sequelize.STRING(128), allowNull: true },
      consumed_at: { type: Sequelize.DATE, allowNull: true },
      expires_at: { type: Sequelize.DATE, allowNull: false },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
      deleted_at: { type: Sequelize.DATE, allowNull: true },
    });
    await queryInterface.addIndex('mls_key_packages', ['user_id', 'device_id'], {
      name: 'mls_key_packages_device_idx',
    });
    await queryInterface.addIndex('mls_key_packages', ['key_package_ref'], {
      name: 'mls_key_packages_ref_idx',
    });
    await queryInterface.addIndex('mls_key_packages', ['expires_at'], {
      name: 'mls_key_packages_expiry_idx',
    });

    await queryInterface.createTable('mls_groups', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      mls_group_id: { type: Sequelize.STRING(128), allowNull: false, unique: true },
      chat_id: {
        type: Sequelize.UUID,
        allowNull: true,
        references: { model: 'chats', key: 'id' },
        onDelete: 'CASCADE',
      },
      ciphersuite: { type: Sequelize.INTEGER, allowNull: false },
      epoch: { type: Sequelize.BIGINT, allowNull: false, defaultValue: 0 },
      created_by_user_id: { type: Sequelize.UUID, allowNull: false },
      created_by_device_id: { type: Sequelize.STRING(128), allowNull: false },
      status: { type: Sequelize.STRING(32), allowNull: false, defaultValue: 'active' },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
      deleted_at: { type: Sequelize.DATE, allowNull: true },
    });
    await queryInterface.addIndex('mls_groups', ['chat_id'], { name: 'mls_groups_chat_idx' });

    await queryInterface.createTable('mls_group_members', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      group_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'mls_groups', key: 'id' },
        onDelete: 'CASCADE',
      },
      user_id: { type: Sequelize.UUID, allowNull: false },
      device_id: { type: Sequelize.STRING(128), allowNull: false },
      identity: { type: Sequelize.STRING(256), allowNull: false },
      leaf_index: { type: Sequelize.INTEGER, allowNull: true },
      status: { type: Sequelize.STRING(32), allowNull: false, defaultValue: 'active' },
      joined_epoch: { type: Sequelize.BIGINT, allowNull: false, defaultValue: 0 },
      removed_epoch: { type: Sequelize.BIGINT, allowNull: true },
      removed_at: { type: Sequelize.DATE, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
      deleted_at: { type: Sequelize.DATE, allowNull: true },
    });
    await queryInterface.addIndex('mls_group_members', ['group_id', 'identity'], {
      name: 'mls_group_members_identity_idx',
      unique: true,
    });
    await queryInterface.addIndex('mls_group_members', ['user_id'], {
      name: 'mls_group_members_user_idx',
    });

    await queryInterface.createTable('mls_messages', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      mls_group_id: { type: Sequelize.STRING(128), allowNull: false },
      chat_id: { type: Sequelize.UUID, allowNull: true },
      epoch: { type: Sequelize.BIGINT, allowNull: false },
      sender_user_id: { type: Sequelize.UUID, allowNull: false },
      sender_device_id: { type: Sequelize.STRING(128), allowNull: false },
      message_type: { type: Sequelize.STRING(32), allowNull: false },
      ciphertext: { type: Sequelize.TEXT, allowNull: false },
      expires_at: { type: Sequelize.DATE, allowNull: false },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
      deleted_at: { type: Sequelize.DATE, allowNull: true },
    });
    await queryInterface.addIndex('mls_messages', ['mls_group_id', 'epoch', 'created_at'], {
      name: 'mls_messages_group_epoch_idx',
    });
    await queryInterface.addIndex('mls_messages', ['expires_at'], {
      name: 'mls_messages_expiry_idx',
    });

    await queryInterface.createTable('mls_message_receipts', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      message_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'mls_messages', key: 'id' },
        onDelete: 'CASCADE',
      },
      user_id: { type: Sequelize.UUID, allowNull: false },
      device_id: { type: Sequelize.STRING(128), allowNull: false },
      stored_at: { type: Sequelize.DATE, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
      deleted_at: { type: Sequelize.DATE, allowNull: true },
    });
    await queryInterface.addIndex('mls_message_receipts', ['message_id', 'device_id'], {
      name: 'mls_receipts_message_device_idx',
      unique: true,
    });
    await queryInterface.addIndex('mls_message_receipts', ['stored_at'], {
      name: 'mls_receipts_stored_idx',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('mls_message_receipts');
    await queryInterface.dropTable('mls_messages');
    await queryInterface.dropTable('mls_group_members');
    await queryInterface.dropTable('mls_groups');
    await queryInterface.dropTable('mls_key_packages');
  },
};
