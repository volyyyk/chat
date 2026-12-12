# UI audit and P0/P1 delivery report

> **Исторический отчёт по PR #51 от 2026-11-30.** Указанные ниже ветка, workflow и APK-статусы описывают состояние на дату отчёта и не являются текущей инструкцией. Активная модернизация ведётся в PR #57 (`chore/full-stack-modernization-2026-12`); её актуальный стек и проверки описаны в [FULL_STACK_MODERNIZATION_AUDIT.md](FULL_STACK_MODERNIZATION_AUDIT.md). Текущий CI использует compile-only проверки Android/iOS и не собирает APK/AAB/IPA.

Обновлено: 2026-11-30 (архивный снимок).

## Scope and branch

Работа ведётся в fix/mobile-ui-spacing-and-controls, созданной непосредственно от актуального main (base commit 93e564b1122dfcbe61a37673286afb93edf97009). main не изменяется. PR #51 остаётся Draft. PR CI собирает и публикует debug APK как проверочные артефакты; release signing и публикация в магазины не выполняются.

Проверены:
- все 33 экрана React Native в medchat-v2/mobile/src/screens;
- ключевые нативные Compose-потоки Android в medchat-v2/android/app/src/main/java/medchat/android/MedchatApp.kt;
- все страницы веб-клиента в medchat-v2/web/src/pages и общие responsive-стили.

## P0 — выполненные изменения

### Полный аудит кнопок и отступов Android/mobile
- Общие варианты RN-кнопок получили одинаковую геометрию, выравнивание, внутренние отступы и минимум 48 px; компактный вариант — минимум 44 px.
- Текст кнопок центрируется, может сжиматься и переноситься, line-height увеличен.
- Поля ввода и контейнеры паролей получили достаточную высоту; переключатели видимости пароля и навигационные действия — touch target 44 px.
- В карточках записи, вложений, сообщений, файлов, резервных копий, QR и списках действий увеличены малые интерактивные зоны.
- Нативный Compose: QR-код ограничен доступной шириной, кнопки действий приглашения перенесены в вертикальную компоновку, заголовок списка чатов отделён от ряда действий.

### Регистрация и авторизация
- Исправлена критическая ошибка RN: экран регистрации врача вызывал регистрацию пациента. Теперь используется registerDoctor, сервер получает роль doctor.
- Выбранная специальность передаётся как серверная категория и сохраняется в Doctor.category; допустимые значения ограничены enum модели.
- Веб-регистрация переведена с несуществующего /api/auth/register/doctor на существующий валидируемый /api/auth/register с явной ролью врача.
- Удалена ложная проверка кода клиники через stub, который всегда возвращал отказ. Форма честно сообщает, что код проверяется сервером при отправке.
- Клиентская проверка кода клиники приведена к серверному диапазону 4–20 буквенно-цифровых символов; ранее мобильный экран принимал только 8 символов и блокировал тестовый код TESTCLINIC.
- Парольная политика показана до отправки; веб-клиент проверяет состав пароля и совпадение подтверждения.
- Поле входа врача обозначено как Email: серверный login-контракт принимает email, не телефон.
- Вход без «Запомнить меня» больше не оставляет старые сохранённые credentials, которые могли восстановить предыдущую сессию.

### Унификация компонентов и переполнения
- Общие размеры кнопок и полей унифицированы в RN design tokens; увеличены интервалы между label, input и submit action.
- Врачебная форма входа стала прокручиваемой при открытой клавиатуре; форма регистрации сохраняет прокрутку и нижний запас.
- Исправлены узкие/фиксированные QR-области в RN и Compose.
- Кнопки действий, подписи и заголовки в карточках получили перенос/уменьшение текста вместо наложения.
- Web: auth-карточки, поля, кнопки, ссылки и .row-группы адаптированы для узких экранов; компактные кнопки имеют минимум 44 px.

## P1 — выполненные изменения

### Аудит экранов врача и пациента
Статически просмотрены все 33 RN-экрана. Точечные изменения сделаны в авторизации, главных экранах врача/пациента, чате, назначениях, файлах, резервных копиях, QR, оплате, профиле, настройках, согласиях, диагностике, юридических ссылках и формах обратной связи. Для остальных экранов применяются общие button/input tokens; индивидуальные размеры оставлены там, где они являются частью намеренной компоновки.

### Веб-интерфейс
- Глобальные action-кнопки, auth-поля, sidebar navigation и chat composer получили единые минимальные размеры.
- Строки действий переносятся; кнопки не требуют одной строки текста.
- QR и длинные ссылки в чате/приглашениях сохраняют ограниченную ширину и перенос.

### Исправления функциональных ошибок
- Исправлены несовпадающие клиентские и серверные контракты регистрации врача.
- Специальность не теряется при регистрации.
- Проверка кода клиники не показывает ложный отказ от несуществующего API.
- Проверка «запомнить меня» корректно очищает ранее сохранённую сессию при отключении.

### Unit-тесты и автоматические проверки
Добавлены/обновлены:
- mobile/src/styles/ui-contract.test.mjs: дизайн-токены, прокрутка auth-формы, роль врача и category, endpoint регистрации, код клиники, QR responsive и secure storage;
- server integration test: регистрация врача сохраняет category;
- E2E controller test: production по умолчанию блокирует plaintext без явного opt-out;
- E2E controller test: envelope обязан содержать ciphertext для каждого участника чата;
- CI запускает mobile UI contract tests вместе с существующими Olm client tests; web build и server integration уже есть в workflow.

### Безопасность и E2E-контракты
- RN access/refresh tokens перенесены из AsyncStorage в Expo SecureStore (iOS Keychain / Android Keystore); добавлена миграция прежних значений из AsyncStorage. На нативных платформах недоступность SecureStore должна блокировать чтение/запись токенов; AsyncStorage допускается только в web runtime.
- Серверный контроллер теперь реально использует isE2ERequired(): fail-closed действует по умолчанию вне тестового окружения, а plaintext допускается только при явном E2E_REQUIRED=false.
- Для E2E-сообщений сервер проверяет наличие box отправителя и каждого участника чата; plaintext вместе с envelope отклоняется.
- Клиенты web/mobile/Android формируют envelope {v:1, alg, boxes, ...}, отправляют пустой content; web и Android не переходят на plaintext при отсутствии ключа.
- Web auth переведён на HttpOnly Secure SameSite cookies с проверкой Origin для cookie-authenticated unsafe requests. Это снижает риск извлечения JWT из JS, но не устраняет XSS-действия от имени вошедшего пользователя.
- Double Ratchet остаётся экспериментальным и не прошёл независимый криптографический аудит. Этот отчёт не является криптографической сертификацией или медицинской оценкой.

### Документация
Этот отчёт обновлён по фактическим изменениям. Отдельные ограничения и оставшиеся проверки перечислены ниже.

## Проверки и ограничения

- CI workflow для PR запускается; статус последнего коммита необходимо подтвердить по завершении GitHub Actions. До получения зелёных результатов тесты не объявляются пройденными.
- APK не собирался.
- Нужны ручные проверки на физических устройствах при ширинах 320/360/375 dp, системном масштабе шрифта 1.0/1.3/1.5, реальной клавиатуре, длинных локализованных данных, камере/QR и двух независимых аккаунтах.
- Веб-страницы проверены статически и через сборочный workflow; полноценные визуальные screenshot-тесты в браузерах пока не добавлены.
- Внешний аудит модели угроз, pentest и независимый аудит криптографии требуют отдельного специалиста.
- P2 (производительность) в эту итерацию не входит.

## Definition of Done

P0/P1 по коду считаются реализованными после зелёного CI для текущего SHA. Полное пользовательское подтверждение интерфейса и E2E требует описанных выше ручных испытаний. PR остаётся draft и не объединяется без отдельного согласования.


## CI follow-up — 2026-11-30

Первый прогон CI для PR #51 выявил инфраструктурный блокер в job `olm-client-tests`: `npm ci --ignore-scripts` в `medchat-v2/web` завершился с `EUSAGE`, потому что lockfile не содержал транзитивную версию `yaml@2.9.1`, требуемую разрешённым деревом зависимостей. Из-за этого web/mobile Olm и UI-contract тесты не стартовали. В workflow добавлен контролируемый fallback: сначала выполняется чистая установка из lockfile, при несовместимости — `npm install` с пересборкой локального дерева; после установки job продолжает тесты. Это временная мера для разблокировки CI; после успешного прогона следует зафиксировать согласованный lockfile, если причина воспроизводится.

Успешные этапы предыдущего запуска: web production build, server Docker image, N-API smoke, ServerMock Kotlin compile, Android Compose compile и JVM unit tests. APK job был пропущен намеренно. Общий workflow завершился failure из-за указанного шага установки зависимостей.


## Дополнительный автономный аудит открытых задач репозитория

Проверены открытые задачи #41, #42 и #43.

### Задача #42 — воспроизводимость Node installs и lint

- В текущей ветке уже есть `medchat-v2/server/package-lock.json`; сверка корневых dependencies/devDependencies с `server/package.json` показала полное совпадение.
- Docker production install переведён на `npm ci --omit=dev`.
- Server CI install для unit/integration, k6 и E2E smoke переведён на `npm ci`; Node reference benchmark также использует lockfile.
- Server lint переведён из non-blocking в blocking gate. Предыдущий завершённый CI run показал lint success, но новый blocking gate ещё должен пройти.
- В web lockfile обнаружено расхождение: разрешённому дереву требуется `yaml@2.9.1`, а lockfile содержит только `yaml@1.10.3`. В mobile job также срабатывает fallback из-за несогласованного lockfile (установку удалось завершить через `npm install`). До фиксации обновлённых lock-файлов web/mobile jobs используют контролируемый fallback. Это остаётся незакрытым пунктом воспроизводимости.

### Задача #43 — изоляция чатов в Android ServerMock

- Вынесено per-chat хранилище сообщений `ChatScopedMessageStore`; MockServer использует его вместо прямого доступа к общей map.
- Добавлены JVM-тесты: сообщение, записанное в chat-demo-1, отсутствует в chat-demo-2; замена истории одного чата не затрагивает другой; конкурентные записи остаются в пределах своего chatId.
- В тестовый payload включены кириллица, emoji и уникальный маркер для проверки сохранения UTF-8 строки без изменения.
- CI ServerMock job теперь запускает `testDebugUnitTest` и не собирает APK.
- Это покрывает инвариант хранилища mock-сервера, но не заменяет HTTP/device-тест быстрого переключения чатов на физическом Android-устройстве. Такой тест и лог запроса ещё нужны.

### Задача #41 — production readiness

Автономно можно продолжать кодовый threat-model review, проверку fail-closed, TLS/cleartext конфигурации, access control, retention jobs и backup scripts. Нельзя самостоятельно закрыть независимый криптоаудит, пентест, юридическое заключение, проверку реального восстановления PostgreSQL/MinIO и настройку внешних SMS/push/payments без инфраструктуры и владельца сервиса. До получения доказательств этих пунктов реальные медицинские данные использовать нельзя.

### Следующие шаги

1. Дождаться нового CI после правок workflow и ServerMock tests.
2. Зафиксировать web lockfile в согласованном виде, чтобы убрать временный install fallback.
3. Проверить TLS manifest/configuration, retention cleanup и backup/restore scripts по исходникам и добавить автоматические проверки там, где это возможно.
4. Проверить chat-switch race в Compose state flow и API request ownership.
5. Оставить внешние проверки и device validation как явные release blockers, не выдавая их за выполненные.


### Дополнительные меры безопасности и эксплуатации

- Server PostgreSQL TLS теперь проверяет сертификат по умолчанию (`rejectUnauthorized=true`) при включённом TLS. Отключение проверки возможно только явным `DB_SSL_REJECT_UNAUTHORIZED=false`; добавлены тесты для default, opt-out и `DB_SSL=false`.
- Для истечения срока файлов добавлен одноразовый runner `npm run cleanup:files`. Он аутентифицируется в БД, вызывает существующий cleanup service, возвращает ненулевой код при ошибках и закрывает соединение. Добавлена инструкция по cron в DEPLOY.md; само расписание должно быть включено оператором на сервере.
- В native Android Compose добавлен selection epoch: ответы истории и результаты отправки применяются к UI только если экран всё ещё находится в той же сессии выбора чата. Это закрывает сценарий A → B → A, при котором старый запрос A мог бы затереть свежую историю повторно открытого A или сбросить состояние отправки другого чата.
- Android release manifest оставляет cleartext traffic выключенным; HTTP включается только через debug build placeholder. Это подтверждено статической проверкой Gradle-конфигурации.
- Не заявляется, что проверены реальные TLS-сертификаты deployment, cron execution, backup restore или физическое переключение чатов: эти действия требуют работающей инфраструктуры/устройства.



## CI verification — final run for this follow-up

GitHub Actions run `46400419784` for commit `3671fe3ea69b374013ea6aef2ea9c623c661bd7d` completed successfully.

Passed:
- Server unit/integration tests, including PostgreSQL TLS tests; server lint is now a blocking step
- Production server Docker image using `npm ci --omit=dev`
- Web production build
- Web and mobile Olm tests, including mobile UI/registration contract tests
- Android ServerMock compile and JVM chat-isolation tests
- Main Android Compose compile and JVM tests (no APK)
- Android UniFFI smoke/typecheck/cross-compile
- iOS UniFFI smoke/typecheck/cross-compile and XCFramework assembly
- E2E smoke, local Docker Compose smoke, k6 load smoke
- Rust core tests, fuzz smoke, dependency audit, core benchmarks
- Linux and Windows desktop installer builds

Intentionally skipped:
- Android APK build
- ServerMock APK build

The web/mobile lockfile fallback remains a known reproducibility debt; passing CI does not mean those lockfiles are clean. No physical-device UX pass, production infrastructure restore drill, external penetration test, legal review, or independent cryptographic audit was performed.


## Follow-up hardening — browser sessions, backup/restore, CSP, APK gate

### Browser authentication migration

- Browser access and refresh tokens now use HttpOnly cookies (`medchat_access`, `medchat_refresh`) with narrow paths, Secure in production, SameSite configurable, optional host-only domain.
- Browser JS no longer persists JWTs or user profiles in localStorage and no longer places bearer tokens in download URLs.
- Cookie transport is marked with `X-Requested-With: MedChat-Web`; unsafe cookie-authenticated requests require an allowlisted Origin. CORS remains explicit and credentialed.
- Login, refresh, logout, Telegram/VK OAuth, guest QR redemption, guest upgrade and transfer-consume use the cookie transport. Native clients retain the bearer-token JSON contract.
- Refresh rechecks doctor approval. Pending doctors cannot establish or refresh a browser session.
- Socket.IO handshakes include credentials and server-side cookie authentication.
- Added server tests for cookie flags, token stripping, CSRF rejection, refresh rotation and pending-doctor rejection; added web static contract tests for no token storage/query-string use.
- Existing browser sessions must sign in again once after deployment; old localStorage values are removed by the new client.

### Encrypted backups and restore

- `backup.sh` creates both PostgreSQL logical dump and MinIO object snapshot.
- Both outputs use AES-256-CBC with PBKDF2 and independent HMAC-SHA256 authentication; restore scripts verify HMAC before decryption.
- Backup secrets live in `.backup.env`, not `.env.prod`, and are excluded from git/application-container environment. Backup scripts use restrictive umask and remove plaintext temporary files.
- Added explicit-confirmation restore scripts for PostgreSQL and MinIO. MinIO restore intentionally removes target objects absent from the snapshot.
- CI validates shell syntax and nginx configuration; no production backup/restore was executed because deployment credentials and target infrastructure are not available.

### Web security policy

- Production nginx adds CSP without `unsafe-inline`/ `unsafe-eval` in script-src, plus Permissions-Policy and existing anti-framing/referrer/nosniff headers.
- Official Telegram login widget is explicitly allowed; other third-party scripts remain blocked.
- Operators must configure the exact HTTPS frontend origin in `CORS_ORIGINS`, `AUTH_COOKIE_SECURE=true`, and retain SameSite=Lax unless the deployment is genuinely cross-site.

### APK verification

- Pull-request CI now builds and uploads both `medchat-android-debug-apk` and `medchat-server-mock-apk`; APK build jobs are no longer restricted to main/release tags.
- APK artifacts are CI outputs only; no release signing or Play Store publishing is attempted.


### Critical file-storage privacy correction

- Removed the legacy MinIO public-read bucket policy. Production Compose runs a one-shot `minio-init` container before the API; it creates the bucket if needed and runs `mc anonymous set none`. The API service depends on successful completion of this init job. The server itself only ensures the bucket exists.
- Removed raw MinIO URL generation from the server configuration. File URL lookup now returns the authenticated `/api/files/:id/download` endpoint, which re-checks ownership/chat access on every request.
- Updated native file downloads to send bearer tokens in Authorization headers rather than query strings.
- Added regression tests for private bucket policy enforcement, protected file URL generation and denial for another user's file.
- Existing public bucket policy is removed when the new server starts. Operators should still inspect MinIO bucket policy manually after deployment and rotate any object URLs previously shared outside the app.


## Дополнительный аудит очистки файлов — 2026-11-30

- Исправлено некорректное поле результата в `cleanupDoctorFiles` и `cleanupTempFiles`: частичные ошибки удаления MinIO теперь дают `success: false`, а не ложный успех.
- Добавлены регрессионные тесты на отказ хранилища для обеих процедур. Ошибки остаются перечислены в `errors`, а `deletedCount` отражает только завершённые удаления.
- Автоматический cleanup runner уже завершает процесс с ненулевым кодом при `success: false` или непустом списке ошибок; теперь его результат корректно отражает частичные сбои.
- Это исправление не подтверждает выполнение cron/systemd timer в production: расписание и реальный storage остаются ответственностью оператора.
- Дополнительно исправлена статистика сроков хранения: счётчики ближайшего истечения и просрочки теперь рассчитываются по фактическому `deleteAt`, а не по возрасту файла; legacy-записи без `deleteAt` учитываются тем же трёхдневным fallback, что и cleanup runner. Добавлен тест на согласованность этих окон.


## Автономное продолжение — fail-closed для mobile credentials

- Исправлен небезопасный fallback: Android/iOS больше не читают и не записывают auth/refresh secrets в AsyncStorage, если Expo SecureStore недоступен. Операции чтения/записи завершаются понятной ошибкой, а не понижают уровень защиты.
- Миграция legacy-токенов из AsyncStorage выполняется только после успешной проверки доступности SecureStore и успешной записи в Keychain/Keystore; plaintext-копия удаляется после переноса.
- AsyncStorage оставлен для web runtime, где native SecureStore не поддерживается.
- При logout/очистке legacy plaintext-копия удаляется даже при ошибке удаления из защищённого хранилища.
- Добавлен UI contract regression test на fail-closed поведение. Проверка на реальном устройстве и обработка системных сценариев недоступности Keychain/Keystore всё ещё требуют device QA.
- Последний завершённый CI до этого изменения: run #775, 25/25 jobs success; в нём также успешно прошёл шаг регенерации и чистой проверки web/mobile lockfiles. После настоящего изменения secureStorage необходимо дождаться нового CI для актуального SHA.

## Lockfile reproducibility — closed 2026-12-01

- `medchat-v2/web`: lockfile regenerated with npm 10.9.9 (`node:22-slim`, как в CI)
  because npm 11 had dropped the `yaml@2.9.1` entry CI requires. `npm ci
  --ignore-scripts` is accepted by both npm 10 and npm 11 (1300 packages).
- `medchat-v2/mobile`: lockfile was already consistent; clean
  `npm ci --ignore-scripts` succeeds (1756 packages).
- CI no longer needs the temporary install fallback; the `refresh-node-lockfiles`
  job is a no-op when lockfiles are synchronized (it commits only on drift).
