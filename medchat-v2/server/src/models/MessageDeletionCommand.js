'use strict';

/**
 * A signed tombstone that tells a device "message X is deleted everywhere".
 *
 * "Delete for both" may not depend on a device being online: the command is
 * fanned out to every addressed device (same fan-out as the relay envelopes)
 * and stays pending until that device applies the deletion and acknowledges.
 * The row holds ids and a signature only — never payload content — so keeping
 * it for a few days after the relay copy is purged stores no message history.
 */

module.exports = (sequelize, DataTypes) => {
  const MessageDeletionCommand = sequelize.define(    'MessageDeletionCommand',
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
      issuedByUserId: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'issued_by_user_id',
      },
      targetUserId: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'target_user_id',
      },
      deviceKeyId: {
        type: DataTypes.STRING,
        allowNull: false,
        defaultValue: '',
        field: 'device_key_id',
      },
      // Signature of the issuing device over the canonical tombstone (format
      // MCT1, see src/utils/tombstoneSignature.js). The server rejects an
      // unsigned or badly signed command; null only exists for rows written
      // before verification was enforced.
      signature: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      // Client-chosen id shared by every per-device row of one command; a
      // replayed command carries a different id than the signed original.
      commandId: {
        type: DataTypes.UUID,
        allowNull: true,
        field: 'command_id',
      },
      // The instant the device signed, kept apart from the database insert
      // time so a repeated command is verified against the exact bytes that
      // were signed. Null only for rows written before signatures existed.
      signedCreatedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'signed_created_at',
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
      tableName: 'message_deletion_commands',
      underscored: true,
      timestamps: true,
      // Tombstones are hard-deleted: they are metadata, but the server keeps no
      // permanent index of deletions either.
      paranoid: false,
      indexes: [
        {
          name: 'message_deletion_commands_target_unique',
          unique: true,
          fields: ['message_id', 'target_user_id', 'device_key_id'],
        },
        { name: 'message_deletion_commands_expires_idx', fields: ['expires_at'] },
        {
          name: 'message_deletion_commands_pending_idx',
          fields: ['target_user_id', 'acked_at'],
        },
      ],
    }
  );

  // No belongsTo with CASCADE here on purpose: the ephemeral relay purge
  // destroys the message row while the tombstones must survive it — they are
  // what tells an offline device about the deletion. message_id is a plain id,
  // not a foreign key.

  return MessageDeletionCommand;
};
