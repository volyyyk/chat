# Аудит безопасности: MedChat v1 vs MedChat v2

Исторический обзор: ноябрь 2026. Сравнивает `medchat/` (v1) и раннюю архитектуру `medchat-v2/`. Это не независимый аудит, не пентест и не заключение о соответствии законодательству. Актуальные ограничения и фактический статус feature-ветки см. в [CLIENT_STATUS.md](CLIENT_STATUS.md), [OLM_INTEGRATION_STATUS.md](OLM_INTEGRATION_STATUS.md) и [E2E_PROTOCOL.md](E2E_PROTOCOL.md).

## Повторная проверка перед staging — 03.12.2026

Повторно проверена фактическая реализация feature-ветки. В ходе этой итерации обнаружены и исправлены:

- Request logger записывал значения всех query-параметров и route params. Теперь логируются только имена query keys; значения, params и тела запросов исключены. Входящий `X-Request-ID` принимается только в ограниченном безопасном формате, иначе генерируется серверный UUID.
- Глобальные Express body parsers принимали JSON и URL-encoded тела до 50 МБ. Для обычных API-запросов установлены пределы 1 МБ и 64 КБ соответственно, а URL-encoded parameterLimit ограничен 100. Multipart file uploads обслуживаются отдельными маршрутами.
- SMS OTP хранился в `VerificationToken.token` как `salt:code`, то есть сам шестизначный код оставался доступен при чтении БД. Теперь сохраняется только HMAC-SHA256 digest, привязанный к назначению и user ID; сравнение выполняется через `timingSafeEqual`.
- Password reset token хранился в БД в исходном виде и мог быть использован двумя конкурентными запросами до отметки `usedAt`. Теперь сохраняется только keyed digest, а одноразовое использование захватывается условным SQL UPDATE с проверкой `usedAt IS NULL` и срока действия.
- Добавлены регрессионные тесты для redaction логов, безопасного request ID, digest-формата OTP/reset token и защиты от повторного использования reset token.

Уточнение по предыдущим заметкам аудита: при повторной проверке текущего исходного кода не подтвердились утверждения, что SMS-код возвращается в staging, что reset flow обращается к необъявленному идентификатору `NODE_ENV`, или что текущий auth service пишет reset/OTP значения в логи. Staging уже блокируется через `isProductionLike()`, а reset flow использует `process.env.NODE_ENV`. Не следует считать эти старые формулировки актуальными дефектами.

Проверка rate limiter в текущем коде также подтверждает, что auth-specific limiter не содержит path-based skip и смонтирован на `/api/auth`; этот пункт не является текущей открытой находкой.

Остаются release gates: GitHub ruleset для main пока не требует успешных status checks; SMTP/SMS/push credentials и EAS project credentials отсутствуют; backup restore drill на отдельном целевом окружении, независимый security review и внешний pentest не выполнены. До их закрытия — только синтетические данные.

## Резюме

Ранний v2 устранил несколько архитектурных и серверных дефектов v1, но это не доказывает превосходство по всем угрозам. E2E-контракт и клиентские реализации продолжают развиваться; хранение метаданных, управление ключами, резервное копирование, транспорт и восстановление сессий требуют отдельных проверок. Исторические исправления ниже не следует трактовать как полный security sign-off.

## Сравнение по категориям

| Категория | MedChat v1 | MedChat v2 | Вывод |
|---|---|---|---|
| Идентификация сторон | Нет: клиент сам заявляет любой `doctorId`/`patientId`, сервер верит на слово | JWT + учетные записи в БД, проверка статуса, пароли bcrypt (cost 12) | v2 строго лучше |
| Подтверждение врачей | Отсутствует | Код клиники + подтверждение администратором (`invitationStatus`) | v2 строго лучше |
| Разграничение прав (RBAC) | Нет ролей | 4 роли + middleware `authorize`, проверка принадлежности к клинике | v2 строго лучше |
| Сквозное шифрование | X25519 + secretbox (клиентские ключи) | То же + ключи в профилях пользователей, поля `isEncrypted`, `encryptionKeyId` | Паритет |
| Защита от подбора пароля | Нет паролей вообще | Глобальный rate limit + Redis-backed лимит 10 попыток / 15 мин; auth middleware не должен path-skip-ить смонтированные маршруты | Требует CI-подтверждения исправления |
| Rate limiting | Token bucket в памяти одного процесса; счетчики обнуляются каждые 60 сек | Redis store, memory fallback только при недоступности модуля; runtime store errors fail closed | v2 лучше после регрессионного теста |
| Заголовки безопасности | helmet | helmet + compression + явный CORS с allowlist | v2 не хуже |
| Логирование и аудит ошибок | Winston, лог соединений | Структурированные логи + requestId, модель `AuditLog`, errorHandler с контекстом запроса | v2 строго лучше |
| Хранение данных | Ничего не хранит (приватность по архитектуре) | PostgreSQL/MinIO, файлы с TTL 3 дня, сессии, refresh-токены с отзывом | Осознанный компромисс: приватность сохранена за счет E2E-шифрования содержимого; метаданные защищены контролем доступа |
| Отзыв доступа | Только разрыв WS-соединения | Отзыв refresh-токенов, статус аккаунта (`banned`), сессии в БД | v2 строго лучше |
| TLS | Опционально | Production TLS должен завершаться на reverse-proxy; Android HTTP разрешён только в debug manifest, основной/release manifest запрещает cleartext | Требуется проверка реальной production-конфигурации, сертификатов и redirect policy |

## Найденные дефекты v2 и их исправление (текущая итерация)

| # | Дефект | Серьезность | Статус |
|---|---|---|---|
| 1 | `errorHandler.js` использовал `logger` без импорта: при любой ошибке middleware само падало, клиент получал сбой вместо JSON | Критическая | Исправлено: единый модуль `src/utils/logger.js` с fallback на `global.logger`/console; покрыто юнит-тестами с проверкой факта логирования |
| 2 | `index.js` монтировал middleware-модули как объекты (`app.use(authMiddleware)`, `app.use(errorHandler)`, `app.use(rateLimiter)`) — Express падал при старте сервера | Критическая (блокер запуска) | Исправлено: монтируются функции `authMiddleware.authenticate`, `errorHandler.errorHandler`, деструктурированный `rateLimiter` |
| 3 | `rate-limit-redis` не был в зависимостях, но требовался в `rateLimiter.js` — `MODULE_NOT_FOUND` при старте | Критическая | Исправлено: зависимость добавлена; хранилище создается с fallback на in-memory |
| 4 | Swagger падал при отсутствии `docs/api.yaml` | Средняя | Исправлено: fail-safe подключение |
| 5 | `authService.forgotPassword` возвращал ссылку сброса в dev-режиме | Низкая (dev-only) | Принято: только при `NODE_ENV=development`; в продакшене скрыто. Рекомендуется отправка по email |
| 6 | `include: User`/`include: Clinic` отдавали `passwordHash`, `twoFactorSecret`, `privateKey` и платёжные секреты клиники (`stripeSecretKey`, `tinkoffPassword`, `yooMoneySecretKey`) в ответах профиля врача, клиники и чатов | Критическая | Исправлено: `defaultScope` на моделях `User` и `Clinic`, жёсткий `User.toJSON()`; auth-пути читают секреты через `.unscoped()`; покрыто `tests/userModelScope.test.js` и `tests/clinicSecrets.test.js` |

Автотесты, закрывающие регресс: `tests/errorHandler.test.js` (ответы 4xx/5xx, маскирование сообщения в production, наличие контекста в логах, `wrapAsync`), `tests/integration/auth.test.js` (вход, отказ непроверенному врачу, отсутствие утечки `passwordHash`/`privateKey`, валидация Joi, коды клиник), `tests/userModelScope.test.js` и `tests/clinicSecrets.test.js` (сериализация пользователей и клиник не содержит секретов).

## Остаточные риски и рекомендации

1. ~~**Socket.IO принимает соединения без токена**~~ — **исправлено**: анонимные handshake отклоняются в `server/src/utils/socketAuth.js` (`io.use` в `server/src/index.js`), участие в чате по-прежнему проверяется при `joinChat`. Покрыто `tests/socketAuth.test.js` (аноним → `Authentication required`, битый токен → `Authentication error`, валидный токен и `Authorization: Bearer` → подключение с `socket.user`).
2. **JWT-секрет из окружения** — обязать длинный секрет при `NODE_ENV=production` (fail-fast), рассмотреть ротацию ключей.
3. **Криптопримитивы не сертифицированы** (tweetnacl: X25519, XSalsa20-Poly1305). Закон 152-ФЗ не требует ГОСТ-алгоритмов, но для ГИС/УЗ-1 и для подписи e-рецептов рекомендуется модуль ГОСТ Р 34.10-2012 / 34.12-2015 (например, через КриптоПро) как следующий этап.
4. **Приватный ключ пользователя хранится в БД** (для E2E) — рассмотреть шифрование на уровне колонки ключом приложения или хранение только на клиенте.
5. **Файлы**: TTL 3 дня задан в модели. Скрипт `server/scripts/cleanup-expired-files.js` и пример cron-записи есть в `docs/DEPLOY.md` (таймер намеренно не встроен в API-процесс); остаётся эксплуатация — настроить cron на хосте и мониторить его exit status.
6. **2FA** описана в модели (`twoFactorEnabled`), но не включена в UI — включить для ролей врача и администратора клиники.

## Соответствие законодательству и стандартам РФ (v2)

| Требование | Норма | Реализация в v2 |
|---|---|---|
| Согласие на обработку ПДн | 152-ФЗ | Явное согласие при регистрации (`consentGiven`, версия согласия), экран согласия в приложении |
| Врачебная тайна | 323-ФЗ, ст. 13 | E2E-шифрование, RBAC, аудит доступа, TTL файлов |
| Минимизация данных | 152-ФЗ | Пациент идентифицируется логином (`patientNumber`), необязательные поля опущены |
| Уровень защищенности ИСПДн | ПП РФ №1119, ФСТЭК №21 | УЗ-1/УЗ-2: контроль доступа, аудит, шифрование; для формализации требуются сертифицированные СКЗИ (см. рекомендации) |
| Идентификация пользователей мессенджера | 149-ФЗ, ст. 10.1 | Не реализовано — обязательный шаг перед публичным запуском (идентификация через Госуслуги/оператора связи) |
| Платежные функции | ГОСТ Р 57580.1-2017 | Микроплатежи на тестовом балансе; при подключении реальных шлюзов обеспечить соответствие |
| Системы ИИ (планируемый ассистент) | ГОСТ Р 59276-2020, 59277-2020 | Учитывать при внедрении ИИ-ассистента |
| Электронная подпись e-рецептов | 63-ФЗ, ГОСТ Р 34.10-2012 | Подпись рецепта реализована на уровне протокола (`isSigned`); сертифицированная ЭП — следующий шаг |

## Актуальные оговорки для feature-ветки

- Wire-протоколы: `olm-v1` (vodozemac) включён по умолчанию там, где обе стороны его поддерживают (решение владельца 2026-12-27, живая проверка web↔Android на эмуляторе); `x25519-box` остаётся общим fallback для несовместимых пар. Оба протокола всё ещё без независимого криптографического аудита.
- Android секреты шифруются AES-256-GCM под мастер-ключом Android Keystore. Если ciphertext остался, а Keystore-ключ потерян/недоступен, приложение должно остановиться с ошибкой, а не генерировать новую identity или сессию. `allowBackup=false`.
- Web access/refresh JWT больше не сохраняются в localStorage: web использует HttpOnly cookies, Origin validation и same-site policy. Это снижает прямое чтение токенов из JS, но не устраняет риск XSS-действий от имени пользователя.\n- Web E2E private key хранится в IndexedDB в AES-GCM ciphertext; wrapping key тоже сохраняется в IndexedDB. Это не эквивалентно аппаратному secure storage, и XSS/компрометация origin остаётся угрозой.\n- Android cleartext HTTP разрешён только debug build для локального сервера. Release использует основной manifest с `usesCleartextTraffic=false`.
- CI compile/smoke не доказывает реальный обмен между двумя установленными устройствами, безопасное восстановление после переустановки или production readiness.
- Нет независимого криптографического аудита, пентеста, проверки реальной инфраструктуры TLS и формальной оценки соответствия требованиям к медицинским/персональным данным.
- До завершения этих работ использовать только синтетические данные.

Исторические серверные дефекты из таблицы исправлены в соответствующей итерации и покрыты тестами. Это не заменяет повторный аудит текущего HEAD.

## Аудит 29.12.2026: автоматические сканеры и инструмент Alibaba

Проверка выполнена на текущем `main` локально и оформлена как постоянный workflow `.github/workflows/security.yml` (push/PR в `main`, еженедельно по расписанию, ручной запуск).

| Инструмент | Что проверяет | Результат на этом прогоне |
|---|---|---|
| [gitleaks](https://github.com/gitleaks/gitleaks) v8.30.1 + `.gitleaks.toml` | утечки ключей/токенов в истории и файлах | без конфига — 14 срабатываний (тестовые JWT/векторы, константа `loomed.trace.v1`, `Cargo.lock`); с allowlist только для этих путей — **0** |
| [Trivy](https://github.com/aquasecurity/trivy) v0.77.0 | уязвимости зависимостей, секреты, misconfig | `fs`: уязвимостей 0, секретов 0; `config`: исправлены 4 замечания Dockerfile (`DS-0002` запуск от root ×2, `DS-0026` нет HEALTHCHECK ×2) → **0** |
| `npm audit --omit=dev` | зависимости сервера и web | **0** уязвимостей в обоих пакетах |
| [CodeQL](https://codeql.github.com/) (`github/codeql-action@v4`) | статический анализ JS/TS и Python | добавлен в workflow, локально не запускался (выполняется в GitHub Actions) |
| [OpenCodeReview](https://github.com/alibaba/open-code-review) (`@alibaba-group/open-code-review@1.15.5`, Alibaba) | ревью изменений ИИ-моделью | `ocr scan --preview` работает офлайн (показал список изменённых файлов); полный `ocr scan`/`ocr review` требует endpoint и ключ LLM — в workflow оставлен только `--preview`, полный запуск включается переменными окружения |

Что изменено по итогам:
- `medchat-v2/docker/Dockerfile.server`, `medchat-v2/docker/Dockerfile.web`: процесс запускается от пользователя `1000:1000`, добавлен `HEALTHCHECK`.
- `.gitleaks.toml`: включены правила по умолчанию и узкий allowlist для тестовых фикстур, тест-векторов, `Cargo.lock` и имени ключа хранилища трасс.
- `.github/workflows/security.yml`: jobs `gitleaks`, `trivy`, `codeql`, `open-code-review`.
- ИИ-панель в desktop (`medchat-v2/desktop/ui/index.html`) и Android (`ApiService.kt`, `MedchatApp.kt`) вызывает те же `/api/ai/*`, отправка открытого текста — только по явному согласию.

Ограничения: автоматические сканеры не заменяют независимый пентест и аудит криптографии; полный ИИ-ревью OpenCodeReview без ключа LLM недоступен.

## Пентест-аудит 29.12.2026: методики и ручные атаки

Задача — попытаться сломать собственное приложение (авторизованный аудит). Применены 10 методик; интернет-поиск реестров в этом прогоне недоступен (прокси блокирует semgrep.dev и поисковые источники), поэтому методики взяты из известных стандартов и применены локальными инструментами и ручным разбором кода.

| № | Методика | Что сделано | Результат |
|---|---|---|---|
| 1 | OWASP WSTG (auth, session, input validation) | Проверены JWT (`middleware/auth.js`: `algorithms: ['HS256']`, роль/статус из БД, отзыв сессии), refresh-токены (хэш, атомарный `update` с условием `isRevoked:false`), сброс пароля (`authService.js`: `randomBytes(32)`, хэш в БД, одноразовое погашение, отзыв сессий, общий ответ без перечисления пользователей) | нарушений не найдено |
| 2 | OWASP ASVS L1–L2 (storage, config) | Токены мобильного клиента: найдены 5 файлов, читавших/писавших `authToken`/`refreshToken` через `AsyncStorage` в обход `SecureStore` — исправлено | найдено и исправлено |
| 3 | OWASP Top 10 2021 | A01 (IDOR — проверка владельца файла/чата, врач в `getByPatient`), A03 (инъекции: raw SQL только параметризованный, `order` статический, `eval`/`new Function` нет), A07 (аутентификация), A08 (данные) | нарушений не найдено |
| 4 | OWASP API Security Top 10 | Массовое присваивание: Joi `stripUnknown` оставляет в `req.body` только разрешённые поля; `role` при регистрации ограничен `doctor`/`patient`; админ-обновление удаляет `email/username/passwordHash/role/status/currentPassword` | нарушений не найдено |
| 5 | PTES (информационная разведка → эксплуатация) | Секреты в репозитории (regex на ключи GitHub/OpenAI/AWS/PEM), исходящие запросы (единственный внешний URL — `EXPO_PUSH_URL`, SSRF-точек нет), Tauri-оболочка desktop | найдено: CSP у Tauri был `null` — исправлено |
| 6 | Semgrep (статический анализ) | Локальный набор из 8 правил (SQL-конкатенация, `eval`/`new Function`, `jwt.verify` без `algorithms`, HTML-синки, `exec`/`shell:true`, захардкоженные секреты, отключение TLS, open redirect) по `server/src`, `web/src`, `mobile/src`, `desktop/ui` | 423 файла, 0 находок, 0 ошибок |
| 7 | Bandit (Python) | `bandit -r scripts medchat-v2/deploy` | 1 Medium `B108` в тестовой фикстуре `medchat-v2/deploy/tests/test_validate_minio_archive.py:62` (временный каталог в тесте), продового кода не касается |
| 8 | Trivy / npm audit (зависимости и образы) | `npm audit --omit=dev` в `server` и `web` | 0 уязвимостей в обоих пакетах; Trivy/Trivy config — в workflow `security.yml`, см. раздел выше |
| 9 | Gitleaks / поиск секретов | regex-скан ключей и PEM по дереву (без тестов/фикстур) | 0 находок |
| 10 | PayloadsAllTheThings (ручные полезные нагрузки) | Path traversal в бэкапах (`backupService.js`: только сгенерированные имена, `INVALID_BACKUP_FILENAME`), zip-slip (валидатор архива есть и покрыт тестом), XSS-синки (`innerHTML`, `insertAdjacentHTML`, `document.write`, `dangerouslySetInnerHTML` в клиентах отсутствуют), webhook-подписи (`timingSafeEqual`), загрузки (multer-лимиты, MIME-whitelist, владелец в download/chunk), заголовки файлов (attachment + `nosniff`), Android-манифест (`allowBackup=false`, cleartext только в debug), CORS/CSRF (Origin-проверка, HttpOnly/SameSite cookies) | нарушений не найдено |

Исправлено по итогам аудита:
- `medchat-v2/mobile/src/hooks/useChat.js`, `src/screens/ChatScreen.js`, `src/screens/PaymentScreen.js`, `src/services/e2eCryptoService.js`, `src/services/transferService.js` — токены читаются и сохраняются только через `getSecret`/`setSecret` (`expo-secure-store`), `AsyncStorage` больше не хранит `authToken`/`refreshToken`.
- `medchat-v2/mobile/src/styles/ui-contract.test.mjs` — регрессионные тесты: скан всех `src` на `AsyncStorage.*('authToken'|'refreshToken')` и проверка CSP в `tauri.conf.json`.
- `medchat-v2/desktop/src-tauri/tauri.conf.json` — включена Content-Security-Policy (`default-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `frame-src 'none'`, `connect-src` только self/ipc/http(s)/ws(s)), вместо `csp: null`.

Проверки этого прогона: `node --test medchat-v2/mobile/src/styles/ui-contract.test.mjs` — 21/21; `npm audit --omit=dev` (server, web) — 0; semgrep — 0 находок на 423 файлах; bandit — 1 Medium в тесте; `git diff` просмотрен. Не проверено: работа CSP в реальном окне Tauri (локально нет Tauri-сборки), мобильный Jest прогнан после `npm ci`: 16 сьютов, 119 тестов, все зелёные (фикстуры `transferService.jest.test.js` и `v3SendReceive.jest.test.js` обновлены под SecureStore), поведение Android-клиента (нативные исходники в этот JS-скан не входили).
