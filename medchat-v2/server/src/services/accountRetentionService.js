'use strict';

/**
 * Удаление неактивных аккаунтов (согласованная модель §3.9).
 *
 * Аккаунт удаляется, если с последнего успешного входа с любого
 * авторизованного устройства прошло больше `account_retention.current` дней
 * его юрисдикции (политика регионального профиля, единица — дни). Успешный
 * вход сбрасывает срок, потому что обновляет `last_login_at` (authService).
 *
 * Удаление повторяет серверную часть ручного удаления:
 *  - инвалидируется пароль (случайный bcrypt-хеш) и все refresh-токены;
 *  - уничтожаются сессии, токены сброса, авторизации устройств и ключи
 *    (UserKey, UserIdentity, KeyBackup, OlmOneTimeKey, MLS KeyPackage и
 *    членство в MLS-группах) — offline-устройство при следующем контакте с
 *    сервером получает отказ, старые ключи недействительны;
 *  - PII (email, username, имя, телефон, аватар) заменяется
 *    неопознаваемыми значениями; счётчики аудита остаются обезличенными.
 *
 * Релейные копии сообщений и файлов не трогаем намеренно: они и так живут
 * не дольше 72-часового relay TTL (relayService), быстрее — только если это
 * делает владелец чата. Файлы другому врачу при удалении не передаются.
 */

const crypto = require('crypto');

const models = require('../models');
const logger = require('../utils/logger');
const { getProfile, listJurisdictionIds } = require('../regional/profiles');
const AuthService = require('./authService');

const RETENTION_CATEGORY = 'account_retention';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Эффективный срок хранения неактивного аккаунта (дней) для юрисдикции.
 * Бросает POLICY_CATEGORY_MISSING, если профиль категорию не описывает:
 * молча удалять по чужому значению нельзя.
 */
function retentionDaysFor(jurisdictionId) {
  const profile = getProfile(jurisdictionId);
  const policy = profile.categories[RETENTION_CATEGORY];
  if (!policy || typeof policy.current !== 'number' || policy.current <= 0) {
    const error = new Error(
      `Политика ${RETENTION_CATEGORY} не описана для профиля ${profile.id}`
    );
    error.code = 'POLICY_CATEGORY_MISSING';
    throw error;
  }
  return policy.current;
}

function dormantWhere(jurisdictionId, cutoff) {
  return {
    jurisdiction: jurisdictionId,
    // system_admin управляется вручную и не удаляется по неактивности.
    role: { [models.Sequelize.Op.ne]: 'system_admin' },
    // Гостевые и никогда не входившие записи (last_login_at IS NULL) под
    // правило не попадают: срок считается от успешного входа.
    lastLoginAt: { [models.Sequelize.Op.ne]: null, [models.Sequelize.Op.lt]: cutoff },
  };
}

/**
 * Серверная часть удаления аккаунта: то же, что при ручном удалении.
 * Возвращает количество отозванных refresh-токенов для отчёта.
 */
async function deleteAccountData(userId) {
  // 1. Пароль заменяется случайным: даже копия старого хеша не входит.
  const randomSecret = crypto.randomBytes(32).toString('hex');
  await models.User.update(
    {
      [AuthService.PASSWORD_ATTR]: await AuthService.hashPassword(randomSecret),
      status: 'deleted',
      email: `deleted-${userId}@deleted.invalid`,
      username: `deleted-${userId}`,
      firstName: 'Аккаунт удалён',
      lastName: 'Аккаунт удалён',
      phone: null,
      avatar: null,
    },
    { where: { id: userId } }
  );

  // 2. Сессии, refresh-токены, токены сброса и push-подписки.
  await AuthService.revokeAllRefreshTokens(userId, 'account_deleted');
  await models.Session.destroy({ where: { userId } });
  AuthService.disconnectUserSockets(userId);
  if (models.PasswordResetToken) {
    await models.PasswordResetToken.destroy({ where: { userId } });
  }
  if (models.Notification) {
    await models.Notification.destroy({ where: { userId } });
  }

  // 3. Авторизации устройств и криптографический материал: offline-устройства
  //    теряют авторизацию, старые ключи инвалидируются.
  if (models.Device) {
    await models.Device.destroy({ where: { userId } });
  }
  if (models.DevicePairing) {
    await models.DevicePairing.destroy({ where: { userId } });
  }
  if (models.UserKey) {
    await models.UserKey.destroy({ where: { userId } });
  }
  if (models.UserIdentity) {
    await models.UserIdentity.destroy({ where: { userId } });
  }
  if (models.KeyBackup) {
    await models.KeyBackup.destroy({ where: { userId } });
  }
  if (models.OlmOneTimeKey) {
    await models.OlmOneTimeKey.destroy({ where: { userId } });
  }
  if (models.MlsKeyPackage) {
    await models.MlsKeyPackage.destroy({ where: { userId } });
  }
  if (models.MlsGroupMember) {
    await models.MlsGroupMember.destroy({ where: { userId } });
  }
}

/**
 * Разовый sweep: удаляет аккаунты, не входившие дольше политики их
 * юрисдикции. Возвращает { deleted: [id...], byJurisdiction: {...} }.
 */
async function sweepInactiveAccounts(now = new Date()) {
  const summary = { deleted: [], byJurisdiction: {} };

  for (const jurisdictionId of listJurisdictionIds()) {
    let retentionDays;
    try {
      retentionDays = retentionDaysFor(jurisdictionId);
    } catch (error) {
      // Профиль без категории не блокирует остальные юрисдикции, но ошибка
      // не молчит: удалить по умолчанию "на всякий случай" нельзя.
      logger.error('Account retention policy missing', {
        jurisdictionId,
        message: error.message,
      });
      continue;
    }

    const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
    const dormant = await models.User.findAll({
      where: dormantWhere(jurisdictionId, cutoff),
      attributes: ['id'],
    });

    for (const user of dormant) {
      try {
        await deleteAccountData(user.id);
        summary.deleted.push(user.id);
        summary.byJurisdiction[jurisdictionId] =
          (summary.byJurisdiction[jurisdictionId] || 0) + 1;
      } catch (error) {
        logger.error('Account retention deletion failed', {
          userId: user.id,
          jurisdictionId,
          message: error.message,
        });
      }
    }
  }

  return summary;
}

module.exports = {
  RETENTION_CATEGORY,
  retentionDaysFor,
  deleteAccountData,
  sweepInactiveAccounts,
};
