'use strict';

/**
 * AI Controller
 * Chat summary (local tiny model), voice transcription, prescription draft,
 * and model/provider info. Every call is traced in ai_runs (metadata only by
 * default; prompt/output text only with AI_TRACE_STORE_CONTENT=1).
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { canAccessChat } = require('../utils/chatAccess');
const localSummarizer = require('../services/localSummarizer');
const llmClient = require('../services/llmClient');
const transcriptionService = require('../services/transcriptionService');
const prescriptionDraftService = require('../services/prescriptionDraftService');
const { recordAiRun } = require('../services/aiTrace');
const { summaryConfig, traceStoreContent } = require('../config/ai');
const { chatSummarySchema, transcribeSchema } = require('../validators/ai');

function validationError(error) {
  return new AppError('Некорректный запрос', 400, 'VALIDATION_ERROR', {
    issues: error.details.map((d) => d.message),
  });
}

async function safeTrace(entry) {
  try {
    return await recordAiRun(entry);
  } catch (error) {
    return null;
  }
}

class AiController {
  static async info(req, res, next) {
    try {
      res.json({
        success: true,
        data: {
          summary: {
            engine: 'local',
            models: localSummarizer.listTinyModels(),
            active: localSummarizer.modelStatus(),
            config: {
              maxNewTokens: summaryConfig().maxNewTokens,
              timeoutMs: summaryConfig().timeoutMs,
            },
          },
          llm: {
            configured: llmClient.providerSummary(),
          },
          transcription: {
            configured: transcriptionService.isConfigured(),
          },
          traceStoreContent: traceStoreContent(),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async summary(req, res, next) {
    const startedAt = Date.now();
    let chatId = null;
    try {
      const { value, error } = chatSummarySchema.validate(req.body || {}, {
        abortEarly: false,
        stripUnknown: true,
      });
      if (error) throw validationError(error);

      if (value.chatId) {
        const chat = await models.Chat.findByPk(value.chatId);
        if (!chat || !(await canAccessChat(req.user, chat))) {
          throw new AppError('Доступ к чату запрещён', 403, 'FORBIDDEN');
        }
        chatId = chat.id;
      }

      const result = await localSummarizer.summarizeChat(value.messages, { locale: value.locale });
      const aiRunId = await safeTrace({
        userId: req.user.id,
        chatId,
        kind: 'chat_summary',
        provider: 'local',
        model: result.model,
        status: 'success',
        latencyMs: result.latencyMs,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        prompt: result.promptText,
        output: result.summary,
        metadata: {
          promptVersion: result.promptVersion,
          locale: result.locale,
          modelKey: result.modelKey,
          messageCount: value.messages.length,
        },
      });

      res.json({
        success: true,
        data: {
          summary: result.summary,
          provider: 'local',
          model: result.model,
          modelKey: result.modelKey,
          promptVersion: result.promptVersion,
          locale: result.locale,
          latencyMs: result.latencyMs,
          tokens: {
            prompt: result.promptTokens,
            completion: result.completionTokens,
          },
          aiRunId,
        },
      });
    } catch (error) {
      await safeTrace({
        userId: req.user && req.user.id,
        chatId,
        kind: 'chat_summary',
        provider: 'local',
        model: localSummarizer.modelStatus().id,
        status: 'error',
        errorCode: error.code || 'AI_ERROR',
        latencyMs: Date.now() - startedAt,
      });
      next(error);
    }
  }

  static async transcribe(req, res, next) {
    const startedAt = Date.now();
    try {
      const audioFile = (req.files && ((req.files.audio && req.files.audio[0]) || (req.files.file && req.files.file[0])))
        || req.file;
      if (!audioFile || !audioFile.buffer) {
        throw new AppError('Аудиофайл не передан (ожидается multipart-поле audio)', 400, 'VALIDATION_ERROR');
      }
      const { value, error } = transcribeSchema.validate(req.body || {}, {
        abortEarly: false,
        stripUnknown: true,
      });
      if (error) throw validationError(error);

      const result = await transcriptionService.transcribeAudio({
        buffer: audioFile.buffer,
        mimetype: audioFile.mimetype,
        filename: audioFile.originalname,
        language: value.language,
      });

      const aiRunId = await safeTrace({
        userId: req.user.id,
        kind: 'transcription',
        provider: result.provider,
        model: result.model,
        status: 'success',
        latencyMs: result.latencyMs,
        output: result.text,
        metadata: {
          bytes: audioFile.size || audioFile.buffer.length,
          language: result.language,
        },
      });

      res.json({
        success: true,
        data: {
          text: result.text,
          provider: result.provider,
          model: result.model,
          language: result.language,
          latencyMs: result.latencyMs,
          attempts: result.attempts || [],
          aiRunId,
        },
      });
    } catch (error) {
      await safeTrace({
        userId: req.user && req.user.id,
        kind: 'transcription',
        provider: 'none',
        model: 'none',
        status: 'error',
        errorCode: error.code || 'AI_ERROR',
        latencyMs: Date.now() - startedAt,
      });
      next(error);
    }
  }

  static async prescriptionDraft(req, res, next) {
    const startedAt = Date.now();
    try {
      const result = await prescriptionDraftService.generateDraft(req.body || {});
      const aiRunId = await safeTrace({
        userId: req.user.id,
        kind: 'prescription_draft',
        provider: result.provider,
        model: result.model,
        status: 'success',
        latencyMs: result.latencyMs,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        prompt: result.promptText,
        output: result.outputText,
        metadata: {
          promptVersion: result.promptVersion,
          attempts: result.attempts,
        },
      });

      res.json({
        success: true,
        data: {
          draft: result.draft,
          provider: result.provider,
          model: result.model,
          latencyMs: result.latencyMs,
          tokens: {
            prompt: result.promptTokens,
            completion: result.completionTokens,
          },
          promptVersion: result.promptVersion,
          aiRunId,
        },
      });
    } catch (error) {
      await safeTrace({
        userId: req.user && req.user.id,
        kind: 'prescription_draft',
        provider: 'unknown',
        model: 'unknown',
        status: 'error',
        errorCode: error.code || 'AI_ERROR',
        latencyMs: Date.now() - startedAt,
      });
      next(error);
    }
  }
}

module.exports = AiController;
