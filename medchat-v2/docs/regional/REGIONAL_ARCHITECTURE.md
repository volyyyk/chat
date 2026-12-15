# Loomed — региональные профили, Account Jurisdiction и Policy Engine

- **Ветка:** `feat/closed-beta-2026-12`
- **Статус:** архитектура заложена (каркас в коде + тесты), полное покрытие чувствительных операций — в работе
- **Принцип:** одно приложение, одна кодовая база; юридические различия — данные и серверные проверки, а не форки продукта

## 1. Состав системы

| Компонент | Файл | Роль |
|---|---|---|
| Реестр профилей | `medchat-v2/server/src/regional/profiles.js` | Декларации `ru` и `international`: правовая база, регистрация, размещение данных, документы, категории политик |
| Policy Engine | `medchat-v2/server/src/regional/policyEngine.js` | Серверная проверка значений против обязательных диапазонов; fail-closed |
| Миграция | `medchat-v2/server/migrations/0015-account-jurisdiction.js` | `users.jurisdiction` + `users.jurisdictionConfirmedAt` |
| Валидация регистрации | `medchat-v2/server/src/validators/auth.js` | `jurisdiction` принимается только из белого списка (`ru`, `international`) |
| Фиксация при регистрации | `medchat-v2/server/src/services/authService.js` | Юрисдикция выбирается при signup и подтверждается сервером (`jurisdictionConfirmedAt`) |
| Запрет смены | `medchat-v2/server/src/controllers/userController.js` (`updateMe`) | Смена юрисдикции через профиль → 403 `JURISDICTION_IMMUTABLE` |
| Чтение профиля клиентом | `GET /api/users/me/regional-policy`, а также `regionalProfile` в `/api/users/me` | Полный снапшот: регион, размещение, сроки, документы, версия политики |
| Интерфейс | `medchat-v2/web/src/pages/RegisterPage.jsx`, `SettingsPage.jsx` | Выбор региона при регистрации; раздел «Регион и правовой профиль» в настройках |
| Тесты | `medchat-v2/server/tests/regionalPolicy.test.js` | 11 unit-тестов контракта |

## 2. Региональные профили

Профиль — замороженная декларация: `id`, `version`, `policyVersion`, `effectiveAt`, правовая база, правила регистрации, регион инфраструктуры (`serverRegion`, `dataResidency` для базы/файлов/логов/бэкапов), применимые документы, правила уведомлений и аудита, категории политик.

- **LOOMED RU (`ru`)** — 152-ФЗ, 149-ФЗ ст. 10.1, 323-ФЗ ст. 13; оператор — клиника (модель B+D, `docs/legal-russia/BUSINESS_MODELS.md`), Loomed — обработчик по поручению. Все данные в регионе `ru`; on-premise для клиник разрешён.
- **LOOMED International (`international`)** — база для будущего выделения EU/UK/US. Никаких национально-специфичных требований не заявляется, пока профиль не разделён; GDPR-ready помечен как непроверенный.

Добавление юрисдикции = новый ключ в `REGIONAL_PROFILES` + вариант в белом списке валидатора. IP и язык клиента юридической принадлежностью не являются.

## 3. Account Jurisdiction

1. При регистрации пользователь выбирает регион (RegisterPage, `form.jurisdiction`).
2. Сервер валидирует выбор по белому списку и фиксирует `users.jurisdiction` + `jurisdictionConfirmedAt` (authService.register).
3. Юрисдикция отделена от почтовых полей `country`/`region` профиля — это контактные данные.
4. `PUT /api/users/me` отклоняет попытку смены (403 `JURISDICTION_IMMUTABLE`); другая юрисдикция = отдельный аккаунт. Несколько независимых аккаунтов у одного человека разрешены.
5. Подтверждённая связь собственных аккаунтов и контролируемый перенос данных — **не реализованы** (см. §7); по умолчанию перенос запрещён (`export_transfer.current = 0`).

## 4. Policy Engine

Категории данных (`profiles.js`, `COMMON_CATEGORIES`): `message_relay`, `deletion_command_grace`, `file_retention`, `metadata_retention`, `security_log_retention`, `account_retention`, `medical_document_retention`, `backup_retention`, `export_transfer`. Для каждой: `label`, `unit`, обязательный диапазон `hard {min, max}`, фактическое значение `current`, основание `basis`.

`evaluate(jurisdiction, category, requested)`:
- неизвестная юрисдикция или категория → `allowed: false` (fail-closed, без дефолтов);
- `requested` вне `hard` → отказ с причиной;
- внутри диапазона → проходит без изменений; клиент может сужать, не расширять.

`assertAllowed` бросает `AppError` 403 `POLICY_DENIED` для контроллеров; `describeFor` отдаёт снапшот для настроек.

**Действующие значения не изменены** (§14 ТЗ): relay TTL 72 ч (`relayService.js:21`), tombstone TTL 7 дней (`deletionCommandService.js:26`), файлы 1–30 дней, дефолт 3 (`validators/chat.js`). Значения `current` зеркалируют код, и тесты `regionalPolicy.test.js` роняют сборку при расхождении.

Политики проверяются сервером при чувствительных операциях; клиентские настройки не могут обойти обязательные ограничения — API не примет значение вне `hard`.

## 5. Инфраструктурные контуры

Профиль декларирует (`infrastructure`): регион сервера, размещение базы/файлов/логов/бэкапов, допустимость on-premise. Привязки к конкретному поставщику в ядре нет — конфигурация окружения (`docker/`, deploy) выбирается при запуске контура. Данные российского контура за рубеж не копируются; платные сервисы не подключаются без разрешения владельца.

## 6. Профили организаций

Организационные настройки (клиника, сеть, частная практика, самостоятельный пользователь) уточняют конфигурацию, но не отменяют обязательные региональные ограничения: `assertAllowed` вызывается от юрисдикции аккаунта, а не от настроек организации. Администраторский интерфейс не показывается обычным пользователям.

## 7. Матрица статусов (срез этого этапа)

| Возможность | Статус | Где |
|---|---|---|
| Реестр профилей RU/International | DONE | `regional/profiles.js`, тест 11/11 |
| Policy Engine (evaluate/assertAllowed/describeFor) | DONE | `regional/policyEngine.js`, тесты |
| Account Jurisdiction: выбор при регистрации, подтверждение сервером | DONE | валидатор + authService + миграция 0015 |
| Неизменяемость юрисдикции через настройки | DONE | 403 `JURISDICTION_IMMUTABLE` в updateMe |
| Снапшот политик для клиента | DONE | `GET /me/regional-policy`, SettingsPage |
| UI раздел «Регион и правовой профиль» | DONE | `SettingsPage.jsx` (визуальный QA — pending) |
| Применение политик во всех чувствительных контроллерах | PARTIAL | каркас готов; точечные вызовы `assertAllowed` — по мере изменения каждого контроллера |
| Подтверждённая связь аккаунтов одного человека | NOT IMPLEMENTED | требуется решение владельца + юрист |
| Контролируемый перенос между юрисдикциями | NOT IMPLEMENTED | по умолчанию запрещён (`export_transfer = 0`) |
| Международные редакции документов EU/UK/US | NOT IMPLEMENTED | `international` — заготовка |
| Полный QR-сопряжение устройств | PARTIAL | см. completion matrix |
| Региональные инфраструктурные контуры (реальные) | BLOCKED | нет платных ресурсов; декларация готова |
| Флаг `guest_access` (гостевой вход пациента по приглашению) | DONE | `ru` — `current: 1` (закрытая бета), `international` — `0` до заключения по ст. 36.2 323-ФЗ и ст. 10.1 149-ФЗ |
| Флаг `clinical_record_import` (импорт записи из МИС) | DONE (выключен) | `current: 0` для всех профилей; нужен договор с МИС |
| `assertEnabled(jurisdiction, category)` — сверка с `current`, а не с диапазоном | DONE | `regional/policyEngine.js`; диапазон проверяется `assertAllowed` |

Флаги-категории (`hard` 0..1) отличаются от разрешений: разрешение возвращает `current` из обязательного диапазона и может быть сужено клиентом, а флаг читается только через `assertEnabled`, поэтому клиентский запрос значения 1 не включает выключенный сценарий. Гостевой вход не ослабляет E2EE: у гостя своя сессия и свои ключи, сервер по-прежнему видит только конверты.
