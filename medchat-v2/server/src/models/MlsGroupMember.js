/**
 * MLS Group Member Model (RFC 9420).
 * One row per member leaf identity (each user device joins as its own leaf).
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'MlsGroupMember',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      groupId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: 'mls_groups', key: 'id' },
        onDelete: 'CASCADE',
      },
      userId: { type: DataTypes.UUID, allowNull: false },
      deviceId: { type: DataTypes.STRING(128), allowNull: false },
      identity: { type: DataTypes.STRING(256), allowNull: false },
      leafIndex: { type: DataTypes.INTEGER, allowNull: true },
      status: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'active' },
      joinedEpoch: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      removedEpoch: { type: DataTypes.BIGINT, allowNull: true },
      removedAt: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: 'mls_group_members',
      indexes: [
        { fields: ['group_id', 'identity'], unique: true },
        { fields: ['user_id'] },
      ],
    }
  );
};
