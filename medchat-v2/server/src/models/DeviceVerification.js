/**
 * Device Verification Model
 *
 * A user's out-of-band confirmation that a peer device holds the identity key
 * it claims: the two users compared safety numbers (or scanned a QR code) and
 * the verifier recorded it here. Only the fact of verification and the number
 * the user saw are stored — never a private key, and never another user's
 * verification of you (each user sees only their own confirmations).
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const DeviceVerification = sequelize.define(
    'DeviceVerification',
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
      keyId: {
        type: DataTypes.STRING(255),
        allowNull: false,
      },
      targetUserId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      targetKeyId: {
        type: DataTypes.STRING(255),
        allowNull: false,
      },
      safetyNumber: {
        type: DataTypes.STRING(120),
        allowNull: false,
      },
      method: {
        type: DataTypes.ENUM('qr', 'numeric', 'manual'),
        allowNull: false,
        defaultValue: 'manual',
      },
      verifiedAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      tableName: 'device_verifications',
      timestamps: true,
      underscored: true,
      indexes: [
        {
          unique: true,
          fields: ['user_id', 'key_id', 'target_key_id'],
          name: 'device_verifications_owner_target_unique',
        },
        { fields: ['target_user_id'], name: 'device_verifications_target_user' },
      ],
    }
  );

  return DeviceVerification;
};
