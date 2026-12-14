'use strict';

/**
 * Идемпотентность отправки: messages.client_message_id.
 *
 * Клиенты ретраят отправку после сетевой ошибки; без клиентского
 * идентификатора сервер создаёт второе сообщение с тем же содержимым
 * (дубль у получателя, двойное списание для платных сообщений).
 *
 * client_message_id генерирует клиент (UUID) и передаёт при каждом повторе;
 * уникальный частичный индекс на (chat_id, sender_id, client_message_id)
 * делает повторную отправку атомарной на стороне БД: второй INSERT с тем же
 * ключом падает с SequelizeUniqueConstraintError, который контроллер
 * превращает в возврат уже созданного сообщения (200, тот же id).
 * Индекс частичный: NULL (сообщения без client_message_id) не конфликтуют.
 */

const TABLE = 'messages';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn(TABLE, 'client_message_id', {
      type: Sequelize.UUID,
      allowNull: true,
      field: 'client_message_id',
    });

    await queryInterface.addIndex(
      TABLE,
      ['chat_id', 'sender_id', 'client_message_id'],
      {
        name: 'messages_chat_sender_client_message_id_unique',
        unique: true,
        where: { client_message_id: { [Sequelize.Op.ne]: null } },
      }
    );
  },

  async down(queryInterface) {
    await queryInterface.removeIndex(TABLE, 'messages_chat_sender_client_message_id_unique');
    await queryInterface.removeColumn(TABLE, 'client_message_id');
  },
};
