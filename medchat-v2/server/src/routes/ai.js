'use strict';

/**
 * AI Routes
 * /api/ai/models            — local summary models and provider availability
 * /api/ai/chat-summary      — structured chat summary on the local tiny model
 * /api/ai/transcribe        — voice message transcription
 * /api/ai/prescription-draft — doctor-only structured visit/prescription draft
 */

const express = require('express');
const multer = require('multer');
const AiController = require('../controllers/aiController');
const { authenticate, isDoctor } = require('../middleware/auth');
const { AppError } = require('../middleware/errorHandler');
const { transcriptionConfig } = require('../config/ai');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: transcriptionConfig().maxBytes, files: 1 },
});

function audioUpload(req, res, next) {
  upload.fields([
    { name: 'audio', maxCount: 1 },
    { name: 'file', maxCount: 1 },
  ])(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      return next(new AppError(
        `Аудиофайл больше ${Math.round(transcriptionConfig().maxBytes / (1024 * 1024))} МБ`,
        413,
        'PAYLOAD_TOO_LARGE'
      ));
    }
    if (error instanceof multer.MulterError) {
      return next(new AppError('Ошибка загрузки аудиофайла', 400, 'VALIDATION_ERROR'));
    }
    return next(error);
  });
}

router.use(authenticate());

router.get('/models', AiController.info);
router.post('/chat-summary', AiController.summary);
router.post('/transcribe', audioUpload, AiController.transcribe);
router.post('/prescription-draft', isDoctor(), AiController.prescriptionDraft);

module.exports = router;
