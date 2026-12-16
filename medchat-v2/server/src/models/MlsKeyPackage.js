/**
 * MLS KeyPackage Model (RFC 9420).
 * Public one-time group-join bundle published by a device. See
 * migrations/0020-mls-relay.js for the contract.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'MlsKeyPackage',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      userId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      deviceId: { type: DataTypes.STRING(128), allowNull: false },
      ciphersuite: { type: DataTypes.INTEGER, allowNull: false },
      keyPackage: { type: DataTypes.TEXT, allowNull: false },
      keyPackageRef: { type: DataTypes.STRING(128), allowNull: false },
      consumedByUserId: { type: DataTypes.UUID, allowNull: true },
      consumedByDeviceId: { type: DataTypes.STRING(128), allowNull: true },
      consumedAt: { type: DataTypes.DATE, allowNull: true },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
    },
    {
      tableName: 'mls_key_packages',
      indexes: [
        { fields: ['user_id', 'device_id'] },
        { fields: ['key_package_ref'] },
        { fields: ['expires_at'] },
      ],
    }
  );
};
