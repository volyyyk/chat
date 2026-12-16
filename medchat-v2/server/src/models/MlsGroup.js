/**
 * MLS Group Model (RFC 9420).
 * Routing metadata for one MLS group bound to a Loomed chat; no group
 * secrets live here. See migrations/0020-mls-relay.js.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'MlsGroup',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      mlsGroupId: { type: DataTypes.STRING(128), allowNull: false, unique: true },
      chatId: {
        type: DataTypes.UUID,
        allowNull: true,
        references: { model: 'chats', key: 'id' },
        onDelete: 'CASCADE',
      },
      ciphersuite: { type: DataTypes.INTEGER, allowNull: false },
      epoch: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      createdByUserId: { type: DataTypes.UUID, allowNull: false },
      createdByDeviceId: { type: DataTypes.STRING(128), allowNull: false },
      status: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'active' },
    },
    {
      tableName: 'mls_groups',
      indexes: [{ fields: ['chat_id'] }],
    }
  );
};
