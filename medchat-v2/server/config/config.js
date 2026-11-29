// Конфиг sequelize-cli для db:migrate / db:migrate:undo / db:create.
// Переменные окружения те же, что у приложения (src/config/database.js):
// DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, DB_DIALECT, DB_SSL.
// NODE_ENV выбирает секцию (по умолчанию development); в test БД получает
// суффикс _test — так же, как в database.js.
const dotenv = require('dotenv');

dotenv.config();

const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, DB_DIALECT, DB_SSL } =
  process.env;

module.exports = {
  development: {
    username: DB_USER || 'postgres',
    password: DB_PASSWORD || 'postgres',
    database: DB_NAME || 'medchat_v2',
    host: DB_HOST || 'localhost',
    port: DB_PORT || 5432,
    dialect: DB_DIALECT || 'postgres',
  },
  test: {
    username: DB_USER || 'postgres',
    password: DB_PASSWORD || 'postgres',
    database: `${DB_NAME || 'medchat_v2'}_test`,
    host: DB_HOST || 'localhost',
    port: DB_PORT || 5432,
    dialect: DB_DIALECT || 'postgres',
  },
  production: {
    username: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME || 'medchat_v2',
    host: DB_HOST,
    port: DB_PORT || 5432,
    dialect: DB_DIALECT || 'postgres',
    dialectOptions: {
      // Как в src/config/database.js: прод по умолчанию требует TLS
      // (managed-Postgres); deploy-контур с postgres в той же compose-сети
      // ставит DB_SSL=false.
      ssl:
        DB_SSL === 'false'
          ? false
          : {
              require: true,
              rejectUnauthorized: false,
            },
    },
  },
};
