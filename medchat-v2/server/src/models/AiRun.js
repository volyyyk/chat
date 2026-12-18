/**
 * AI call trace. Stores routing metadata (kind, provider, model, latency,
 * tokens, hashes) for every model invocation. Prompt/output text is stored
 * only when AI_TRACE_STORE_CONTENT=1, because chat text may contain medical
 * data that the server otherwise never sees in plaintext.
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'AiRun',
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true, allowNull: false },
      userId: { type: DataTypes.UUID, allowNull: true },
      chatId: { type: DataTypes.UUID, allowNull: true },
      kind: { type: DataTypes.STRING(40), allowNull: false },
      provider: { type: DataTypes.STRING(40), allowNull: false },
      model: { type: DataTypes.STRING(160), allowNull: false },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'success' },
      errorCode: { type: DataTypes.STRING(80), allowNull: true },
      latencyMs: { type: DataTypes.INTEGER, allowNull: true },
      promptTokens: { type: DataTypes.INTEGER, allowNull: true },
      completionTokens: { type: DataTypes.INTEGER, allowNull: true },
      promptSha256: { type: DataTypes.STRING(64), allowNull: true },
      outputSha256: { type: DataTypes.STRING(64), allowNull: true },
      promptText: { type: DataTypes.TEXT, allowNull: true },
      outputText: { type: DataTypes.TEXT, allowNull: true },
      metadata: { type: DataTypes.JSONB, allowNull: true },
    },
    {
      tableName: 'ai_runs',
      paranoid: false,
      indexes: [
        { fields: ['user_id', 'created_at'] },
        { fields: ['kind', 'created_at'] },
        { fields: ['chat_id'] },
      ],
    }
  );
};
