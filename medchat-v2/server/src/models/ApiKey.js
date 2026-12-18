/**
 * Partner API key. Only the SHA-256 hash is stored; the raw key is shown
 * once on creation. Keys carry scopes and can be revoked or expired.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const ApiKey = sequelize.define(
    'ApiKey',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      name: { type: DataTypes.STRING(120), allowNull: false },
      keyPrefix: { type: DataTypes.STRING(20), allowNull: false, unique: true },
      keyHash: { type: DataTypes.STRING(64), allowNull: false, unique: true },
      ownerUserId: { type: DataTypes.UUID, allowNull: false },
      scopes: { type: DataTypes.JSONB, allowNull: false, defaultValue: ['read'] },
      lastUsedAt: { type: DataTypes.DATE, allowNull: true },
      revokedAt: { type: DataTypes.DATE, allowNull: true },
      expiresAt: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: 'api_keys',
      indexes: [
        { fields: ['owner_user_id'] },
        { fields: ['key_hash'] },
      ],
    }
  );
  return ApiKey;
};
