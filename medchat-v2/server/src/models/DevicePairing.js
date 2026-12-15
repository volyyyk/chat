/**
 * Device Pairing Model
 * One QR pairing session between an authorised device (initiator) and a
 * new device that is not signed in yet. See migrations/0017-device-pairing.js
 * for the field contract and the one-way status lifecycle.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const DevicePairing = sequelize.define(
    'DevicePairing',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      userId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      initiatorKeyId: {
        type: DataTypes.STRING(64),
        allowNull: false,
      },
      codeHash: {
        type: DataTypes.CHAR(64),
        allowNull: false,
      },
      oldEphemeralPublicKey: {
        type: DataTypes.TEXT,
        allowNull: false,
      },
      newKeyId: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      newDeviceName: {
        type: DataTypes.STRING(100),
        allowNull: true,
      },
      newEphemeralPublicKey: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      sealedPayload: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      payloadFetchedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      exchangeTokenHash: {
        type: DataTypes.CHAR(64),
        allowNull: true,
      },
      exchangeExpiresAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      exchangeUsedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      claimAttempts: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      exchangeAttempts: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      transferManifest: {
        type: DataTypes.JSONB,
        allowNull: true,
      },
      status: {
        type: DataTypes.ENUM(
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
      claimedAt: { type: DataTypes.DATE, allowNull: true },
      approvedAt: { type: DataTypes.DATE, allowNull: true },
      closedAt: { type: DataTypes.DATE, allowNull: true },
      completedAt: { type: DataTypes.DATE, allowNull: true },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
    },
    {
      tableName: 'device_pairings',
      indexes: [
        { fields: ['user_id'] },
        { fields: ['code_hash'] },
        { fields: ['exchange_token_hash'] },
      ],
    }
  );

  return DevicePairing;
};
