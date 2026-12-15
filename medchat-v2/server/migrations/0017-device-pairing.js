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
 * `sealedPayload` holds the initiator's client-encrypted key material for
 * the new device (ciphertext only — the server never sees plaintext keys
 * and cannot decrypt it: it is addressed to the new device's ephemeral
 * X25519 public key).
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
      userId: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
        comment: 'Account the new device is joining',
      },
      initiatorKeyId: {
        type: Sequelize.STRING(64),
        allowNull: false,
        comment: 'keyId of the old (authorised) device that started the pairing',
      },
      codeHash: {
        type: Sequelize.CHAR(64),
        allowNull: false,
        comment: 'SHA-256 of the one-time pairing code; the code itself is never stored',
      },
      oldEphemeralPublicKey: {
        type: Sequelize.TEXT,
        allowNull: false,
        comment: 'Base64 X25519 public key of the initiator session (channel half)',
      },
      newKeyId: {
        type: Sequelize.STRING(64),
        allowNull: true,
        comment: 'Self-declared keyId of the new device at claim time',
      },
      newDeviceName: {
        type: Sequelize.STRING(100),
        allowNull: true,
      },
      newEphemeralPublicKey: {
        type: Sequelize.TEXT,
        allowNull: true,
        comment: 'Base64 X25519 public key of the new device (channel half)',
      },
      sealedPayload: {
        type: Sequelize.TEXT,
        allowNull: true,
        comment: 'Initiator-encrypted key material for the new device; opaque to the server',
      },
      payloadFetchedAt: {
        type: Sequelize.DATE,
        allowNull: true,
        comment: 'When the new device retrieved the sealed payload',
      },
      exchangeTokenHash: {
        type: Sequelize.CHAR(64),
        allowNull: true,
        comment: 'SHA-256 of the single-use login bootstrap token issued on approval',
      },
      exchangeExpiresAt: {
        type: Sequelize.DATE,
        allowNull: true,
      },
      exchangeUsedAt: {
        type: Sequelize.DATE,
        allowNull: true,
      },
      claimAttempts: {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 0,
        comment: 'Failed claim attempts; a small cap keeps guessing hopeless',
      },
      exchangeAttempts: {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      transferManifest: {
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
      claimedAt: { type: Sequelize.DATE, allowNull: true },
      approvedAt: { type: Sequelize.DATE, allowNull: true },
      closedAt: { type: Sequelize.DATE, allowNull: true },
      completedAt: { type: Sequelize.DATE, allowNull: true },
      expiresAt: {
        type: Sequelize.DATE,
        allowNull: false,
        comment: 'The whole session dies with it; a QR is minutes, not days',
      },
      createdAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updatedAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    });

    await queryInterface.addIndex('device_pairings', ['userId'], {
      name: 'device_pairings_user_idx',
    });
    await queryInterface.addIndex('device_pairings', ['codeHash'], {
      name: 'device_pairings_code_hash_idx',
    });
    await queryInterface.addIndex('device_pairings', ['exchangeTokenHash'], {
      name: 'device_pairings_exchange_hash_idx',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('device_pairings');
  },
};
