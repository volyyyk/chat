/**
 * MLS Message Model (RFC 9420 relay).
 * Ciphertext only, kept at most 72 hours and purged once every added
 * device acknowledges local storage. See migrations/0020-mls-relay.js.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'MlsMessage',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      mlsGroupId: { type: DataTypes.STRING(128), allowNull: false },
      chatId: { type: DataTypes.UUID, allowNull: true },
      epoch: { type: DataTypes.BIGINT, allowNull: false },
      senderUserId: { type: DataTypes.UUID, allowNull: false },
      senderDeviceId: { type: DataTypes.STRING(128), allowNull: false },
      messageType: { type: DataTypes.STRING(32), allowNull: false },
      ciphertext: { type: DataTypes.TEXT, allowNull: false },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
    },
    {
      tableName: 'mls_messages',
      indexes: [
        { fields: ['mls_group_id', 'epoch', 'created_at'] },
        { fields: ['expires_at'] },
      ],
    }
  );
};
