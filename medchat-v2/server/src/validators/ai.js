'use strict';

const Joi = require('joi');

const summaryMessageSchema = Joi.object({
  role: Joi.string().valid('doctor', 'patient', 'system', 'other', 'user', 'assistant').required(),
  text: Joi.string().trim().min(1).max(4000).required(),
});

const chatSummarySchema = Joi.object({
  chatId: Joi.string().uuid().optional(),
  messages: Joi.array().items(summaryMessageSchema).min(1).max(200).required(),
  locale: Joi.string().valid('ru', 'en').default('ru'),
  consent: Joi.boolean().valid(true).required(),
});

const transcribeSchema = Joi.object({
  language: Joi.string().valid('ru', 'en', 'auto').default('ru'),
});

module.exports = {
  summaryMessageSchema,
  chatSummarySchema,
  transcribeSchema,
};
