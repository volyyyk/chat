'use strict';

/**
 * AI run traces: one row per model invocation (chat summary, transcription,
 * prescription draft, triage). Only metadata is required; plaintext prompt and
 * output columns stay NULL unless AI_TRACE_STORE_CONTENT=1 is enabled.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('ai_runs', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      user_id: { type: Sequelize.UUID, allowNull: true },
      chat_id: { type: Sequelize.UUID, allowNull: true },
      kind: { type: Sequelize.STRING(40), allowNull: false },
      provider: { type: Sequelize.STRING(40), allowNull: false },
      model: { type: Sequelize.STRING(160), allowNull: false },
      status: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'success' },
      error_code: { type: Sequelize.STRING(80), allowNull: true },
      latency_ms: { type: Sequelize.INTEGER, allowNull: true },
      prompt_tokens: { type: Sequelize.INTEGER, allowNull: true },
      completion_tokens: { type: Sequelize.INTEGER, allowNull: true },
      prompt_sha256: { type: Sequelize.STRING(64), allowNull: true },
      output_sha256: { type: Sequelize.STRING(64), allowNull: true },
      prompt_text: { type: Sequelize.TEXT, allowNull: true },
      output_text: { type: Sequelize.TEXT, allowNull: true },
      metadata: { type: Sequelize.JSONB, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
    });

    await queryInterface.addIndex('ai_runs', ['user_id', 'created_at'], {
      name: 'ai_runs_user_created_idx',
    });
    await queryInterface.addIndex('ai_runs', ['kind', 'created_at'], {
      name: 'ai_runs_kind_created_idx',
    });
    await queryInterface.addIndex('ai_runs', ['chat_id'], {
      name: 'ai_runs_chat_idx',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('ai_runs');
  },
};
