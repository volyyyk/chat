/**
 * MLS Message Receipt Model.
 * One row per addressed recipient device; `storedAt` is set only after
 * the device wrote and integrity-checked the message locally.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'MlsMessageReceipt',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      messageId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'mls_messages', key: 'id' },
        onDelete: 'CASCADE',
      },
      userId: { type: DataTypes.UUID, allowNull: false },
      deviceId: { type: DataTypes.STRING(128), allowNull: false },
      storedAt: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: 'mls_message_receipts',
      indexes: [
        { fields: ['message_id', 'device_id'], unique: true },
        { fields: ['stored_at'] },
      ],
    }
  );
};
