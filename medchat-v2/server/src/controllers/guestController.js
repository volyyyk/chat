/**
 * Guest Controller
 * Вход пациента по QR-инвайту БЕЗ регистрации.
 *
 * Сценарий: врач показывает QR (POST /api/chats/invites), пациент сканирует,
 * браузер открывает /connect?token=..., страница показывает врача и клинику
 * (GET /api/guest/invites/:token), пациент даёт согласие на обработку ПД и
 * отправляет POST /api/guest/join. Сервер создаёт гостевого пользователя и
 * пациента, находит или создаёт чат с врачом и выдаёт обычные JWT-токены.
 *
 * Юридическая рамка: согласие на обработку персональных данных обязательно
 * (152-ФЗ); идентификация - владение 256-битным одноразовым токеном. Для
 * промышленной эксплуатации с SMS-гейтом (149-ФЗ ст. 10.1) см. LEGAL.md §5:
 * перед продом гостевой вход либо дополняется верификацией телефона
 * (эндпоинты /api/auth/phone/* уже есть), либо отключается оператором.
 */

const crypto = require('crypto');
const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const guestAccess = require('../services/guestAccessService');

/**
 * Имена гостя приходят из свободного поля; клиенты с битой кодировкой
 * (cp1251/обрывки байтов) дают U+FFFD и управляющие символы, которые потом
 * видны врачу в списке чатов. Оставляем только читаемый текст.
 */
function sanitizeGuestName(value) {
  return String(value == null ? '' : value)
    .replace(/\uFFFD/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .trim();
}
const AuthService = require('../services/authService');
const authCookie = require('../utils/authCookie');
const CryptoService = require('../services/cryptoService');

const TOKEN_RE = /^[a-f0-9]{64}$/;

const TRANSFER_MAX_CHUNK_CHARS = 200 * 1024;
const TRANSFER_MAX_CHUNKS = 512;
const TRANSFER_MAX_TOTAL_CHARS = 96 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MANIFEST_COUNT_FIELDS = [
  'chats',
  'messages',
  'files',
  'fileBytes',
  'settings',
  'skippedFiles',
  'unavailableFiles',
  'leftOnOldDevice',
  'impossibleToRestore',
];

function parseTransferChunks(record) {
  if (!record.chunks) return {};
  try {
    const parsed = JSON.parse(record.chunks);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function receivedChunkIndexes(chunks) {
  return Object.keys(chunks)
    .map((key) => Number(key))
    .filter((index) => Number.isInteger(index) && index >= 0)
    .sort((a, b) => a - b);
}

function sanitizeTransferManifest(input) {
  const source = input && typeof input === 'object' ? input : {};
  const manifest = {};
  for (const field of MANIFEST_COUNT_FIELDS) {
    const value = Number(source[field]);
    manifest[field] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  }
  return manifest;
}

function assertTransferOwner(record, userId) {
  if (!record || record.userId !== userId) {
    throw new AppError('Перенос не найден', 404, 'NOT_FOUND');
  }
  if (record.consumedAt || record.expiresAt <= new Date()) {
    throw new AppError('Срок действия переноса истёк', 410, 'TRANSFER_EXPIRED');
  }
}

function sanitizeUser(user) {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    firstName: user.firstName,
    lastName: user.lastName,
    status: user.status,
  };
}

class GuestController {
  /**
   * GET /api/guest/invites/:token
   * Публичное превью приглашения: врач, клиника, специальности, валидность.
   * Никаких персональных данных пациента не отдаёт.
   */
  static async preview(req, res, next) {
    try {
      const token = String(req.params.token || '').toLowerCase().trim();
      if (!TOKEN_RE.test(token)) {
        throw new AppError('Некорректный токен приглашения', 400, 'VALIDATION_ERROR');
      }

      const invite = await models.ChatInvite.findOne({
        where: { token },
        include: [{
          model: models.Doctor,
          as: 'doctor',
          include: [
            { model: models.User, as: 'user' },
            { model: models.Clinic, as: 'clinic' },
            { model: models.Specialty, as: 'specialtyDetails' },
          ],
        }],
      });

      if (!invite || !invite.doctor) {
        throw new AppError('Приглашение не найдено', 404, 'NOT_FOUND');
      }

      const now = new Date();
      const doctorActive = invite.doctor.user && invite.doctor.user.status === 'active';
      const expired = !!invite.revokedAt || invite.expiresAt <= now;

      res.json({
        valid: !expired && doctorActive && !invite.usedAt && !invite.guestUserId,
        expired,
        alreadyUsed: !!(invite.usedAt || invite.guestUserId),
        expiresAt: invite.expiresAt,
        source: invite.source,
        guestSessionDays: guestAccess.guestSessionTtlDays(),
        doctor: {
          fullName: invite.doctor.user ? invite.doctor.user.fullName : 'Врач',
          clinic: invite.doctor.clinic ? { name: invite.doctor.clinic.name } : null,
          specialties: [
            ...(invite.doctor.specialtyDetails || []).map((s) => s.name).filter(Boolean),
            // A doctor who picked "Другое" has no catalogue entry; the patient
            // still has to see the title the doctor signed up with.
            ...(invite.doctor.customSpecialty ? [invite.doctor.customSpecialty] : []),
          ],
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/guest/join { token, consent, firstName?, lastName? }
   * Публичный одноразовый гостевой вход. Invite token — bearer credential:
   * после первого успешного погашения любые повторные попытки отклоняются.
   * Восстановление гостевой сессии выполняется через refresh token/upgrade,
   * а не повторным предъявлением QR-кода.
   */
  static async join(req, res, next) {
    try {
      const token = String((req.body && req.body.token) || '').toLowerCase().trim();
      if (!TOKEN_RE.test(token)) {
        throw new AppError('Некорректный токен приглашения', 400, 'VALIDATION_ERROR');
      }
      if ((req.body && req.body.consent) !== true) {
        throw new AppError('Требуется согласие на обработку персональных данных', 403, 'CONSENT_REQUIRED');
      }

      // Lock the invite row for the entire redemption transaction. A QR invite
      // is a one-time bearer credential: never return an existing guest JWT to
      // anyone who presents a screenshot of an already-used QR code.
      //
      // The row is locked on its own first: PostgreSQL rejects
      // `FOR UPDATE` on the nullable side of an outer join, and the doctor's
      // clinic is optional (LEFT JOIN). With the row already locked, the
      // follow-up read with associations is safe inside the same transaction.
      const created = await models.sequelize.transaction(async (transaction) => {
        const locked = await models.ChatInvite.findOne({
          where: { token },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!locked) {
          throw new AppError('Приглашение не найдено', 404, 'NOT_FOUND');
        }

        const invite = await models.ChatInvite.findOne({
          where: { token },
          include: [{
            model: models.Doctor,
            as: 'doctor',
            include: [
              { model: models.User, as: 'user' },
              { model: models.Clinic, as: 'clinic' },
            ],
          }],
          transaction,
        });

        if (!invite || !invite.doctor || !invite.doctor.user) {
          throw new AppError('Приглашение не найдено', 404, 'NOT_FOUND');
        }
        if (invite.revokedAt) {
          throw new AppError('Приглашение отозвано', 410, 'INVITE_REVOKED');
        }
        if (invite.expiresAt <= new Date()) {
          throw new AppError('Срок действия приглашения истёк, попросите врача показать QR заново', 410, 'INVITE_EXPIRED');
        }
        if (invite.doctor.user.status !== 'active') {
          throw new AppError('Врач временно недоступен', 410, 'DOCTOR_INACTIVE');
        }
        if (invite.usedAt || invite.guestUserId) {
          throw new AppError('Это приглашение уже использовано. Попросите врача создать новое.', 410, 'INVITE_USED');
        }

        const firstName = sanitizeGuestName(req.body && req.body.firstName) || 'Гость';
        const lastName = sanitizeGuestName(req.body && req.body.lastName) || null;
        const guestEmail = 'guest-' + crypto.randomBytes(8).toString('hex') + '@guest.loomed.local';        const passwordHash = await AuthService.hashPassword(crypto.randomBytes(32).toString('hex'));
        const user = await models.User.create({
          email: guestEmail,
          passwordHash,
          firstName,
          lastName,
          role: 'patient',
          status: 'active',
          emailVerified: false,
          phoneVerified: false,
          isGuest: true,
          guestExpiresAt: new Date(
            Math.min(new Date(invite.expiresAt).getTime(),
              Date.now() + guestAccess.guestSessionTtlDays() * 24 * 60 * 60 * 1000)
          ),
          consentGiven: true,
          consentDate: new Date(),
          consentVersion: '1.0',
        }, { transaction });

        const patient = await models.Patient.create({
          userId: user.id,
          doctorId: invite.doctorId,
          clinicId: invite.doctor.clinicId || null,
          addedBy: 'system',
          chatCreatedAt: new Date(),
        }, { transaction });

        const chatId = 'CHAT_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9).toUpperCase();
        const keyPair = CryptoService.generateX25519KeyPair();
        const chat = await models.Chat.create({
          chatId,
          doctorId: invite.doctorId,
          patientId: patient.id,
          clinicId: invite.doctor.clinicId || null,
          type: 'individual',
          priority: 'normal',
          title: (invite.doctor.user.fullName || 'Врач') + ' - ' + ((user.firstName || '') + ' ' + (user.lastName || '')).trim(),
          createdBy: 'doctor',
          encryptionKey: keyPair.publicKey,
          isEncrypted: true,
        }, { transaction });

        await models.ChatParticipant.bulkCreate([
          { chatId: chat.id, userId: invite.doctor.userId, role: 'doctor' },
          { chatId: chat.id, userId: user.id, role: 'patient' },
        ], { transaction });

        await invite.update({
          guestUserId: user.id,
          usedAt: new Date(),
          chatId: chat.id,
        }, { transaction });

        const fullChat = await models.Chat.findByPk(chat.id, {
          include: [
            { model: models.Doctor, as: 'doctor', include: [{ model: models.User, as: 'user' }] },
            { model: models.Patient, as: 'patient', include: [{ model: models.User, as: 'user' }] },
            { model: models.Clinic, as: 'clinic' },
          ],
          transaction,
        });

        return { user, patient, chat: fullChat, invite };
      });

      const tokenPayload = {
        id: created.user.id,
        email: created.user.email,
        role: created.user.role,
        clinicId: created.user.clinicId || null,
        patientId: created.patient.id,
      };
      const accessToken = AuthService.generateToken(tokenPayload);
      // authenticate() only accepts a token with an active Session row behind it.
      await AuthService.createAccessSession(created.user.id, accessToken, req);
      const refreshToken = await AuthService.generateRefreshToken({
        id: created.user.id,
        email: created.user.email,
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
      });

      authCookie.sendAuthResult(req, res, {
        token: accessToken,
        accessToken,
        refreshToken,
        user: sanitizeUser(created.user),
        patient: { id: created.patient.id },
        chat: created.chat,
      }, 201);

      await guestAccess.audit('guest_invite.redeemed', created.invite, {
        actorUserId: created.user.id,
        ipAddress: req.ip || null,
        userAgent: req.get('User-Agent'),
        metadata: { chatId: created.chat.id },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/guest/upgrade { email, password }
   * Превращение анонимного гостевого аккаунта в полноценный: пациент задаёт
   * email и пароль, история чатов остаётся за ним и доступна с любого
   * устройства после входа. Доступно только гостю (@guest.medchat.local).
   */
  static async upgrade(req, res, next) {
    try {
      const user = await models.User.findByPk(req.user.id);
      if (!user || user.status !== 'active') {
        throw new AppError('Пользователь не найден', 404, 'NOT_FOUND');
      }
      if (!user.isGuest && !/@guest\.(?:medchat|loomed)\.local$/.test(user.email)) {
        throw new AppError('Аккаунт уже не гостевой', 409, 'DUPLICATE_ERROR');
      }

      const email = String((req.body && req.body.email) || '').trim().toLowerCase();
      const password = String((req.body && req.body.password) || '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new AppError('Некорректный email', 400, 'VALIDATION_ERROR');
      }
      if (password.length < 8) {
        throw new AppError('Пароль должен быть не короче 8 символов', 400, 'VALIDATION_ERROR');
      }

      const existing = await models.User.findOne({ where: { email } });
      if (existing && existing.id !== user.id) {
        throw new AppError('Пользователь с таким email уже зарегистрирован', 409, 'DUPLICATE_ERROR');
      }

      const passwordHash = await AuthService.hashPassword(password);
      await user.update({ email, passwordHash, emailVerified: false });

      // Постоянный аккаунт: снимаем гостевой маркер и фиксируем переход.
      // История чатов остаётся за тем же user.id — данные не переносятся,
      // поэтому совпадение имени или телефона ничего не объединяет.
      await user.update({ isGuest: false, guestUpgradedAt: new Date() });
      try {
        await models.AuditLog.create({
          userId: user.id,
          action: 'guest_account.upgraded',
          entityType: 'user',
          entityId: user.id,
          ipAddress: req.ip || null,
          userAgent: req.get('User-Agent'),
          metadata: { from: 'guest_patient', to: 'patient' },
        });
      } catch (auditError) {
        // eslint-disable-next-line no-console
        console.error('[audit] guest upgrade: ' + auditError.message);
      }

      const patient = await models.Patient.findOne({ where: { userId: user.id } });
      const tokenPayload = {
        id: user.id,
        email: user.email,
        role: user.role,
        clinicId: user.clinicId || null,
        patientId: patient ? patient.id : null,
      };
      const accessToken = AuthService.generateToken(tokenPayload);
      // authenticate() only accepts a token with an active Session row behind it.
      await AuthService.createAccessSession(user.id, accessToken, req);
      const refreshToken = await AuthService.generateRefreshToken({
        id: user.id,
        email: user.email,
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
      });

      authCookie.sendAuthResult(req, res, {
        token: accessToken,
        accessToken,
        refreshToken,
        user: sanitizeUser(user),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/guest/transfer/init
   * Старое устройство: создать одноразовый токен переноса данных (10 минут).
   * Секретные ключи через сервер НЕ передаются: сервер получит только
   * шифротекст blob'а, ключ шифрования едет в QR между устройствами.
   */
  static async transferInit(req, res, next) {
    try {
      const user = await models.User.findByPk(req.user.id);
      if (!user || user.status !== 'active') {
        throw new AppError('Пользователь не найден', 404, 'NOT_FOUND');
      }
      // Новый init гасит предыдущие незавершённые токены: активный один.
      await models.DataTransfer.update(
        { consumedAt: new Date() },
        { where: { userId: user.id, consumedAt: null } }
      );
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
      await models.DataTransfer.create({ token, userId: user.id, expiresAt });
      res.status(201).json({ token, expiresAt: expiresAt.toISOString() });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/guest/transfer/:token/blob { payload }
   * Старое устройство загружает ЗАШИФРОВАННЫЙ на устройстве blob
   * (base64: nonce || secretbox-шифротекст). Ключа у сервера нет:
   * приватные E2E-ключи для сервера недоступны.
   */
  static async transferBlob(req, res, next) {
    try {
      const token = String(req.params.token || '').toLowerCase().trim();
      if (!TOKEN_RE.test(token)) {
        throw new AppError('Некорректный токен переноса', 400, 'VALIDATION_ERROR');
      }
      const payload = String((req.body && req.body.payload) || '');
      if (!payload || payload.length > 200 * 1024) {
        throw new AppError('Некорректный payload переноса', 400, 'VALIDATION_ERROR');
      }
      const record = await models.DataTransfer.findOne({ where: { token } });
      if (!record || record.userId !== req.user.id) {
        throw new AppError('Перенос не найден', 404, 'NOT_FOUND');
      }
      if (record.consumedAt || record.expiresAt <= new Date()) {
        throw new AppError('Срок действия переноса истёк', 410, 'TRANSFER_EXPIRED');
      }
      const payloadSha512 = crypto.createHash('sha512').update(Buffer.from(payload, 'base64')).digest('hex');
      await record.update({ payload, payloadSha512, chunks: null, totalChunks: null });
      res.json({ ok: true, sha512: payloadSha512 });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/guest/transfer/:token/chunk { index, totalChunks, data }
   * Идемпотентная загрузка одного шифрованного чанка. Повтор после обрыва
   * связи с тем же содержимым принимается, с другим — 409.
   */
  static async transferChunk(req, res, next) {
    try {
      const token = String(req.params.token || '').toLowerCase().trim();
      if (!TOKEN_RE.test(token)) {
        throw new AppError('Некорректный токен переноса', 400, 'VALIDATION_ERROR');
      }
      const body = req.body || {};
      const index = Number(body.index);
      const totalChunks = Number(body.totalChunks);
      const data = typeof body.data === 'string' ? body.data : '';
      if (!Number.isInteger(index) || !Number.isInteger(totalChunks)
        || totalChunks < 1 || totalChunks > TRANSFER_MAX_CHUNKS
        || index < 0 || index >= totalChunks) {
        throw new AppError('Некорректные параметры чанка', 400, 'VALIDATION_ERROR');
      }
      if (!data || data.length > TRANSFER_MAX_CHUNK_CHARS || !BASE64_RE.test(data) || data.length % 4 !== 0) {
        throw new AppError('Некорректный чанк переноса', 400, 'VALIDATION_ERROR');
      }
      const record = await models.DataTransfer.findOne({ where: { token } });
      assertTransferOwner(record, req.user.id);
      if (record.totalChunks != null && record.totalChunks !== totalChunks) {
        throw new AppError('Число чанков не совпадает с начатой загрузкой', 409, 'TRANSFER_CHUNK_CONFLICT');
      }
      const chunks = parseTransferChunks(record);
      if (chunks[index] && chunks[index] !== data) {
        throw new AppError('Чанк с этим номером уже загружен с другим содержимым', 409, 'TRANSFER_CHUNK_CONFLICT');
      }
      const totalChars = receivedChunkIndexes(chunks)
        .filter((i) => i !== index)
        .reduce((sum, i) => sum + chunks[i].length, 0) + data.length;
      if (totalChars > TRANSFER_MAX_TOTAL_CHARS) {
        throw new AppError('Размер переноса превышает допустимый', 413, 'TRANSFER_TOO_LARGE');
      }
      chunks[index] = data;
      const received = receivedChunkIndexes(chunks);
      await record.update({ chunks: JSON.stringify(chunks), totalChunks, payload: null });
      res.json({
        ok: true,
        index,
        received,
        totalChunks,
        complete: received.length === totalChunks,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/guest/transfer/:token/status
   * Возвращает номера уже принятых чанков, чтобы старое устройство
   * продолжило прерванную загрузку без повторной отправки всего архива.
   */
  static async transferStatus(req, res, next) {
    try {
      const token = String(req.params.token || '').toLowerCase().trim();
      if (!TOKEN_RE.test(token)) {
        throw new AppError('Некорректный токен переноса', 400, 'VALIDATION_ERROR');
      }
      const record = await models.DataTransfer.findOne({ where: { token } });
      assertTransferOwner(record, req.user.id);
      const chunks = parseTransferChunks(record);
      const received = receivedChunkIndexes(chunks);
      const totalChunks = record.totalChunks || null;
      res.json({
        totalChunks,
        received,
        complete: Boolean(totalChunks && received.length === totalChunks),
        finalized: Boolean(record.payload && record.payloadSha512),
        expiresAt: record.expiresAt,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/guest/transfer/:token/finalize { sha512, totalBytes, manifest }
   * Склеивает чанки, сверяет SHA-512 расшифрованного снимка (его посчитало
   * старое устройство) и сохраняет манифест-отчёт без содержимого.
   */
  static async transferFinalize(req, res, next) {
    try {
      const token = String(req.params.token || '').toLowerCase().trim();
      if (!TOKEN_RE.test(token)) {
        throw new AppError('Некорректный токен переноса', 400, 'VALIDATION_ERROR');
      }
      const body = req.body || {};
      const sha512 = String(body.sha512 || '').toLowerCase();
      const totalBytes = Number(body.totalBytes);
      if (!/^[a-f0-9]{128}$/.test(sha512) || !Number.isInteger(totalBytes) || totalBytes < 1) {
        throw new AppError('Некорректные параметры финализации', 400, 'VALIDATION_ERROR');
      }
      const record = await models.DataTransfer.findOne({ where: { token } });
      assertTransferOwner(record, req.user.id);
      const chunks = parseTransferChunks(record);
      const totalChunks = record.totalChunks;
      if (!totalChunks || totalChunks < 1) {
        throw new AppError('Загрузка чанков ещё не начата', 409, 'TRANSFER_NOT_READY');
      }
      const parts = [];
      for (let i = 0; i < totalChunks; i += 1) {
        if (!chunks[i]) {
          throw new AppError(`Не получен чанк ${i}`, 409, 'TRANSFER_INCOMPLETE');
        }
        parts.push(chunks[i]);
      }
      const payload = parts.join('');
      const bytes = Buffer.from(payload, 'base64');
      if (bytes.length !== totalBytes) {
        throw new AppError('Размер переноса не совпадает с заявленным', 400, 'TRANSFER_SIZE_MISMATCH');
      }
      const actual = crypto.createHash('sha512').update(bytes).digest('hex');
      if (actual !== sha512) {
        throw new AppError('Контрольная сумма переноса не совпадает', 400, 'TRANSFER_INTEGRITY_ERROR');
      }
      const manifest = sanitizeTransferManifest(body.manifest);
      await record.update({
        payload,
        payloadSha512: sha512,
        manifest: JSON.stringify(manifest),
        chunks: null,
        totalChunks: null,
      });
      res.json({ ok: true, sha512, totalBytes, manifest });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/guest/transfer/consume { token }
   * Новое устройство: одноразовое потребление токена переноса. Вход не
   * требуется: 256-битный токен сам является секретом. Возвращает новую
   * сессию (token/refreshToken/user) и шифрованный blob. Токен гасится,
   * blob уничтожается: второй раз перенос не сработает.
   */
  static async transferConsume(req, res, next) {
    try {
      const token = String((req.body && req.body.token) || '').toLowerCase().trim();
      if (!TOKEN_RE.test(token)) {
        throw new AppError('Некорректный токен переноса', 400, 'VALIDATION_ERROR');
      }
      // Single use has to survive two devices tapping "continue" at once: the
      // row is locked and claimed inside one transaction, so only the first
      // request sees the blob and gets a session.
      const claimed = await models.sequelize.transaction(async (transaction) => {
        const record = await models.DataTransfer.findOne({
          where: { token },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!record) {
          throw new AppError('Перенос не найден', 404, 'NOT_FOUND');
        }
        if (record.consumedAt) {
          throw new AppError('Токен переноса уже использован', 410, 'TRANSFER_USED');
        }
        if (record.expiresAt <= new Date()) {
          throw new AppError('Срок действия переноса истёк', 410, 'TRANSFER_EXPIRED');
        }
        if (!record.payload) {
          throw new AppError('Данные переноса ещё не загружены со старого устройства', 409, 'TRANSFER_NOT_READY');
        }
        const user = await models.User.findByPk(record.userId, { transaction });
        if (!user || user.status !== 'active') {
          throw new AppError('Пользователь недоступен', 410, 'GUEST_INACTIVE');
        }
        const patient = await models.Patient.findOne({ where: { userId: user.id }, transaction });
        const payload = record.payload;
        const payloadSha512 = record.payloadSha512 || crypto.createHash('sha512').update(Buffer.from(payload, 'base64')).digest('hex');
        let manifest = null;
        if (record.manifest) {
          try {
            manifest = sanitizeTransferManifest(JSON.parse(record.manifest));
          } catch {
            manifest = null;
          }
        }
        await record.update({ consumedAt: new Date(), payload: null, chunks: null, manifest: null }, { transaction });
        return { user, patient, payload, payloadSha512, manifest };
      });

      const { user, patient, payload, payloadSha512, manifest } = claimed;
      const actualSha512 = crypto.createHash('sha512').update(Buffer.from(payload, 'base64')).digest('hex');
      if (actualSha512 !== payloadSha512) {
        throw new AppError('Контрольная сумма переноса не совпадает', 409, 'TRANSFER_INTEGRITY_ERROR');
      }

      const tokenPayload = {
        id: user.id,
        email: user.email,
        role: user.role,
        clinicId: user.clinicId || null,
        patientId: patient ? patient.id : null,
      };
      const accessToken = AuthService.generateToken(tokenPayload);
      // authenticate() only accepts a token with an active Session row behind it.
      await AuthService.createAccessSession(user.id, accessToken, req);
      const refreshToken = await AuthService.generateRefreshToken({
        id: user.id,
        email: user.email,
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
      });

      authCookie.sendAuthResult(req, res, {
        token: accessToken,
        accessToken,
        refreshToken,
        user: sanitizeUser(user),
        payload,
        payloadSha512,
        manifest,
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = GuestController;