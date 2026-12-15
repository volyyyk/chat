'use strict';

/**
 * QR device pairing (spec §5.3).
 *
 * One row per pairing session between an already-authorised device (the
 * initiator) and a new device that is not signed in yet. The QR carries a
 * one-time secret; the server stores only its SHA-256 hash, so a database
 * leak cannot mint a pairing. Approval by the initiator is what releases
 * anything: before it, a captured code is an inert number.
 *
 * Status lifecycle, one-way:
 *   pending -> claimed -> approved -> consumed
 *        \-> rejected        \-> expired / revoked
 *
 * `sealed_payload` holds the initiator's client-encrypted key material for
 * the new device (ciphertext only — the server never sees plaintext keys
 * and cannot decrypt it: it is addressed to the new device's ephemeral
 * X25519 public key).
 *
 * Column names are snake_case because the sequelize instance sets
 * `define.underscored = true` (src/config/database.js): a model attribute
 * `userId` lives in the `user_id` column, and `paranoid` expects `deleted_at`
 * to exist. Creating camelCase columns here makes the model and the table
 * disagree, and `sequelize.sync()` then fails while adding the model indexes.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('device_pairings', {
      id: {
        type: Sequelize.UUID,
        defaultValue: Sequelize.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      user_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
        comment: 'Account the new device is joining',
      },
      initiator_key_id: {
        type: Sequelize.STRING(64),
        allowNull: false,
        comment: 'keyId of the old (authorised) device that started the pairing',
      },
      code_hash: {
        type: Sequelize.CHAR(64),
        allowNull: false,
        comment: 'SHA-256 of the one-time pairing code; the code itself is never stored',
      },
      old_ephemeral_public_key: {
        type: Sequelize.TEXT,
        allowNull: false,
        comment: 'Base64 X25519 public key of the initiator session (channel half)',
      },
      new_key_id: {
        type: Sequelize.STRING(64),
        allowNull: true,
        comment: 'Self-declared keyId of the new device at claim time',
      },
      new_device_name: {
        type: Sequelize.STRING(100),
        allowNull: true,
      },
      new_ephemeral_public_key: {
        type: Sequelize.TEXT,
        allowNull: true,
        comment: 'Base64 X25519 public key of the new device (channel half)',
      },
      sealed_payload: {
        type: Sequelize.TEXT,
        allowNull: true,
        comment: 'Initiator-encrypted key material for the new device; opaque to the server',
      },
      payload_fetched_at: {
        type: Sequelize.DATE,
        allowNull: true,
        comment: 'When the new device retrieved the sealed payload',
      },
      exchange_token_hash: {
        type: Sequelize.CHAR(64),
        allowNull: true,
        comment: 'SHA-256 of the single-use login bootstrap token issued on approval',
      },
      exchange_expires_at: {
        type: Sequelize.DATE,
        allowNull: true,
      },
      exchange_used_at: {
        type: Sequelize.DATE,
        allowNull: true,
      },
      claim_attempts: {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 0,
        comment: 'Failed claim attempts; a small cap keeps guessing hopeless',
      },
      exchange_attempts: {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      transfer_manifest: {
        type: Sequelize.JSONB,
        allowNull: true,
        comment: 'New-device transfer report: moved/left/lost item counts',
      },
      status: {
        type: Sequelize.ENUM(
          'pending',
          'claimed',
          'approved',
          'rejected',
          'consumed',
          'expired',
          'revoked'
        ),
        allowNull: false,
        defaultValue: 'pending',
      },
      claimed_at: { type: Sequelize.DATE, allowNull: true },
      approved_at: { type: Sequelize.DATE, allowNull: true },
      closed_at: { type: Sequelize.DATE, allowNull: true },
      completed_at: { type: Sequelize.DATE, allowNull: true },
      expires_at: {
        type: Sequelize.DATE,
        allowNull: false,
        comment: 'The whole session dies with it; a QR is minutes, not days',
      },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
      deleted_at: { type: Sequelize.DATE, allowNull: true },
    });

    await queryInterface.addIndex('device_pairings', ['user_id'], {
      name: 'device_pairings_user_idx',
    });
    await queryInterface.addIndex('device_pairings', ['code_hash'], {
      name: 'device_pairings_code_hash_idx',
    });
    await queryInterface.addIndex('device_pairings', ['exchange_token_hash'], {
      name: 'device_pairings_exchange_hash_idx',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('device_pairings');
  },
};
