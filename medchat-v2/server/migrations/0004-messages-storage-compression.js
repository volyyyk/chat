'use strict';

/**
 * Хранение переписки: LZ4 для TOAST-значений messages.
 *
 * Большие TEXT/JSONB-значения Postgres и так выносит в TOAST и сжимает, но по
 * умолчанию алгоритм pglz — медленный и со слабым сжатием. LZ4 (PostgreSQL 14+)
 * быстрее и плотнее, поэтому E2E-конверты (metadata.e2e на каждое устройство)
 * и длинные сообщения занимают меньше места без изменений в коде приложения.
 *
 * Сжатие применяется к новым записям; существующие строки пережимаются при
 * следующем UPDATE (VACUUM FULL не нужен).
 */

const COLUMNS = ['content', 'metadata'];

module.exports = {
  async up(queryInterface) {
    for (const column of COLUMNS) {
      await queryInterface.sequelize.query(
        `ALTER TABLE messages ALTER COLUMN "${column}" SET COMPRESSION lz4`
      );
    }
    // Порядок keyset-выборки: (chat_id, created_at DESC, id DESC). Индекс с id
    // позволяет дочитать тай-брейк без сортировки по одинаковым createdAt.
    await queryInterface.sequelize.query(
      'CREATE INDEX IF NOT EXISTS messages_chat_created_id_idx ON messages (chat_id, created_at DESC, id DESC)'
    );
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(
      'DROP INDEX IF EXISTS messages_chat_created_id_idx'
    );
    for (const column of COLUMNS) {
      await queryInterface.sequelize.query(
        `ALTER TABLE messages ALTER COLUMN "${column}" SET COMPRESSION default`
      );
    }
  },
};
