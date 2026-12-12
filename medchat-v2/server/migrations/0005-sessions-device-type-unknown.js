'use strict';

/**
 * Сессия без User-Agent: значение 'unknown' для enum_sessions_device_type.
 *
 * AuthService.getDeviceType() возвращает 'unknown', когда клиент не прислал
 * User-Agent (часто это мобильные и сервисные клиенты). В enum столбца
 * sessions.device_type такого значения не было, поэтому INSERT падал на уровне
 * Postgres с "invalid input value for enum ... : unknown", а обработчик логина
 * превращал это в 401 — то есть без User-Agent войти было нельзя вообще.
 *
 * ALTER TYPE ... ADD VALUE нельзя выполнять внутри транзакции на старых
 * версиях Postgres, поэтому миграция объявляет transaction: false.
 */

const ENUM_NAME = 'enum_sessions_device_type';

module.exports = {
  config: { transaction: false },

  async up(queryInterface) {
    await queryInterface.sequelize.query(
      `ALTER TYPE public."${ENUM_NAME}" ADD VALUE IF NOT EXISTS 'unknown'`
    );
  },

  async down() {
    // Удалить значение из enum в Postgres нельзя без пересоздания типа,
    // а данные с 'unknown' при откате потерялись бы. Откат оставлен пустым.
  },
};
