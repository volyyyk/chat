'use strict';

/**
 * One addressed device of one relayed message.
 *
 * A row exists per device the message was sealed for (v3 envelope `to`) or per
 * recipient user for legacy per-user boxes (`device_key_id` = ''). The payload
 * may leave the server only after every row for the message is acknowledged, and
 * never later than `expires_at` (72 hours).
 */

module.exports = (sequelize, DataTypes) => {
  const MessageDelivery = sequelize.define(
    'MessageDelivery',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      messageId: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'message_id',
      },
      chatId: {
        type: DataTypes.UUID,
        allowNull: true,
        field: 'chat_id',
      },
      recipientUserId: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'recipient_user_id',
      },
      deviceKeyId: {
        type: DataTypes.STRING,
        allowNull: false,
        defaultValue: '',
        field: 'device_key_id',
      },
      ackedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'acked_at',
      },
      expiresAt: {
        type: DataTypes.DATE,
        allowNull: false,
        field: 'expires_at',
      },
    },
    {
      tableName: 'message_deliveries',
      underscored: true,
      timestamps: true,
      // Relay rows must be hard-deleted: a soft-deleted delivery would keep the
      // payload referenced and defeat the ephemeral guarantee.
      paranoid: false,
      indexes: [
        {
          name: 'message_deliveries_target_unique',
          unique: true,
          fields: ['message_id', 'recipient_user_id', 'device_key_id'],
        },
        { name: 'message_deliveries_expires_idx', fields: ['expires_at'] },
        { name: 'message_deliveries_recipient_idx', fields: ['recipient_user_id', 'acked_at'] },
      ],
    }
  );

  MessageDelivery.associate = (models) => {
    MessageDelivery.belongsTo(models.Message, {
      foreignKey: 'messageId',
      as: 'message',
      onDelete: 'CASCADE',
    });
    models.Message.hasMany(MessageDelivery, {
      foreignKey: 'messageId',
      as: 'deliveries',
      onDelete: 'CASCADE',
    });
  };

  return MessageDelivery;
};
