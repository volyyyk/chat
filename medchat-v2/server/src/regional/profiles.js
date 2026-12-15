'use strict';

/**
 * Regional profiles registry.
 *
 * One codebase, one product (Loomed), several legal profiles. A profile is a
 * frozen declaration of what the law of a jurisdiction demands and permits;
 * it is referenced by account jurisdiction (see migration 0015) and consumed
 * by the policy engine (./policyEngine).
 *
 * Rules for editing this file:
 * - Changing any hard limit or `current` value is a product decision that
 *   requires the owner's approval and a written legal opinion; the version
 *   number of the profile must be bumped and DECISIONS.md updated.
 * - `current` values must mirror the shipped behaviour (see the constants
 *   cited per policy). The policy engine fails fast when a `current` value
 *   leaves its allowed range, so a drift between this file and the code is
 *   caught by tests, not discovered in production.
 * - A new jurisdiction is a new key here plus a registration choice; it must
 *   never be inferred from IP address or locale.
 */

const RELAY_TTL_HOURS = 72; // src/services/relayService.js (RELAY_TTL_MS)
const TOMBSTONE_TTL_DAYS = 7; // src/services/deletionCommandService.js (COMMAND_TTL_MS)

const POLICY_VERSION = 1;
const EFFECTIVE_AT = '2026-12-15T00:00:00Z';

/**
 * Data categories shared by every profile. `hard` bounds are the mandatory
 * constraint (min/max or a fixed value); `current` is what actually runs.
 * The international profile intentionally carries the same `current` values
 * today: no retention rule changes until the owner signs one off.
 */
const COMMON_CATEGORIES = {
  message_relay: {
    label: 'Временные копии сообщений на сервере',
    unit: 'hours',
    hard: { min: RELAY_TTL_HOURS, max: RELAY_TTL_HOURS },
    current: RELAY_TTL_HOURS,
    basis: 'Продуктовое решение закрытой беты; изменение требует решения владельца',
  },
  deletion_command_grace: {
    label: 'Срок жизни неподтверждённой команды удаления',
    unit: 'days',
    hard: { min: 1, max: 14 },
    current: TOMBSTONE_TTL_DAYS,
    basis: 'Продуктовое решение: ack после локального удаления, TTL длиннее relay-очереди',
  },
  file_retention: {
    label: 'Срок хранения расшифрованных файлов на устройстве / серверных метаданных',
    unit: 'days',
    hard: { min: 1, max: 30 },
    current: 3,
    basis: 'Валидация чата (server/src/validators/chat.js: min 1, max 30, default 3)',
  },
  metadata_retention: {
    label: 'Метаданные доставки на сервере',
    unit: 'hours',
    hard: { min: RELAY_TTL_HOURS, max: RELAY_TTL_HOURS },
    current: RELAY_TTL_HOURS,
    basis: 'Метаданные живут не дольше релейных копий',
  },
  security_log_retention: {
    label: 'Журналы безопасности и аудита',
    unit: 'days',
    hard: { min: 30, max: 1095 },
    current: 365,
    basis: '152-ФЗ / договор поручения: подтверждение врача и удаления аудируются',
  },
  account_retention: {
    label: 'Хранение данных неактивного аккаунта до удаления',
    unit: 'days',
    hard: { min: 30, max: 1095 },
    current: 365,
    basis: 'Договор-оферта; уточняется юридическим заключением',
  },
  medical_document_retention: {
    label: 'Медицинские документы (только на устройствах участников)',
    unit: 'days',
    hard: { min: 0, max: 0 },
    current: 0,
    basis: 'Архитектура: сервер не хранит медицинское содержимое (docs/legal-russia/DATA_MAP.md)',
  },
  backup_retention: {
    label: 'Резервные копии серверной инфраструктуры',
    unit: 'days',
    hard: { min: 7, max: 90 },
    current: 30,
    basis: 'Эксплуатационное требование; копии не содержат открытого текста сообщений',
  },
  export_transfer: {
    label: 'Экспорт и перенос данных между юрисдикциями',
    unit: 'mode',
    hard: { min: 0, max: 1 },
    current: 0,
    basis: '0 = запрещён по умолчанию; допускается только контролируемой процедурой',
  },
  // Feature flags в профиле, а не в коде: сценарий можно выключить для
  // отдельной юрисдикции решением владельца, не меняя реализацию.
  guest_access: {
    label: 'Гостевой доступ пациента по QR-приглашению',
    unit: 'mode',
    hard: { min: 0, max: 1 },
    current: 1,
    basis: 'Закрытая бета: пациент входит к пригласившему врачу без регистрации; '
      + 'юридическое заключение по ст. 36.2 323-ФЗ и ст. 10.1 149-ФЗ не получено — '
      + 'для новой юрисдикции ставится 0 до заключения',
  },
  device_pairing_create: {
    label: 'Сопряжение нового устройства по QR (§5.3)',
    unit: 'mode',
    hard: { min: 0, max: 1 },
    current: 1,
    basis: 'Ключи передаются только между устройствами пользователя; сервер видит '
      + 'исключительно шифротекст, адресованный эфемерному ключу нового устройства',
  },
  clinical_record_import: {
    label: 'Импорт записи из клинической системы (адаптер МИС)',
    unit: 'mode',
    hard: { min: 0, max: 1 },
    current: 0,
    basis: '0 = выключено: нужен договор с конкретной МИС и юридическое заключение '
      + 'о минимально необходимом составе данных; каркас адаптера готов',
  },
};

/**
 * The shipped profiles. `international` is the base the EU/UK/US profiles
 * will later fork from; until that fork it shares the RU-neutral defaults
 * except where a region demands otherwise.
 */
const REGIONAL_PROFILES = {
  ru: {
    id: 'ru',
    name: 'LOOMED RU',
    version: 1,
    effectiveAt: EFFECTIVE_AT,
    policyVersion: POLICY_VERSION,
    legalBasis: {
      personalData: '152-ФЗ',
      informationSystems: '149-ФЗ ст. 10.1',
      medicalSecret: '323-ФЗ ст. 13',
      notes: 'Оператор — клиника (модель B+D, docs/legal-russia/BUSINESS_MODELS.md); Loomed — обработчик по поручению',
    },
    registration: {
      selectableAtSignup: true,
      doctorRequiresClinicVerification: true,
      phoneIdentification: 'not-required-yet',
      note: 'Идентификация по абонентскому номеру — открытый вопрос юристу (docs/legal-russia/LAWYER_BRIEF.md)',
    },
    infrastructure: {
      serverRegion: 'ru',
      dataResidency: { database: 'ru', files: 'ru', logs: 'ru', backups: 'ru' },
      onPremiseAllowed: true,
      note: 'Допускается on-premise-развёртывание клиники; зарубежные копии данных не создаются',
    },
    documents: {
      terms: 'docs/legal-russia/LEGAL_OVERVIEW.md',
      privacy: 'docs/legal-russia/DATA_MAP.md',
      consentVersion: 1,
    },
    notifications: {
      securityAudit: true,
      retentionNotice: 'Временные копии сообщений удаляются через 72 часа',
    },
    categories: COMMON_CATEGORIES,
  },

  international: {
    id: 'international',
    name: 'LOOMED International',
    version: 1,
    effectiveAt: EFFECTIVE_AT,
    policyVersion: POLICY_VERSION,
    legalBasis: {
      personalData: 'GDPR-ready (профиль-заготовка; до выделения EU/UK/US не считается проверенным)',
      informationSystems: null,
      medicalSecret: null,
      notes: 'Базовый профиль без национально-специфичных требований; выделяется позже в EU/UK/US',
    },
    registration: {
      selectableAtSignup: true,
      doctorRequiresClinicVerification: true,
      phoneIdentification: 'not-required-yet',
      note: 'Правила регистрации международного профиля уточняются при выделении EU/UK/US',
    },
    infrastructure: {
      serverRegion: 'eu-west',
      dataResidency: { database: 'eu-west', files: 'eu-west', logs: 'eu-west', backups: 'eu-west' },
      onPremiseAllowed: true,
      note: 'Регион-заготовка; фактическое размещение выбирается при запуске контура',
    },
    documents: {
      terms: 'docs/legal-russia/LEGAL_OVERVIEW.md (до выделения международных редакций)',
      privacy: 'docs/legal-russia/DATA_MAP.md',
      consentVersion: 1,
    },
    notifications: {
      securityAudit: true,
      retentionNotice: 'Ephemeral server copies expire after 72 hours',
    },
    categories: COMMON_CATEGORIES,
  },
};

const DEFAULT_JURISDICTION = 'ru';

/**
 * Resolve a profile by jurisdiction id. Unknown ids fail closed: the rest of
 * the system must never silently fall back to a default jurisdiction.
 */
function getProfile(jurisdictionId) {
  const id = jurisdictionId || DEFAULT_JURISDICTION;
  const profile = REGIONAL_PROFILES[id];
  if (!profile) {
    const error = new Error(`Unknown jurisdiction: ${id}`);
    error.code = 'UNKNOWN_JURISDICTION';
    throw error;
  }
  return profile;
}

function listJurisdictionIds() {
  return Object.keys(REGIONAL_PROFILES);
}

function isSelectableJurisdiction(jurisdictionId) {
  const profile = REGIONAL_PROFILES[jurisdictionId];
  return Boolean(profile && profile.registration.selectableAtSignup);
}

module.exports = {
  REGIONAL_PROFILES,
  DEFAULT_JURISDICTION,
  getProfile,
  listJurisdictionIds,
  isSelectableJurisdiction,
};
