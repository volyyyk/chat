'use strict';

/**
 * Self-service management of partner API keys. A key is shown exactly once,
 * at creation; afterwards only its prefix and metadata are visible.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const apiKeyService = require('../services/apiKeyService');

function serializeKey(row) {
  const plain = typeof row.get === 'function' ? row.get({ plain: true }) : row;
  return {
    id: plain.id,
    name: plain.name,
    keyPrefix: plain.keyPrefix,
    scopes: plain.scopes,
    lastUsedAt: plain.lastUsedAt,
    revokedAt: plain.revokedAt,
    expiresAt: plain.expiresAt,
    createdAt: plain.createdAt,
  };
}

class PartnerKeysController {
  static async create(req, res, next) {
    try {
      const created = await apiKeyService.createApiKey(models.ApiKey, {
        name: req.body && req.body.name,
        ownerUserId: req.user.id,
        scopes: (req.body && req.body.scopes) || ['read'],
        expiresAt: (req.body && req.body.expiresAt) || null,
      });
      res.status(201).json({ success: true, apiKey: created.apiKey, key: {
        id: created.id,
        name: created.name,
        keyPrefix: created.keyPrefix,
        scopes: created.scopes,
        expiresAt: created.expiresAt,
        createdAt: created.createdAt,
      } });
    } catch (error) {
      next(error);
    }
  }

  static async list(req, res, next) {
    try {
      const rows = await models.ApiKey.findAll({
        where: { ownerUserId: req.user.id, revokedAt: null },
        order: [['createdAt', 'DESC']],
        limit: 100,
      });
      res.json({ success: true, keys: rows.map(serializeKey) });
    } catch (error) {
      next(error);
    }
  }

  static async revoke(req, res, next) {
    try {
      const key = await models.ApiKey.findOne({
        where: { id: req.params.id, ownerUserId: req.user.id },
      });
      if (!key) throw new AppError('Ключ не найден', 404, 'NOT_FOUND');
      if (key.revokedAt) {
        return res.json({ success: true, alreadyRevoked: true, key: serializeKey(key) });
      }
      await key.update({ revokedAt: new Date() });
      res.json({ success: true, key: serializeKey(key) });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = PartnerKeysController;
