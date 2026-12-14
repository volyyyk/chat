'use strict';

/**
 * One addressed device of one relayed file.
 *
 * A file is deleted from object storage only after every addressed device
 * acknowledged the complete file, or after the 72-hour relay TTL. Partial
 * downloads never delete anything.
 */

module.exports = (sequelize, DataTypes) => {
  const FileDelivery = sequelize.define(
    'FileDelivery',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      fileId: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'file_id',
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
      tableName: 'file_deliveries',
      underscored: true,
      timestamps: true,
      // Hard deletes only, like message deliveries.
      paranoid: false,
      indexes: [
        {
          name: 'file_deliveries_target_unique',
          unique: true,
          fields: ['file_id', 'recipient_user_id', 'device_key_id'],
        },
        { name: 'file_deliveries_expires_idx', fields: ['expires_at'] },
      ],
    }
  );

  FileDelivery.associate = (models) => {
    FileDelivery.belongsTo(models.File, {
      foreignKey: 'fileId',
      as: 'file',
      onDelete: 'CASCADE',
    });
    models.File.hasMany(FileDelivery, {
      foreignKey: 'fileId',
      as: 'deliveries',
      onDelete: 'CASCADE',
    });
  };

  return FileDelivery;
};
