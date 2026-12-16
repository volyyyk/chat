/**
 * LOOMED Trace event stored on the server (72h TTL).
 * Only whitelisted diagnostics metadata; never message or file content.
 * See migrations/0021-trace-events.js and services/traceService.js.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'TraceEvent',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      userId: { type: DataTypes.UUID, allowNull: false },
      eventId: { type: DataTypes.STRING(128), allowNull: false },
      traceId: { type: DataTypes.STRING(128), allowNull: false },
      requestId: { type: DataTypes.STRING(128), allowNull: true },
      route: { type: DataTypes.STRING(256), allowNull: true },
      accountRef: { type: DataTypes.STRING(128), allowNull: true },
      deviceId: { type: DataTypes.STRING(128), allowNull: true },
      component: { type: DataTypes.STRING(120), allowNull: true },
      eventType: { type: DataTypes.STRING(120), allowNull: false },
      result: { type: DataTypes.STRING(32), allowNull: true },
      durationMs: { type: DataTypes.INTEGER, allowNull: true },
      errorCode: { type: DataTypes.STRING(120), allowNull: true },
      policyVersion: { type: DataTypes.STRING(64), allowNull: true },
      clientTimestamp: { type: DataTypes.DATE, allowNull: true },
      expiresAt: { type: DataTypes.DATE, allowNull: false },
    },
    {
      tableName: 'trace_events',
      paranoid: false,
      indexes: [
        { unique: true, fields: ['user_id', 'event_id'] },
        { fields: ['user_id', 'created_at', 'id'] },
        { fields: ['trace_id'] },
        { fields: ['request_id'] },
        { fields: ['expires_at'] },
      ],
    }
  );
};
