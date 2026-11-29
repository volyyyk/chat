'use strict';

// 0001-baseline: базовая миграция MedChat v2 — воспроизводит схему, которую
// создаёт sequelize.sync() (модели src/models + define: timestamps/underscored/
// paranoid/freezeTableName в src/config/database.js). Схема sequelize-cli
// описана в .sequelizerc и config/config.js.
//
// DDL сгенерирован из pg_dump --schema-only эталонной БД, собранной чистым
// sync() (без сидов; --no-owner --no-privileges). Дословное воспроизведение
// гарантирует совпадение pg_dump мигрированной БД и sync()-БД (проверено diff).
//
// ВАЖНО (см. отчёт в README migrations): pg_trgm + GIN-индекс
// messages_content_trgm_idx сознательно НЕ здесь — sync() его не создаёт,
// индекс добавляет seed:test (ensureSearchIndex) поверх sync().
//
// up() выполняет весь DDL одним multi-statement запросом: node-postgres
// выполняет его в одной неявной транзакции — ошибка любого стейтмента
// откатывает всё. down() снимает схему полностью (таблицы CASCADE в обратном
// порядке, затем ENUM-типы).
//
// Таблицу SequelizeMeta миграция не создаёт — её ведёт сам sequelize-cli.

const UP_DDL = `
CREATE TYPE public."enum_Appointments_priority" AS ENUM (
    'low',
    'normal',
    'high',
    'urgent'
);;

CREATE TYPE public."enum_Appointments_status" AS ENUM (
    'pending',
    'confirmed',
    'completed',
    'cancelled',
    'rescheduled',
    'no_show',
    'deleted'
);;

CREATE TYPE public."enum_Appointments_type" AS ENUM (
    'in_person',
    'online',
    'home_visit',
    'consultation'
);;

CREATE TYPE public."enum_Devices_device_type" AS ENUM (
    'ios',
    'android',
    'web',
    'other'
);;

CREATE TYPE public."enum_EPrescriptions_priority" AS ENUM (
    'low',
    'normal',
    'high',
    'urgent'
);;

CREATE TYPE public."enum_EPrescriptions_sent_via" AS ENUM (
    'chat',
    'email',
    'sms'
);;

CREATE TYPE public."enum_EPrescriptions_status" AS ENUM (
    'draft',
    'active',
    'cancelled',
    'fulfilled',
    'expired'
);;

CREATE TYPE public."enum_EPrescriptions_type" AS ENUM (
    'medication',
    'procedure',
    'test',
    'referral',
    'certificate',
    'other'
);;

CREATE TYPE public."enum_Notifications_status" AS ENUM (
    'pending',
    'sent',
    'delivered',
    'read',
    'failed'
);;

CREATE TYPE public."enum_Notifications_type" AS ENUM (
    'message',
    'appointment',
    'payment',
    'backup',
    'system',
    'custom'
);;

CREATE TYPE public."enum_Reminders_priority" AS ENUM (
    'low',
    'normal',
    'high',
    'urgent'
);;

CREATE TYPE public."enum_Reminders_repeat_interval" AS ENUM (
    'daily',
    'weekly',
    'monthly',
    'yearly',
    'none'
);;

CREATE TYPE public."enum_Reminders_status" AS ENUM (
    'pending',
    'sent',
    'delivered',
    'read',
    'completed',
    'cancelled',
    'failed'
);;

CREATE TYPE public."enum_Reminders_type" AS ENUM (
    'appointment',
    'medication',
    'test',
    'followup',
    'payment',
    'custom'
);;

CREATE TYPE public."enum_ReviewLikes_type" AS ENUM (
    'like',
    'dislike'
);;

CREATE TYPE public."enum_Reviews_status" AS ENUM (
    'pending',
    'approved',
    'rejected',
    'published',
    'hidden'
);;

CREATE TYPE public.enum_backups_format AS ENUM (
    'json',
    'zip',
    'enc'
);;

CREATE TYPE public.enum_backups_status AS ENUM (
    'pending',
    'completed',
    'failed',
    'deleted'
);;

CREATE TYPE public.enum_balance_reserves_status AS ENUM (
    'active',
    'committed',
    'released',
    'expired',
    'cancelled'
);;

CREATE TYPE public.enum_balance_reserves_type AS ENUM (
    'reservation',
    'hold',
    'pending',
    'other'
);;

CREATE TYPE public.enum_chat_participants_role AS ENUM (
    'doctor',
    'patient',
    'clinic',
    'system'
);;

CREATE TYPE public.enum_chats_created_by AS ENUM (
    'doctor',
    'patient',
    'clinic',
    'system'
);;

CREATE TYPE public.enum_chats_priority AS ENUM (
    'low',
    'normal',
    'high',
    'urgent'
);;

CREATE TYPE public.enum_chats_status AS ENUM (
    'active',
    'archived',
    'closed',
    'blocked',
    'deleted'
);;

CREATE TYPE public.enum_chats_type AS ENUM (
    'individual',
    'group',
    'consultation',
    'followup'
);;

CREATE TYPE public.enum_clinics_status AS ENUM (
    'active',
    'inactive',
    'pending',
    'suspended',
    'deleted'
);;

CREATE TYPE public.enum_clinics_subscription_plan AS ENUM (
    'free',
    'basic',
    'pro',
    'enterprise'
);;

CREATE TYPE public.enum_doctors_category AS ENUM (
    'therapist',
    'surgeon',
    'cardiologist',
    'neurologist',
    'pediatrician',
    'gynecologist',
    'urologist',
    'dermatologist',
    'ophthalmologist',
    'otolaryngologist',
    'psychiatrist',
    'endocrinologist',
    'gastroenterologist',
    'oncologist',
    'other'
);;

CREATE TYPE public.enum_doctors_invitation_status AS ENUM (
    'pending',
    'accepted',
    'rejected',
    'revoked'
);;

CREATE TYPE public.enum_files_category AS ENUM (
    'medical_record',
    'analysis',
    'prescription',
    'referral',
    'certificate',
    'photo',
    'video',
    'audio',
    'document',
    'other'
);;

CREATE TYPE public.enum_files_file_type AS ENUM (
    'image',
    'video',
    'audio',
    'document',
    'archive',
    'other'
);;

CREATE TYPE public.enum_files_owner_type AS ENUM (
    'doctor',
    'patient',
    'clinic',
    'system'
);;

CREATE TYPE public.enum_files_status AS ENUM (
    'uploading',
    'active',
    'processing',
    'failed',
    'deleted',
    'expired'
);;

CREATE TYPE public.enum_files_virus_scan_status AS ENUM (
    'pending',
    'clean',
    'infected',
    'error'
);;

CREATE TYPE public.enum_files_visibility AS ENUM (
    'private',
    'doctor_only',
    'patient_only',
    'shared',
    'public'
);;

CREATE TYPE public.enum_messages_client_type AS ENUM (
    'mobile',
    'web',
    'desktop'
);;

CREATE TYPE public.enum_messages_free_message_reason AS ENUM (
    'within_30_days',
    'first_message',
    'doctor_initiated',
    'promotional',
    'system',
    'new_chat_window'
);;

CREATE TYPE public.enum_messages_priority AS ENUM (
    'low',
    'normal',
    'high',
    'urgent'
);;

CREATE TYPE public.enum_messages_sentiment AS ENUM (
    'positive',
    'neutral',
    'negative'
);;

CREATE TYPE public.enum_messages_status AS ENUM (
    'sending',
    'sent',
    'delivered',
    'read',
    'failed',
    'deleted'
);;

CREATE TYPE public.enum_messages_type AS ENUM (
    'text',
    'image',
    'video',
    'audio',
    'file',
    'system',
    'payment',
    'prescription',
    'appointment',
    'reminder'
);;

CREATE TYPE public.enum_patients_added_by AS ENUM (
    'clinic',
    'doctor',
    'patient',
    'system'
);;

CREATE TYPE public.enum_patients_gender AS ENUM (
    'male',
    'female',
    'other'
);;

CREATE TYPE public.enum_patients_status AS ENUM (
    'active',
    'inactive',
    'archived',
    'blocked',
    'deleted'
);;

CREATE TYPE public.enum_sessions_device_type AS ENUM (
    'mobile',
    'web',
    'desktop',
    'tablet'
);;

CREATE TYPE public.enum_specialties_category AS ENUM (
    'primary_care',
    'specialty_care',
    'surgical',
    'diagnostic',
    'therapeutic',
    'pediatric',
    'mental_health',
    'other'
);;

CREATE TYPE public.enum_transactions_payment_method AS ENUM (
    'test_balance',
    'yoo_money',
    'tinkoff',
    'stripe',
    'bank_card',
    'bank_transfer',
    'mobile_balance',
    'cryptocurrency',
    'other'
);;

CREATE TYPE public.enum_transactions_status AS ENUM (
    'pending',
    'completed',
    'failed',
    'cancelled',
    'refunded',
    'disputed'
);;

CREATE TYPE public.enum_transactions_type AS ENUM (
    'message_payment',
    'file_payment',
    'consultation_payment',
    'subscription_payment',
    'refund',
    'withdrawal',
    'deposit',
    'payout',
    'other'
);;

CREATE TYPE public.enum_user_identities_provider AS ENUM (
    'telegram',
    'vk',
    'max',
    'whatsapp'
);;

CREATE TYPE public.enum_users_role AS ENUM (
    'clinic_admin',
    'doctor',
    'patient',
    'system_admin'
);;

CREATE TYPE public.enum_users_status AS ENUM (
    'active',
    'inactive',
    'pending',
    'banned',
    'deleted'
);;

CREATE TYPE public.enum_verification_tokens_type AS ENUM (
    'email',
    'email_verification',
    'phone',
    'clinic',
    'other'
);;

CREATE TABLE public."Appointments" (
    id uuid NOT NULL,
    doctor_id uuid NOT NULL,
    clinic_id uuid,
    patient_id uuid NOT NULL,
    start_time timestamp with time zone NOT NULL,
    end_time timestamp with time zone NOT NULL,
    type public."enum_Appointments_type" DEFAULT 'in_person'::public."enum_Appointments_type",
    status public."enum_Appointments_status" DEFAULT 'pending'::public."enum_Appointments_status",
    reason text,
    symptoms text,
    notes text,
    priority public."enum_Appointments_priority" DEFAULT 'normal'::public."enum_Appointments_priority",
    diagnosis text,
    treatment text,
    preparation_instructions text,
    completion_notes text,
    followup_recommended boolean DEFAULT false,
    followup_date timestamp with time zone,
    reminder_minutes integer DEFAULT 30,
    confirmed_at timestamp with time zone,
    confirmed_by uuid,
    confirmation_notes text,
    cancelled_at timestamp with time zone,
    cancelled_by uuid,
    cancellation_reason text,
    rescheduled_at timestamp with time zone,
    rescheduled_by uuid,
    reschedule_reason text,
    completed_at timestamp with time zone,
    completed_by uuid,
    deleted boolean DEFAULT false,
    deleted_at timestamp with time zone,
    deleted_by uuid,
    created_by uuid NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);;

CREATE TABLE public."Devices" (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    device_id character varying(255) NOT NULL,
    device_type public."enum_Devices_device_type" NOT NULL,
    push_token character varying(500),
    device_name character varying(255),
    os_version character varying(50),
    app_version character varying(50),
    last_active_at timestamp with time zone,
    is_active boolean DEFAULT true,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public."EPrescriptions" (
    id uuid NOT NULL,
    prescription_number character varying(50) NOT NULL,
    doctor_id uuid NOT NULL,
    patient_id uuid NOT NULL,
    appointment_id uuid,
    type public."enum_EPrescriptions_type" DEFAULT 'medication'::public."enum_EPrescriptions_type",
    title character varying(200),
    description text,
    medications jsonb DEFAULT '[]'::jsonb,
    dosage text,
    duration character varying(100),
    instructions text,
    diagnosis text,
    notes text,
    priority public."enum_EPrescriptions_priority" DEFAULT 'normal'::public."enum_EPrescriptions_priority",
    status public."enum_EPrescriptions_status" DEFAULT 'active'::public."enum_EPrescriptions_status",
    valid_until timestamp with time zone NOT NULL,
    sent boolean DEFAULT false,
    sent_at timestamp with time zone,
    sent_by uuid,
    sent_via public."enum_EPrescriptions_sent_via",
    sent_message text,
    fulfilled_at timestamp with time zone,
    fulfilled_by uuid,
    fulfillment_notes text,
    pharmacy_id uuid,
    pharmacy_name character varying(200),
    cancelled_at timestamp with time zone,
    cancelled_by uuid,
    cancellation_reason text,
    deleted boolean DEFAULT false,
    deleted_at timestamp with time zone,
    deleted_by uuid,
    created_by uuid NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);;

CREATE TABLE public."Notifications" (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    title character varying(200) NOT NULL,
    body text,
    type public."enum_Notifications_type" DEFAULT 'system'::public."enum_Notifications_type",
    data jsonb DEFAULT '{}'::jsonb,
    status public."enum_Notifications_status" DEFAULT 'pending'::public."enum_Notifications_status",
    read boolean DEFAULT false,
    read_at timestamp with time zone,
    sent_at timestamp with time zone,
    delivered_at timestamp with time zone,
    failed_at timestamp with time zone,
    failure_reason text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public."Reminders" (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    recipient_id uuid,
    doctor_id uuid,
    patient_id uuid,
    appointment_id uuid,
    type public."enum_Reminders_type" DEFAULT 'custom'::public."enum_Reminders_type",
    title character varying(200) NOT NULL,
    message text,
    scheduled_for timestamp with time zone NOT NULL,
    repeat_interval public."enum_Reminders_repeat_interval" DEFAULT 'none'::public."enum_Reminders_repeat_interval",
    repeat_count integer DEFAULT 0,
    priority public."enum_Reminders_priority" DEFAULT 'normal'::public."enum_Reminders_priority",
    status public."enum_Reminders_status" DEFAULT 'pending'::public."enum_Reminders_status",
    metadata jsonb DEFAULT '{}'::jsonb,
    sent_at timestamp with time zone,
    delivered_at timestamp with time zone,
    read_at timestamp with time zone,
    completed_at timestamp with time zone,
    completed_by uuid,
    cancelled_at timestamp with time zone,
    cancelled_by uuid,
    failed_at timestamp with time zone,
    failure_reason text,
    created_by uuid NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public."ReviewLikes" (
    id uuid NOT NULL,
    review_id uuid NOT NULL,
    user_id uuid NOT NULL,
    type public."enum_ReviewLikes_type" NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public."Reviews" (
    id uuid NOT NULL,
    doctor_id uuid,
    clinic_id uuid,
    patient_id uuid NOT NULL,
    rating integer NOT NULL,
    title character varying(200),
    comment text,
    anonymous boolean DEFAULT false,
    tags text,
    response text,
    responded_at timestamp with time zone,
    responded_by uuid,
    likes integer DEFAULT 0,
    dislikes integer DEFAULT 0,
    status public."enum_Reviews_status" DEFAULT 'pending'::public."enum_Reviews_status",
    published_at timestamp with time zone,
    published_by uuid,
    rejected_at timestamp with time zone,
    rejected_by uuid,
    rejection_reason text,
    deleted boolean DEFAULT false,
    deleted_at timestamp with time zone,
    deleted_by uuid,
    created_by uuid NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    author_id uuid
);;

CREATE TABLE public.audit_logs (
    id uuid NOT NULL,
    user_id uuid,
    doctor_id uuid,
    patient_id uuid,
    clinic_id uuid,
    chat_id uuid,
    message_id uuid,
    transaction_id uuid,
    file_id uuid,
    backup_id uuid,
    action character varying(100) NOT NULL,
    entity_type character varying(50),
    entity_id character varying(100),
    ip_address character varying(45),
    user_agent text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.backups (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    filename character varying(255) NOT NULL,
    size bigint NOT NULL,
    data_types character varying(255)[] DEFAULT (ARRAY[]::character varying[])::character varying(255)[],
    format public.enum_backups_format DEFAULT 'enc'::public.enum_backups_format,
    encrypted boolean DEFAULT true,
    checksum character varying(128),
    status public.enum_backups_status DEFAULT 'completed'::public.enum_backups_status,
    metadata jsonb DEFAULT '{}'::jsonb,
    restored_at timestamp with time zone,
    restore_count integer DEFAULT 0,
    consent_given boolean DEFAULT false,
    consent_date timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.balance_reserves (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    balance_id uuid NOT NULL,
    currency character varying(3) DEFAULT 'RUB'::character varying NOT NULL,
    amount numeric(12,2) NOT NULL,
    reference character varying(255) NOT NULL,
    type public.enum_balance_reserves_type DEFAULT 'reservation'::public.enum_balance_reserves_type,
    status public.enum_balance_reserves_status DEFAULT 'active'::public.enum_balance_reserves_status,
    expires_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.balances (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    currency character varying(3) DEFAULT 'RUB'::character varying NOT NULL,
    amount numeric(12,2) DEFAULT 0 NOT NULL,
    available numeric(12,2) DEFAULT 0 NOT NULL,
    reserved numeric(12,2) DEFAULT 0 NOT NULL,
    is_test boolean DEFAULT true,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.chat_invites (
    id uuid NOT NULL,
    token character varying(64) NOT NULL,
    doctor_id uuid NOT NULL,
    chat_id uuid,
    guest_user_id uuid,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.chat_participants (
    id uuid NOT NULL,
    chat_id uuid NOT NULL,
    user_id uuid,
    role public.enum_chat_participants_role DEFAULT 'patient'::public.enum_chat_participants_role,
    joined_at timestamp with time zone,
    last_read_at timestamp with time zone,
    last_read_message_id uuid,
    is_active boolean DEFAULT true,
    notifications_enabled boolean DEFAULT true,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.chat_read_receipts (
    id uuid NOT NULL,
    chat_id uuid NOT NULL,
    user_id uuid NOT NULL,
    last_read_message_id uuid,
    last_read_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.chat_typing_indicators (
    id uuid NOT NULL,
    chat_id uuid NOT NULL,
    user_id uuid NOT NULL,
    is_typing boolean DEFAULT false,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.chats (
    id uuid NOT NULL,
    chat_id character varying(50) NOT NULL,
    title character varying(255),
    status public.enum_chats_status DEFAULT 'active'::public.enum_chats_status,
    type public.enum_chats_type DEFAULT 'individual'::public.enum_chats_type,
    priority public.enum_chats_priority DEFAULT 'normal'::public.enum_chats_priority,
    settings jsonb DEFAULT '{"autoArchive": false, "maxFileSize": 50, "soundEnabled": true, "archiveAfterDays": 30, "fileUploadEnabled": true, "notificationsEnabled": true}'::jsonb,
    last_message_id uuid,
    last_message_text text,
    last_message_sender_id uuid,
    last_message_at timestamp with time zone,
    unread_count_doctor integer DEFAULT 0,
    unread_count_patient integer DEFAULT 0,
    total_messages bigint DEFAULT 0,
    total_files integer DEFAULT 0,
    first_message_at timestamp with time zone,
    created_by public.enum_chats_created_by,
    encryption_key text,
    is_encrypted boolean DEFAULT true,
    file_retention_days integer DEFAULT 3,
    last_paid_message_at timestamp with time zone,
    total_paid_messages integer DEFAULT 0,
    total_free_messages integer DEFAULT 0,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    doctor_id uuid,
    patient_id uuid,
    clinic_id uuid
);;

CREATE TABLE public.clinic_specialties (
    id uuid NOT NULL,
    clinic_id uuid,
    specialty_id uuid NOT NULL,
    doctor_count integer DEFAULT 0,
    is_active boolean DEFAULT true,
    sort_order integer DEFAULT 0,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.clinics (
    id uuid NOT NULL,
    code character varying(20) NOT NULL,
    name character varying(255) NOT NULL,
    short_name character varying(100),
    description text,
    address text,
    city character varying(100),
    region character varying(100),
    postal_code character varying(20),
    country character varying(100) DEFAULT 'Россия'::character varying,
    phone character varying(20),
    email character varying(255),
    website character varying(500),
    legal_entity_name character varying(255),
    inn character varying(50),
    kpp character varying(50),
    ogrn character varying(50),
    license_number character varying(100),
    license_issuer character varying(255),
    license_date timestamp with time zone,
    working_hours jsonb DEFAULT '[]'::jsonb,
    logo character varying(500),
    banner character varying(500),
    status public.enum_clinics_status DEFAULT 'pending'::public.enum_clinics_status NOT NULL,
    verified boolean DEFAULT false,
    verification_date timestamp with time zone,
    verified_by uuid,
    subscription_plan public.enum_clinics_subscription_plan DEFAULT 'free'::public.enum_clinics_subscription_plan,
    subscription_expires_at timestamp with time zone,
    doctor_share_percent integer DEFAULT 80,
    clinic_share_percent integer DEFAULT 20,
    total_doctors integer DEFAULT 0,
    total_patients integer DEFAULT 0,
    total_messages bigint DEFAULT 0,
    total_revenue numeric(12,2) DEFAULT 0,
    yoo_money_enabled boolean DEFAULT false,
    tinkoff_enabled boolean DEFAULT false,
    stripe_enabled boolean DEFAULT false,
    yoo_money_shop_id character varying(100),
    yoo_money_secret_key character varying(255),
    tinkoff_terminal_key character varying(100),
    tinkoff_password character varying(255),
    stripe_secret_key character varying(255),
    stripe_publishable_key character varying(255),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    admin_id uuid
);;

CREATE TABLE public.data_transfers (
    id uuid NOT NULL,
    token character varying(64) NOT NULL,
    user_id uuid NOT NULL,
    payload text,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.doctor_specialties (
    id uuid NOT NULL,
    doctor_id uuid NOT NULL,
    specialty_id uuid NOT NULL,
    is_primary boolean DEFAULT false,
    experience_years integer DEFAULT 0,
    is_certified boolean DEFAULT false,
    certification_number character varying(100),
    certification_date timestamp with time zone,
    certification_expiry timestamp with time zone,
    sort_order integer DEFAULT 0,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.doctors (
    id uuid NOT NULL,
    license_number character varying(100),
    license_issuer character varying(255),
    license_date timestamp with time zone,
    license_expiry timestamp with time zone,
    specialties uuid[] DEFAULT ARRAY[]::uuid[],
    primary_specialty_id uuid,
    degree character varying(100),
    title character varying(100),
    experience_years integer DEFAULT 0,
    bio text,
    consultation_price numeric(10,2) DEFAULT 0,
    consultation_duration integer DEFAULT 30,
    is_available boolean DEFAULT true,
    working_hours jsonb DEFAULT '[]'::jsonb,
    convenient_response_time character varying(255),
    is_online boolean DEFAULT false,
    last_online_at timestamp with time zone,
    average_rating numeric(3,2) DEFAULT 0,
    total_reviews integer DEFAULT 0,
    verified boolean DEFAULT false,
    verification_date timestamp with time zone,
    verified_by uuid,
    verification_notes text,
    clinic_code character varying(20),
    invitation_status public.enum_doctors_invitation_status DEFAULT 'pending'::public.enum_doctors_invitation_status,
    invited_at timestamp with time zone,
    total_patients integer DEFAULT 0,
    total_messages bigint DEFAULT 0,
    total_consultations integer DEFAULT 0,
    total_revenue numeric(12,2) DEFAULT 0,
    notification_settings jsonb DEFAULT '{"newMessages": true, "reviewNotifications": true, "systemNotifications": true, "appointmentReminders": true, "paymentNotifications": true}'::jsonb,
    file_retention_days integer DEFAULT 3,
    category public.enum_doctors_category,
    doctor_number character varying(20),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    clinic_id uuid,
    user_id uuid
);;

CREATE TABLE public.file_downloads (
    id uuid NOT NULL,
    file_id uuid NOT NULL,
    user_id uuid NOT NULL,
    ip_address character varying(45),
    user_agent text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.files (
    id uuid NOT NULL,
    filename character varying(255) NOT NULL,
    original_filename character varying(255) NOT NULL,
    storage_path character varying(500) NOT NULL,
    storage_bucket character varying(100),
    file_type public.enum_files_file_type,
    mime_type character varying(100),
    extension character varying(20),
    size bigint NOT NULL,
    width integer,
    height integer,
    duration integer,
    owner_type public.enum_files_owner_type NOT NULL,
    owner_id uuid NOT NULL,
    uploader_id uuid,
    visibility public.enum_files_visibility DEFAULT 'shared'::public.enum_files_visibility,
    category public.enum_files_category,
    status public.enum_files_status DEFAULT 'active'::public.enum_files_status,
    is_encrypted boolean DEFAULT true,
    encryption_key text,
    metadata jsonb DEFAULT '{}'::jsonb,
    description text,
    tags character varying(255)[] DEFAULT (ARRAY[]::character varying[])::character varying(255)[],
    download_count integer DEFAULT 0,
    last_downloaded_at timestamp with time zone,
    auto_delete boolean DEFAULT false,
    delete_after_days integer DEFAULT 3,
    delete_at timestamp with time zone,
    checksum character varying(128),
    virus_scan_status public.enum_files_virus_scan_status DEFAULT 'pending'::public.enum_files_virus_scan_status,
    virus_scan_result text,
    thumbnail_url character varying(500),
    preview_url character varying(500),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    appointment_id uuid,
    chat_id uuid,
    doctor_id uuid,
    eprescription_id uuid,
    message_id uuid,
    patient_id uuid
);;

CREATE TABLE public.message_reactions (
    id uuid NOT NULL,
    message_id uuid NOT NULL,
    user_id uuid NOT NULL,
    reaction character varying(50) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.message_read_receipts (
    id uuid NOT NULL,
    message_id uuid NOT NULL,
    user_id uuid NOT NULL,
    delivered_at timestamp with time zone,
    read_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.messages (
    id uuid NOT NULL,
    content text,
    type public.enum_messages_type DEFAULT 'text'::public.enum_messages_type,
    status public.enum_messages_status DEFAULT 'sent'::public.enum_messages_status,
    is_encrypted boolean DEFAULT false,
    encryption_key_id character varying(100),
    attachments jsonb DEFAULT '[]'::jsonb,
    reply_to_id uuid,
    forwarded_from_id uuid,
    metadata jsonb DEFAULT '{}'::jsonb,
    read_by uuid[] DEFAULT ARRAY[]::uuid[],
    delivered_to uuid[] DEFAULT ARRAY[]::uuid[],
    priority public.enum_messages_priority DEFAULT 'normal'::public.enum_messages_priority,
    is_paid boolean DEFAULT false,
    payment_amount numeric(10,2) DEFAULT 0,
    payment_currency character varying(3) DEFAULT 'RUB'::character varying,
    payment_transaction_id uuid,
    is_free boolean DEFAULT true,
    free_message_reason public.enum_messages_free_message_reason,
    sentiment public.enum_messages_sentiment,
    is_flagged boolean DEFAULT false,
    flag_reason character varying(255),
    flagged_by uuid,
    flagged_at timestamp with time zone,
    size integer,
    client_type public.enum_messages_client_type,
    client_version character varying(50),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    appointment_id uuid,
    chat_id uuid,
    sender_id uuid,
    receiver_id uuid
);;

CREATE TABLE public.olm_one_time_keys (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    key_id character varying(64) NOT NULL,
    public_key text NOT NULL,
    claimed_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.password_reset_tokens (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    token character varying(255) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    ip_address character varying(45),
    user_agent text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.patient_files (
    id uuid NOT NULL,
    patient_id uuid NOT NULL,
    file_id uuid,
    name character varying(255) NOT NULL,
    mime_type character varying(100),
    size bigint DEFAULT 0,
    storage_path character varying(500),
    uploaded_by uuid,
    expires_at timestamp with time zone,
    is_deleted boolean DEFAULT false,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.patients (
    id uuid NOT NULL,
    patient_number character varying(50),
    date_of_birth date,
    gender public.enum_patients_gender,
    medical_history text,
    allergies text,
    chronic_conditions text,
    blood_type character varying(10),
    emergency_contact_name character varying(255),
    emergency_contact_phone character varying(20),
    emergency_contact_relationship character varying(100),
    insurance_company character varying(255),
    insurance_policy_number character varying(100),
    insurance_expiry timestamp with time zone,
    preferred_language character varying(10) DEFAULT 'ru'::character varying,
    preferred_communication character varying(255)[] DEFAULT ARRAY['chat'::character varying(255)],
    notification_settings jsonb DEFAULT '{"newMessages": true, "paymentRequests": true, "systemNotifications": true, "appointmentReminders": true, "prescriptionNotifications": true}'::jsonb,
    last_appointment_date timestamp with time zone,
    next_appointment_date timestamp with time zone,
    chat_created_at timestamp with time zone,
    added_by public.enum_patients_added_by,
    status public.enum_patients_status DEFAULT 'active'::public.enum_patients_status,
    total_messages bigint DEFAULT 0,
    total_appointments integer DEFAULT 0,
    total_files integer DEFAULT 0,
    total_spent numeric(12,2) DEFAULT 0,
    last_free_message_date timestamp with time zone,
    free_messages_remaining integer DEFAULT 0,
    public_key text,
    private_key text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    doctor_id uuid,
    user_id uuid,
    clinic_id uuid
);;

CREATE TABLE public.refresh_tokens (
    id uuid NOT NULL,
    token text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    ip_address character varying(45),
    user_agent text,
    is_revoked boolean DEFAULT false,
    revoked_at timestamp with time zone,
    revoked_by uuid,
    revocation_reason character varying(255),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    user_id uuid
);;

CREATE TABLE public.sessions (
    id uuid NOT NULL,
    session_id character varying(255) NOT NULL,
    token text NOT NULL,
    ip_address character varying(45),
    user_agent text,
    device_type public.enum_sessions_device_type,
    device_info jsonb DEFAULT '{}'::jsonb,
    location jsonb DEFAULT '{}'::jsonb,
    is_active boolean DEFAULT true,
    expires_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    user_id uuid
);;

CREATE TABLE public.specialties (
    id uuid NOT NULL,
    name character varying(255) NOT NULL,
    code character varying(50),
    description text,
    short_name character varying(100),
    category public.enum_specialties_category,
    is_active boolean DEFAULT true,
    sort_order integer DEFAULT 0,
    icon character varying(100),
    color character varying(20),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.transaction_logs (
    id uuid NOT NULL,
    transaction_id uuid NOT NULL,
    status character varying(50),
    message text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.transactions (
    id uuid NOT NULL,
    type public.enum_transactions_type NOT NULL,
    status public.enum_transactions_status DEFAULT 'pending'::public.enum_transactions_status,
    amount numeric(12,2) NOT NULL,
    currency character varying(3) DEFAULT 'RUB'::character varying NOT NULL,
    payment_method public.enum_transactions_payment_method,
    provider_transaction_id character varying(255),
    provider character varying(100),
    description text,
    message_id uuid,
    chat_id uuid,
    appointment_id uuid,
    subscription_id uuid,
    doctor_share numeric(12,2) DEFAULT 0,
    clinic_share numeric(12,2) DEFAULT 0,
    platform_share numeric(12,2) DEFAULT 0,
    fee_amount numeric(12,2) DEFAULT 0,
    fee_percentage numeric(5,2) DEFAULT 0,
    net_amount numeric(12,2) DEFAULT 0,
    is_refundable boolean DEFAULT true,
    refund_reason text,
    refunded_at timestamp with time zone,
    refunded_by uuid,
    payment_details jsonb DEFAULT '{}'::jsonb,
    billing_address jsonb DEFAULT '{}'::jsonb,
    invoice_number character varying(100),
    invoice_date timestamp with time zone,
    receipt_number character varying(100),
    receipt_date timestamp with time zone,
    tax_amount numeric(12,2) DEFAULT 0,
    tax_rate numeric(5,2) DEFAULT 0,
    metadata jsonb DEFAULT '{}'::jsonb,
    ip_address character varying(45),
    user_agent text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    balance_id uuid,
    reserve_id uuid,
    clinic_id uuid,
    doctor_id uuid,
    patient_id uuid,
    user_id uuid
);;

CREATE TABLE public.user_identities (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    provider public.enum_user_identities_provider NOT NULL,
    provider_id character varying(128) NOT NULL,
    provider_username character varying(128),
    profile jsonb,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.user_keys (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    key_id character varying(64) NOT NULL,
    public_key text NOT NULL,
    algorithm character varying(32) DEFAULT 'x25519-box'::character varying,
    device_name character varying(100),
    is_active boolean DEFAULT true,
    last_seen_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

CREATE TABLE public.users (
    id uuid NOT NULL,
    email character varying(255) NOT NULL,
    phone character varying(20),
    password_hash character varying(255) NOT NULL,
    first_name character varying(100),
    last_name character varying(100),
    middle_name character varying(100),
    avatar character varying(500),
    role public.enum_users_role DEFAULT 'patient'::public.enum_users_role NOT NULL,
    status public.enum_users_status DEFAULT 'pending'::public.enum_users_status NOT NULL,
    email_verified boolean DEFAULT false,
    phone_verified boolean DEFAULT false,
    two_factor_enabled boolean DEFAULT false,
    two_factor_secret character varying(255),
    last_login_at timestamp with time zone,
    last_activity_at timestamp with time zone,
    ip_address character varying(45),
    user_agent text,
    consent_given boolean DEFAULT false,
    consent_date timestamp with time zone,
    consent_version character varying(50),
    public_key text,
    private_key text,
    notification_settings jsonb DEFAULT '{"sms": false, "push": true, "email": true, "appointmentReminders": true, "messageNotifications": true, "paymentNotifications": true}'::jsonb,
    backup_settings jsonb DEFAULT '{}'::jsonb,
    language character varying(10) DEFAULT 'ru'::character varying,
    timezone character varying(50) DEFAULT 'Europe/Moscow'::character varying,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    clinic_id uuid
);;

CREATE TABLE public.verification_tokens (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    token character varying(255) NOT NULL,
    type public.enum_verification_tokens_type DEFAULT 'email'::public.enum_verification_tokens_type,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone
);;

COMMENT ON COLUMN public.backups.size IS 'Size in bytes';;

COMMENT ON COLUMN public.backups.checksum IS 'SHA-256 checksum';;

COMMENT ON COLUMN public.balance_reserves.reference IS 'Reference to the transaction or operation';;

COMMENT ON COLUMN public.balances.amount IS 'Total balance (available + reserved)';;

COMMENT ON COLUMN public.balances.available IS 'Available balance for spending';;

COMMENT ON COLUMN public.balances.reserved IS 'Reserved balance for pending transactions';;

COMMENT ON COLUMN public.balances.is_test IS 'Whether this is test balance (not real money)';;

COMMENT ON COLUMN public.chats.encryption_key IS 'Shared encryption key for this chat';;

COMMENT ON COLUMN public.chats.file_retention_days IS 'Days to keep files before auto-deletion';;

COMMENT ON COLUMN public.clinics.working_hours IS 'Array of {day: number, start: string, end: string}';;

COMMENT ON COLUMN public.doctors.consultation_duration IS 'Duration in minutes';;

COMMENT ON COLUMN public.doctors.working_hours IS 'Array of {day: number, start: string, end: string}';;

COMMENT ON COLUMN public.doctors.convenient_response_time IS 'e.g., "Отвечаю в течение 2 часов с 9:00 до 18:00"';;

COMMENT ON COLUMN public.doctors.file_retention_days IS 'Days to keep doctor-uploaded files before auto-deletion';;

COMMENT ON COLUMN public.files.size IS 'Size in bytes';;

COMMENT ON COLUMN public.files.duration IS 'Duration in seconds (for audio/video)';;

COMMENT ON COLUMN public.files.delete_after_days IS 'Days after which the file should be automatically deleted';;

COMMENT ON COLUMN public.files.delete_at IS 'Exact datetime when the file should be deleted';;

COMMENT ON COLUMN public.files.checksum IS 'SHA-256 or MD5 checksum';;

COMMENT ON COLUMN public.messages.content IS 'Plaintext for legacy/plain messages; EMPTY for E2E (ciphertext lives in metadata.e2e)';;

COMMENT ON COLUMN public.messages.encryption_key_id IS 'Reference to the encryption key used';;

COMMENT ON COLUMN public.messages.attachments IS 'Array of file attachment IDs';;

COMMENT ON COLUMN public.messages.read_by IS 'Array of user IDs who have read this message';;

COMMENT ON COLUMN public.messages.delivered_to IS 'Array of user IDs who have received this message';;

COMMENT ON COLUMN public.messages.size IS 'Size in bytes';;

COMMENT ON COLUMN public.patients.patient_number IS 'Unique identifier for this patient within a doctor''s practice';;

COMMENT ON COLUMN public.patients.medical_history IS 'Encrypted medical history';;

COMMENT ON COLUMN public.patients.allergies IS 'Encrypted allergies information';;

COMMENT ON COLUMN public.patients.chronic_conditions IS 'Encrypted chronic conditions';;

COMMENT ON COLUMN public.patients.preferred_communication IS 'Array of preferred communication methods: chat, email, sms';;

COMMENT ON COLUMN public.transactions.payment_details IS 'Provider-specific payment details';;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_pkey" PRIMARY KEY (id);;

ALTER TABLE ONLY public."Devices"
    ADD CONSTRAINT "Devices_pkey" PRIMARY KEY (id);;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_pkey" PRIMARY KEY (id);;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_prescription_number_key" UNIQUE (prescription_number);;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_prescription_number_key1" UNIQUE (prescription_number);;

ALTER TABLE ONLY public."Notifications"
    ADD CONSTRAINT "Notifications_pkey" PRIMARY KEY (id);;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_pkey" PRIMARY KEY (id);;

ALTER TABLE ONLY public."ReviewLikes"
    ADD CONSTRAINT "ReviewLikes_pkey" PRIMARY KEY (id);;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_pkey" PRIMARY KEY (id);;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.backups
    ADD CONSTRAINT backups_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.balance_reserves
    ADD CONSTRAINT balance_reserves_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.balances
    ADD CONSTRAINT balances_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.chat_invites
    ADD CONSTRAINT chat_invites_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.chat_invites
    ADD CONSTRAINT chat_invites_token_key UNIQUE (token);;

ALTER TABLE ONLY public.chat_invites
    ADD CONSTRAINT chat_invites_token_key1 UNIQUE (token);;

ALTER TABLE ONLY public.chat_participants
    ADD CONSTRAINT chat_participants_chat_id_user_id_key UNIQUE (chat_id, user_id);;

ALTER TABLE ONLY public.chat_participants
    ADD CONSTRAINT chat_participants_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.chat_read_receipts
    ADD CONSTRAINT chat_read_receipts_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.chat_typing_indicators
    ADD CONSTRAINT chat_typing_indicators_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.chats
    ADD CONSTRAINT chats_chat_id_key UNIQUE (chat_id);;

ALTER TABLE ONLY public.chats
    ADD CONSTRAINT chats_chat_id_key1 UNIQUE (chat_id);;

ALTER TABLE ONLY public.chats
    ADD CONSTRAINT chats_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.clinic_specialties
    ADD CONSTRAINT clinic_specialties_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.clinic_specialties
    ADD CONSTRAINT clinic_specialties_specialty_id_clinic_id_key UNIQUE (specialty_id, clinic_id);;

ALTER TABLE ONLY public.clinics
    ADD CONSTRAINT clinics_code_key UNIQUE (code);;

ALTER TABLE ONLY public.clinics
    ADD CONSTRAINT clinics_code_key1 UNIQUE (code);;

ALTER TABLE ONLY public.clinics
    ADD CONSTRAINT clinics_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.data_transfers
    ADD CONSTRAINT data_transfers_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.data_transfers
    ADD CONSTRAINT data_transfers_token_key UNIQUE (token);;

ALTER TABLE ONLY public.data_transfers
    ADD CONSTRAINT data_transfers_token_key1 UNIQUE (token);;

ALTER TABLE ONLY public.doctor_specialties
    ADD CONSTRAINT doctor_specialties_doctor_id_specialty_id_key UNIQUE (doctor_id, specialty_id);;

ALTER TABLE ONLY public.doctor_specialties
    ADD CONSTRAINT doctor_specialties_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.doctors
    ADD CONSTRAINT doctors_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.file_downloads
    ADD CONSTRAINT file_downloads_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.message_reactions
    ADD CONSTRAINT message_reactions_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.message_read_receipts
    ADD CONSTRAINT message_read_receipts_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.olm_one_time_keys
    ADD CONSTRAINT olm_one_time_keys_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.patient_files
    ADD CONSTRAINT patient_files_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.patients
    ADD CONSTRAINT patients_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_token_key UNIQUE (token);;

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_token_key1 UNIQUE (token);;

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_session_id_key UNIQUE (session_id);;

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_session_id_key1 UNIQUE (session_id);;

ALTER TABLE ONLY public.specialties
    ADD CONSTRAINT specialties_code_key UNIQUE (code);;

ALTER TABLE ONLY public.specialties
    ADD CONSTRAINT specialties_code_key1 UNIQUE (code);;

ALTER TABLE ONLY public.specialties
    ADD CONSTRAINT specialties_name_key UNIQUE (name);;

ALTER TABLE ONLY public.specialties
    ADD CONSTRAINT specialties_name_key1 UNIQUE (name);;

ALTER TABLE ONLY public.specialties
    ADD CONSTRAINT specialties_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.transaction_logs
    ADD CONSTRAINT transaction_logs_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.user_identities
    ADD CONSTRAINT user_identities_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.user_keys
    ADD CONSTRAINT user_keys_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key1 UNIQUE (email);;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_phone_key UNIQUE (phone);;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_phone_key1 UNIQUE (phone);;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);;

ALTER TABLE ONLY public.verification_tokens
    ADD CONSTRAINT verification_tokens_pkey PRIMARY KEY (id);;

CREATE INDEX appointments_clinic_id ON public."Appointments" USING btree (clinic_id);;

CREATE INDEX appointments_deleted ON public."Appointments" USING btree (deleted);;

CREATE INDEX appointments_doctor_id ON public."Appointments" USING btree (doctor_id);;

CREATE INDEX appointments_doctor_id_start_time ON public."Appointments" USING btree (doctor_id, start_time);;

CREATE INDEX appointments_end_time ON public."Appointments" USING btree (end_time);;

CREATE INDEX appointments_patient_id ON public."Appointments" USING btree (patient_id);;

CREATE INDEX appointments_patient_id_start_time ON public."Appointments" USING btree (patient_id, start_time);;

CREATE INDEX appointments_priority ON public."Appointments" USING btree (priority);;

CREATE INDEX appointments_start_time ON public."Appointments" USING btree (start_time);;

CREATE INDEX appointments_status ON public."Appointments" USING btree (status);;

CREATE INDEX appointments_type ON public."Appointments" USING btree (type);;

CREATE INDEX audit_logs_action ON public.audit_logs USING btree (action);;

CREATE INDEX audit_logs_backup_id ON public.audit_logs USING btree (backup_id);;

CREATE INDEX audit_logs_chat_id ON public.audit_logs USING btree (chat_id);;

CREATE INDEX audit_logs_clinic_id ON public.audit_logs USING btree (clinic_id);;

CREATE INDEX audit_logs_created_at ON public.audit_logs USING btree (created_at);;

CREATE INDEX audit_logs_doctor_id ON public.audit_logs USING btree (doctor_id);;

CREATE INDEX audit_logs_entity_type ON public.audit_logs USING btree (entity_type);;

CREATE INDEX audit_logs_file_id ON public.audit_logs USING btree (file_id);;

CREATE INDEX audit_logs_message_id ON public.audit_logs USING btree (message_id);;

CREATE INDEX audit_logs_patient_id ON public.audit_logs USING btree (patient_id);;

CREATE INDEX audit_logs_transaction_id ON public.audit_logs USING btree (transaction_id);;

CREATE INDEX audit_logs_user_id ON public.audit_logs USING btree (user_id);;

CREATE INDEX backups_created_at ON public.backups USING btree (created_at);;

CREATE INDEX backups_restored_at ON public.backups USING btree (restored_at);;

CREATE INDEX backups_status ON public.backups USING btree (status);;

CREATE INDEX backups_user_id ON public.backups USING btree (user_id);;

CREATE INDEX balance_reserves_balance_id ON public.balance_reserves USING btree (balance_id);;

CREATE INDEX balance_reserves_created_at ON public.balance_reserves USING btree (created_at);;

CREATE INDEX balance_reserves_expires_at ON public.balance_reserves USING btree (expires_at);;

CREATE INDEX balance_reserves_reference ON public.balance_reserves USING btree (reference);;

CREATE INDEX balance_reserves_status ON public.balance_reserves USING btree (status);;

CREATE INDEX balance_reserves_user_id ON public.balance_reserves USING btree (user_id);;

CREATE INDEX balances_currency ON public.balances USING btree (currency);;

CREATE INDEX balances_updated_at ON public.balances USING btree (updated_at);;

CREATE INDEX balances_user_id ON public.balances USING btree (user_id);;

CREATE UNIQUE INDEX balances_user_id_currency ON public.balances USING btree (user_id, currency);;

CREATE INDEX chat_invites_doctor_id ON public.chat_invites USING btree (doctor_id);;

CREATE INDEX chat_invites_expires_at ON public.chat_invites USING btree (expires_at);;

CREATE UNIQUE INDEX chat_invites_token ON public.chat_invites USING btree (token);;

CREATE INDEX chat_participants_chat_id ON public.chat_participants USING btree (chat_id);;

CREATE UNIQUE INDEX chat_participants_chat_id_user_id ON public.chat_participants USING btree (chat_id, user_id);;

CREATE INDEX chat_participants_role ON public.chat_participants USING btree (role);;

CREATE INDEX chat_participants_user_id ON public.chat_participants USING btree (user_id);;

CREATE INDEX chat_read_receipts_chat_id ON public.chat_read_receipts USING btree (chat_id);;

CREATE UNIQUE INDEX chat_read_receipts_chat_id_user_id ON public.chat_read_receipts USING btree (chat_id, user_id);;

CREATE INDEX chat_read_receipts_user_id ON public.chat_read_receipts USING btree (user_id);;

CREATE INDEX chat_typing_indicators_chat_id ON public.chat_typing_indicators USING btree (chat_id);;

CREATE UNIQUE INDEX chat_typing_indicators_chat_id_user_id ON public.chat_typing_indicators USING btree (chat_id, user_id);;

CREATE UNIQUE INDEX chats_chat_id ON public.chats USING btree (chat_id);;

CREATE INDEX chats_clinic_id ON public.chats USING btree (clinic_id);;

CREATE INDEX chats_created_at ON public.chats USING btree (created_at);;

CREATE INDEX chats_doctor_id ON public.chats USING btree (doctor_id);;

CREATE INDEX chats_last_message_at ON public.chats USING btree (last_message_at);;

CREATE INDEX chats_patient_id ON public.chats USING btree (patient_id);;

CREATE INDEX chats_priority ON public.chats USING btree (priority);;

CREATE INDEX chats_status ON public.chats USING btree (status);;

CREATE INDEX chats_type ON public.chats USING btree (type);;

CREATE INDEX clinic_specialties_clinic_id ON public.clinic_specialties USING btree (clinic_id);;

CREATE UNIQUE INDEX clinic_specialties_clinic_id_specialty_id ON public.clinic_specialties USING btree (clinic_id, specialty_id);;

CREATE INDEX clinic_specialties_is_active ON public.clinic_specialties USING btree (is_active);;

CREATE INDEX clinic_specialties_sort_order ON public.clinic_specialties USING btree (sort_order);;

CREATE INDEX clinic_specialties_specialty_id ON public.clinic_specialties USING btree (specialty_id);;

CREATE INDEX clinics_city ON public.clinics USING btree (city);;

CREATE UNIQUE INDEX clinics_code ON public.clinics USING btree (code);;

CREATE INDEX clinics_region ON public.clinics USING btree (region);;

CREATE INDEX clinics_status ON public.clinics USING btree (status);;

CREATE INDEX clinics_verified ON public.clinics USING btree (verified);;

CREATE INDEX data_transfers_expires_at ON public.data_transfers USING btree (expires_at);;

CREATE UNIQUE INDEX data_transfers_token ON public.data_transfers USING btree (token);;

CREATE INDEX data_transfers_user_id ON public.data_transfers USING btree (user_id);;

CREATE INDEX devices_device_id ON public."Devices" USING btree (device_id);;

CREATE INDEX devices_device_type ON public."Devices" USING btree (device_type);;

CREATE INDEX devices_is_active ON public."Devices" USING btree (is_active);;

CREATE INDEX devices_push_token ON public."Devices" USING btree (push_token);;

CREATE INDEX devices_user_id ON public."Devices" USING btree (user_id);;

CREATE UNIQUE INDEX devices_user_id_device_id ON public."Devices" USING btree (user_id, device_id);;

CREATE INDEX doctor_specialties_doctor_id ON public.doctor_specialties USING btree (doctor_id);;

CREATE UNIQUE INDEX doctor_specialties_doctor_id_specialty_id ON public.doctor_specialties USING btree (doctor_id, specialty_id);;

CREATE INDEX doctor_specialties_is_primary ON public.doctor_specialties USING btree (is_primary);;

CREATE INDEX doctor_specialties_sort_order ON public.doctor_specialties USING btree (sort_order);;

CREATE INDEX doctor_specialties_specialty_id ON public.doctor_specialties USING btree (specialty_id);;

CREATE INDEX doctors_average_rating ON public.doctors USING btree (average_rating);;

CREATE INDEX doctors_category ON public.doctors USING btree (category);;

CREATE INDEX doctors_clinic_id ON public.doctors USING btree (clinic_id);;

CREATE INDEX doctors_invitation_status ON public.doctors USING btree (invitation_status);;

CREATE INDEX doctors_primary_specialty_id ON public.doctors USING btree (primary_specialty_id);;

CREATE UNIQUE INDEX doctors_user_id ON public.doctors USING btree (user_id);;

CREATE INDEX doctors_verified ON public.doctors USING btree (verified);;

CREATE INDEX e_prescriptions_appointment_id ON public."EPrescriptions" USING btree (appointment_id);;

CREATE INDEX e_prescriptions_deleted ON public."EPrescriptions" USING btree (deleted);;

CREATE INDEX e_prescriptions_doctor_id ON public."EPrescriptions" USING btree (doctor_id);;

CREATE INDEX e_prescriptions_doctor_id_patient_id ON public."EPrescriptions" USING btree (doctor_id, patient_id);;

CREATE INDEX e_prescriptions_patient_id ON public."EPrescriptions" USING btree (patient_id);;

CREATE UNIQUE INDEX e_prescriptions_prescription_number ON public."EPrescriptions" USING btree (prescription_number);;

CREATE INDEX e_prescriptions_status ON public."EPrescriptions" USING btree (status);;

CREATE INDEX e_prescriptions_type ON public."EPrescriptions" USING btree (type);;

CREATE INDEX e_prescriptions_valid_until ON public."EPrescriptions" USING btree (valid_until);;

CREATE INDEX file_downloads_file_id ON public.file_downloads USING btree (file_id);;

CREATE INDEX file_downloads_user_id ON public.file_downloads USING btree (user_id);;

CREATE INDEX files_category ON public.files USING btree (category);;

CREATE INDEX files_chat_id ON public.files USING btree (chat_id);;

CREATE INDEX files_created_at ON public.files USING btree (created_at);;

CREATE INDEX files_delete_at ON public.files USING btree (delete_at);;

CREATE INDEX files_message_id ON public.files USING btree (message_id);;

CREATE INDEX files_owner_type_owner_id ON public.files USING btree (owner_type, owner_id);;

CREATE INDEX files_status ON public.files USING btree (status);;

CREATE INDEX files_uploader_id ON public.files USING btree (uploader_id);;

CREATE INDEX files_visibility ON public.files USING btree (visibility);;

CREATE UNIQUE INDEX message_reactions_message_id_user_id ON public.message_reactions USING btree (message_id, user_id);;

CREATE INDEX message_reactions_reaction ON public.message_reactions USING btree (reaction);;

CREATE INDEX message_reactions_user_id ON public.message_reactions USING btree (user_id);;

CREATE UNIQUE INDEX message_read_receipts_message_id_user_id ON public.message_read_receipts USING btree (message_id, user_id);;

CREATE INDEX message_read_receipts_user_id ON public.message_read_receipts USING btree (user_id);;

CREATE INDEX messages_chat_id ON public.messages USING btree (chat_id);;

CREATE INDEX messages_chat_id_created_at ON public.messages USING btree (chat_id, created_at);;

CREATE INDEX messages_created_at ON public.messages USING btree (created_at);;

CREATE INDEX messages_is_free ON public.messages USING btree (is_free);;

CREATE INDEX messages_is_paid ON public.messages USING btree (is_paid);;

CREATE INDEX messages_receiver_id ON public.messages USING btree (receiver_id);;

CREATE INDEX messages_reply_to_id ON public.messages USING btree (reply_to_id);;

CREATE INDEX messages_sender_id ON public.messages USING btree (sender_id);;

CREATE INDEX messages_status ON public.messages USING btree (status);;

CREATE INDEX messages_type ON public.messages USING btree (type);;

CREATE INDEX notifications_created_at ON public."Notifications" USING btree (created_at);;

CREATE INDEX notifications_read ON public."Notifications" USING btree (read);;

CREATE INDEX notifications_status ON public."Notifications" USING btree (status);;

CREATE INDEX notifications_type ON public."Notifications" USING btree (type);;

CREATE INDEX notifications_user_id ON public."Notifications" USING btree (user_id);;

CREATE INDEX notifications_user_id_read ON public."Notifications" USING btree (user_id, read);;

CREATE INDEX olm_one_time_keys_user_id_key_id_claimed_at ON public.olm_one_time_keys USING btree (user_id, key_id, claimed_at);;

CREATE UNIQUE INDEX olm_one_time_keys_user_id_key_id_public_key ON public.olm_one_time_keys USING btree (user_id, key_id, public_key);;

CREATE INDEX password_reset_tokens_expires_at ON public.password_reset_tokens USING btree (expires_at);;

CREATE UNIQUE INDEX password_reset_tokens_token ON public.password_reset_tokens USING btree (token);;

CREATE INDEX password_reset_tokens_user_id ON public.password_reset_tokens USING btree (user_id);;

CREATE INDEX patient_files_expires_at ON public.patient_files USING btree (expires_at);;

CREATE INDEX patient_files_file_id ON public.patient_files USING btree (file_id);;

CREATE INDEX patient_files_patient_id ON public.patient_files USING btree (patient_id);;

CREATE INDEX patient_files_uploaded_by ON public.patient_files USING btree (uploaded_by);;

CREATE INDEX patients_clinic_id ON public.patients USING btree (clinic_id);;

CREATE INDEX patients_doctor_id ON public.patients USING btree (doctor_id);;

CREATE UNIQUE INDEX patients_patient_number_doctor_id ON public.patients USING btree (patient_number, doctor_id);;

CREATE INDEX patients_status ON public.patients USING btree (status);;

CREATE UNIQUE INDEX patients_user_id ON public.patients USING btree (user_id);;

CREATE INDEX refresh_tokens_created_at ON public.refresh_tokens USING btree (created_at);;

CREATE INDEX refresh_tokens_expires_at ON public.refresh_tokens USING btree (expires_at);;

CREATE INDEX refresh_tokens_is_revoked ON public.refresh_tokens USING btree (is_revoked);;

CREATE UNIQUE INDEX refresh_tokens_token ON public.refresh_tokens USING btree (token);;

CREATE INDEX refresh_tokens_user_id ON public.refresh_tokens USING btree (user_id);;

CREATE INDEX reminders_appointment_id ON public."Reminders" USING btree (appointment_id);;

CREATE INDEX reminders_doctor_id ON public."Reminders" USING btree (doctor_id);;

CREATE INDEX reminders_patient_id ON public."Reminders" USING btree (patient_id);;

CREATE INDEX reminders_priority ON public."Reminders" USING btree (priority);;

CREATE INDEX reminders_recipient_id ON public."Reminders" USING btree (recipient_id);;

CREATE INDEX reminders_scheduled_for ON public."Reminders" USING btree (scheduled_for);;

CREATE INDEX reminders_status ON public."Reminders" USING btree (status);;

CREATE INDEX reminders_type ON public."Reminders" USING btree (type);;

CREATE INDEX reminders_user_id ON public."Reminders" USING btree (user_id);;

CREATE INDEX reminders_user_id_status ON public."Reminders" USING btree (user_id, status);;

CREATE INDEX review_likes_review_id ON public."ReviewLikes" USING btree (review_id);;

CREATE UNIQUE INDEX review_likes_review_id_user_id ON public."ReviewLikes" USING btree (review_id, user_id);;

CREATE INDEX review_likes_type ON public."ReviewLikes" USING btree (type);;

CREATE INDEX review_likes_user_id ON public."ReviewLikes" USING btree (user_id);;

CREATE INDEX reviews_clinic_id ON public."Reviews" USING btree (clinic_id);;

CREATE INDEX reviews_created_at ON public."Reviews" USING btree (created_at);;

CREATE INDEX reviews_deleted ON public."Reviews" USING btree (deleted);;

CREATE INDEX reviews_doctor_id ON public."Reviews" USING btree (doctor_id);;

CREATE INDEX reviews_patient_id ON public."Reviews" USING btree (patient_id);;

CREATE INDEX reviews_rating ON public."Reviews" USING btree (rating);;

CREATE INDEX reviews_status ON public."Reviews" USING btree (status);;

CREATE INDEX sessions_created_at ON public.sessions USING btree (created_at);;

CREATE INDEX sessions_expires_at ON public.sessions USING btree (expires_at);;

CREATE INDEX sessions_is_active ON public.sessions USING btree (is_active);;

CREATE UNIQUE INDEX sessions_session_id ON public.sessions USING btree (session_id);;

CREATE INDEX sessions_user_id ON public.sessions USING btree (user_id);;

CREATE INDEX specialties_category ON public.specialties USING btree (category);;

CREATE UNIQUE INDEX specialties_code ON public.specialties USING btree (code) WHERE (code IS NOT NULL);;

CREATE INDEX specialties_is_active ON public.specialties USING btree (is_active);;

CREATE UNIQUE INDEX specialties_name ON public.specialties USING btree (name);;

CREATE INDEX specialties_sort_order ON public.specialties USING btree (sort_order);;

CREATE INDEX transaction_logs_created_at ON public.transaction_logs USING btree (created_at);;

CREATE INDEX transaction_logs_status ON public.transaction_logs USING btree (status);;

CREATE INDEX transaction_logs_transaction_id ON public.transaction_logs USING btree (transaction_id);;

CREATE INDEX transactions_chat_id ON public.transactions USING btree (chat_id);;

CREATE INDEX transactions_clinic_id ON public.transactions USING btree (clinic_id);;

CREATE INDEX transactions_created_at ON public.transactions USING btree (created_at);;

CREATE INDEX transactions_doctor_id ON public.transactions USING btree (doctor_id);;

CREATE INDEX transactions_message_id ON public.transactions USING btree (message_id);;

CREATE INDEX transactions_patient_id ON public.transactions USING btree (patient_id);;

CREATE INDEX transactions_payment_method ON public.transactions USING btree (payment_method);;

CREATE INDEX transactions_provider_transaction_id ON public.transactions USING btree (provider_transaction_id);;

CREATE INDEX transactions_status ON public.transactions USING btree (status);;

CREATE INDEX transactions_type ON public.transactions USING btree (type);;

CREATE INDEX transactions_user_id ON public.transactions USING btree (user_id);;

CREATE UNIQUE INDEX user_identities_provider_provider_id ON public.user_identities USING btree (provider, provider_id);;

CREATE INDEX user_identities_user_id ON public.user_identities USING btree (user_id);;

CREATE INDEX user_keys_is_active ON public.user_keys USING btree (is_active);;

CREATE INDEX user_keys_user_id ON public.user_keys USING btree (user_id);;

CREATE UNIQUE INDEX user_keys_user_id_key_id ON public.user_keys USING btree (user_id, key_id);;

CREATE UNIQUE INDEX users_email ON public.users USING btree (email);;

CREATE INDEX users_last_activity_at ON public.users USING btree (last_activity_at);;

CREATE UNIQUE INDEX users_phone ON public.users USING btree (phone) WHERE (phone IS NOT NULL);;

CREATE INDEX users_role ON public.users USING btree (role);;

CREATE INDEX users_status ON public.users USING btree (status);;

CREATE INDEX verification_tokens_expires_at ON public.verification_tokens USING btree (expires_at);;

CREATE UNIQUE INDEX verification_tokens_token ON public.verification_tokens USING btree (token);;

CREATE INDEX verification_tokens_user_id ON public.verification_tokens USING btree (user_id);;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_cancelled_by_fkey" FOREIGN KEY (cancelled_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_clinic_id_fkey" FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_completed_by_fkey" FOREIGN KEY (completed_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_confirmed_by_fkey" FOREIGN KEY (confirmed_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_created_by_fkey" FOREIGN KEY (created_by) REFERENCES public.users(id) ON UPDATE CASCADE;;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_deleted_by_fkey" FOREIGN KEY (deleted_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_doctor_id_fkey" FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_patient_id_fkey" FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Appointments"
    ADD CONSTRAINT "Appointments_rescheduled_by_fkey" FOREIGN KEY (rescheduled_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Devices"
    ADD CONSTRAINT "Devices_user_id_fkey" FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_appointment_id_fkey" FOREIGN KEY (appointment_id) REFERENCES public."Appointments"(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_cancelled_by_fkey" FOREIGN KEY (cancelled_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_created_by_fkey" FOREIGN KEY (created_by) REFERENCES public.users(id) ON UPDATE CASCADE;;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_deleted_by_fkey" FOREIGN KEY (deleted_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_doctor_id_fkey" FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_fulfilled_by_fkey" FOREIGN KEY (fulfilled_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_patient_id_fkey" FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."EPrescriptions"
    ADD CONSTRAINT "EPrescriptions_sent_by_fkey" FOREIGN KEY (sent_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Notifications"
    ADD CONSTRAINT "Notifications_user_id_fkey" FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_appointment_id_fkey" FOREIGN KEY (appointment_id) REFERENCES public."Appointments"(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_cancelled_by_fkey" FOREIGN KEY (cancelled_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_completed_by_fkey" FOREIGN KEY (completed_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_created_by_fkey" FOREIGN KEY (created_by) REFERENCES public.users(id) ON UPDATE CASCADE;;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_doctor_id_fkey" FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_patient_id_fkey" FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_recipient_id_fkey" FOREIGN KEY (recipient_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reminders"
    ADD CONSTRAINT "Reminders_user_id_fkey" FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."ReviewLikes"
    ADD CONSTRAINT "ReviewLikes_review_id_fkey" FOREIGN KEY (review_id) REFERENCES public."Reviews"(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."ReviewLikes"
    ADD CONSTRAINT "ReviewLikes_user_id_fkey" FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_author_id_fkey" FOREIGN KEY (author_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_clinic_id_fkey" FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_created_by_fkey" FOREIGN KEY (created_by) REFERENCES public.users(id) ON UPDATE CASCADE;;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_deleted_by_fkey" FOREIGN KEY (deleted_by) REFERENCES public.users(id);;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_doctor_id_fkey" FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_patient_id_fkey" FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_published_by_fkey" FOREIGN KEY (published_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_rejected_by_fkey" FOREIGN KEY (rejected_by) REFERENCES public.users(id);;

ALTER TABLE ONLY public."Reviews"
    ADD CONSTRAINT "Reviews_responded_by_fkey" FOREIGN KEY (responded_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_backup_id_fkey FOREIGN KEY (backup_id) REFERENCES public.backups(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_file_id_fkey FOREIGN KEY (file_id) REFERENCES public.files(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.backups
    ADD CONSTRAINT backups_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.balance_reserves
    ADD CONSTRAINT balance_reserves_balance_id_fkey FOREIGN KEY (balance_id) REFERENCES public.balances(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.balance_reserves
    ADD CONSTRAINT balance_reserves_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.balances
    ADD CONSTRAINT balances_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chat_invites
    ADD CONSTRAINT chat_invites_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.chat_invites
    ADD CONSTRAINT chat_invites_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chat_invites
    ADD CONSTRAINT chat_invites_guest_user_id_fkey FOREIGN KEY (guest_user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.chat_participants
    ADD CONSTRAINT chat_participants_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chat_participants
    ADD CONSTRAINT chat_participants_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chat_read_receipts
    ADD CONSTRAINT chat_read_receipts_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chat_read_receipts
    ADD CONSTRAINT chat_read_receipts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chat_typing_indicators
    ADD CONSTRAINT chat_typing_indicators_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chat_typing_indicators
    ADD CONSTRAINT chat_typing_indicators_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chats
    ADD CONSTRAINT chats_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.chats
    ADD CONSTRAINT chats_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.chats
    ADD CONSTRAINT chats_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.clinic_specialties
    ADD CONSTRAINT clinic_specialties_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.clinic_specialties
    ADD CONSTRAINT clinic_specialties_specialty_id_fkey FOREIGN KEY (specialty_id) REFERENCES public.specialties(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.clinics
    ADD CONSTRAINT clinics_admin_id_fkey FOREIGN KEY (admin_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.data_transfers
    ADD CONSTRAINT data_transfers_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.doctor_specialties
    ADD CONSTRAINT doctor_specialties_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.doctor_specialties
    ADD CONSTRAINT doctor_specialties_specialty_id_fkey FOREIGN KEY (specialty_id) REFERENCES public.specialties(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.doctors
    ADD CONSTRAINT doctors_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.doctors
    ADD CONSTRAINT doctors_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.file_downloads
    ADD CONSTRAINT file_downloads_file_id_fkey FOREIGN KEY (file_id) REFERENCES public.files(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.file_downloads
    ADD CONSTRAINT file_downloads_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public."Appointments"(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_eprescription_id_fkey FOREIGN KEY (eprescription_id) REFERENCES public."EPrescriptions"(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_uploader_id_fkey FOREIGN KEY (uploader_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.message_reactions
    ADD CONSTRAINT message_reactions_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.message_reactions
    ADD CONSTRAINT message_reactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.message_read_receipts
    ADD CONSTRAINT message_read_receipts_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.message_read_receipts
    ADD CONSTRAINT message_read_receipts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public."Appointments"(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_receiver_id_fkey FOREIGN KEY (receiver_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_reply_to_id_fkey FOREIGN KEY (reply_to_id) REFERENCES public.messages(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.olm_one_time_keys
    ADD CONSTRAINT olm_one_time_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.patient_files
    ADD CONSTRAINT patient_files_file_id_fkey FOREIGN KEY (file_id) REFERENCES public.files(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.patient_files
    ADD CONSTRAINT patient_files_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.patient_files
    ADD CONSTRAINT patient_files_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.patients
    ADD CONSTRAINT patients_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.patients
    ADD CONSTRAINT patients_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.patients
    ADD CONSTRAINT patients_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.transaction_logs
    ADD CONSTRAINT transaction_logs_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES public.transactions(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public."Appointments"(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_balance_id_fkey FOREIGN KEY (balance_id) REFERENCES public.balances(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.doctors(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES public.patients(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_reserve_id_fkey FOREIGN KEY (reserve_id) REFERENCES public.balance_reserves(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.user_identities
    ADD CONSTRAINT user_identities_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.user_keys
    ADD CONSTRAINT user_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES public.clinics(id) ON UPDATE CASCADE ON DELETE SET NULL;;

ALTER TABLE ONLY public.verification_tokens
    ADD CONSTRAINT verification_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;;
`;

const DOWN_DDL = `
DROP TABLE IF EXISTS public.verification_tokens CASCADE;
DROP TABLE IF EXISTS public.users CASCADE;
DROP TABLE IF EXISTS public.user_keys CASCADE;
DROP TABLE IF EXISTS public.user_identities CASCADE;
DROP TABLE IF EXISTS public.transactions CASCADE;
DROP TABLE IF EXISTS public.transaction_logs CASCADE;
DROP TABLE IF EXISTS public.specialties CASCADE;
DROP TABLE IF EXISTS public.sessions CASCADE;
DROP TABLE IF EXISTS public.refresh_tokens CASCADE;
DROP TABLE IF EXISTS public.patients CASCADE;
DROP TABLE IF EXISTS public.patient_files CASCADE;
DROP TABLE IF EXISTS public.password_reset_tokens CASCADE;
DROP TABLE IF EXISTS public.olm_one_time_keys CASCADE;
DROP TABLE IF EXISTS public.messages CASCADE;
DROP TABLE IF EXISTS public.message_read_receipts CASCADE;
DROP TABLE IF EXISTS public.message_reactions CASCADE;
DROP TABLE IF EXISTS public.files CASCADE;
DROP TABLE IF EXISTS public.file_downloads CASCADE;
DROP TABLE IF EXISTS public.doctors CASCADE;
DROP TABLE IF EXISTS public.doctor_specialties CASCADE;
DROP TABLE IF EXISTS public.data_transfers CASCADE;
DROP TABLE IF EXISTS public.clinics CASCADE;
DROP TABLE IF EXISTS public.clinic_specialties CASCADE;
DROP TABLE IF EXISTS public.chats CASCADE;
DROP TABLE IF EXISTS public.chat_typing_indicators CASCADE;
DROP TABLE IF EXISTS public.chat_read_receipts CASCADE;
DROP TABLE IF EXISTS public.chat_participants CASCADE;
DROP TABLE IF EXISTS public.chat_invites CASCADE;
DROP TABLE IF EXISTS public.balances CASCADE;
DROP TABLE IF EXISTS public.balance_reserves CASCADE;
DROP TABLE IF EXISTS public.backups CASCADE;
DROP TABLE IF EXISTS public.audit_logs CASCADE;
DROP TABLE IF EXISTS public."Reviews" CASCADE;
DROP TABLE IF EXISTS public."ReviewLikes" CASCADE;
DROP TABLE IF EXISTS public."Reminders" CASCADE;
DROP TABLE IF EXISTS public."Notifications" CASCADE;
DROP TABLE IF EXISTS public."EPrescriptions" CASCADE;
DROP TABLE IF EXISTS public."Devices" CASCADE;
DROP TABLE IF EXISTS public."Appointments" CASCADE;
DROP TYPE IF EXISTS public.enum_verification_tokens_type CASCADE;
DROP TYPE IF EXISTS public.enum_users_status CASCADE;
DROP TYPE IF EXISTS public.enum_users_role CASCADE;
DROP TYPE IF EXISTS public.enum_user_identities_provider CASCADE;
DROP TYPE IF EXISTS public.enum_transactions_type CASCADE;
DROP TYPE IF EXISTS public.enum_transactions_status CASCADE;
DROP TYPE IF EXISTS public.enum_transactions_payment_method CASCADE;
DROP TYPE IF EXISTS public.enum_specialties_category CASCADE;
DROP TYPE IF EXISTS public.enum_sessions_device_type CASCADE;
DROP TYPE IF EXISTS public.enum_patients_status CASCADE;
DROP TYPE IF EXISTS public.enum_patients_gender CASCADE;
DROP TYPE IF EXISTS public.enum_patients_added_by CASCADE;
DROP TYPE IF EXISTS public.enum_messages_type CASCADE;
DROP TYPE IF EXISTS public.enum_messages_status CASCADE;
DROP TYPE IF EXISTS public.enum_messages_sentiment CASCADE;
DROP TYPE IF EXISTS public.enum_messages_priority CASCADE;
DROP TYPE IF EXISTS public.enum_messages_free_message_reason CASCADE;
DROP TYPE IF EXISTS public.enum_messages_client_type CASCADE;
DROP TYPE IF EXISTS public.enum_files_visibility CASCADE;
DROP TYPE IF EXISTS public.enum_files_virus_scan_status CASCADE;
DROP TYPE IF EXISTS public.enum_files_status CASCADE;
DROP TYPE IF EXISTS public.enum_files_owner_type CASCADE;
DROP TYPE IF EXISTS public.enum_files_file_type CASCADE;
DROP TYPE IF EXISTS public.enum_files_category CASCADE;
DROP TYPE IF EXISTS public.enum_doctors_invitation_status CASCADE;
DROP TYPE IF EXISTS public.enum_doctors_category CASCADE;
DROP TYPE IF EXISTS public.enum_clinics_subscription_plan CASCADE;
DROP TYPE IF EXISTS public.enum_clinics_status CASCADE;
DROP TYPE IF EXISTS public.enum_chats_type CASCADE;
DROP TYPE IF EXISTS public.enum_chats_status CASCADE;
DROP TYPE IF EXISTS public.enum_chats_priority CASCADE;
DROP TYPE IF EXISTS public.enum_chats_created_by CASCADE;
DROP TYPE IF EXISTS public.enum_chat_participants_role CASCADE;
DROP TYPE IF EXISTS public.enum_balance_reserves_type CASCADE;
DROP TYPE IF EXISTS public.enum_balance_reserves_status CASCADE;
DROP TYPE IF EXISTS public.enum_backups_status CASCADE;
DROP TYPE IF EXISTS public.enum_backups_format CASCADE;
DROP TYPE IF EXISTS public."enum_Reviews_status" CASCADE;
DROP TYPE IF EXISTS public."enum_ReviewLikes_type" CASCADE;
DROP TYPE IF EXISTS public."enum_Reminders_type" CASCADE;
DROP TYPE IF EXISTS public."enum_Reminders_status" CASCADE;
DROP TYPE IF EXISTS public."enum_Reminders_repeat_interval" CASCADE;
DROP TYPE IF EXISTS public."enum_Reminders_priority" CASCADE;
DROP TYPE IF EXISTS public."enum_Notifications_type" CASCADE;
DROP TYPE IF EXISTS public."enum_Notifications_status" CASCADE;
DROP TYPE IF EXISTS public."enum_EPrescriptions_type" CASCADE;
DROP TYPE IF EXISTS public."enum_EPrescriptions_status" CASCADE;
DROP TYPE IF EXISTS public."enum_EPrescriptions_sent_via" CASCADE;
DROP TYPE IF EXISTS public."enum_EPrescriptions_priority" CASCADE;
DROP TYPE IF EXISTS public."enum_Devices_device_type" CASCADE;
DROP TYPE IF EXISTS public."enum_Appointments_type" CASCADE;
DROP TYPE IF EXISTS public."enum_Appointments_status" CASCADE;
DROP TYPE IF EXISTS public."enum_Appointments_priority" CASCADE;
`;

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(UP_DDL);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(DOWN_DDL);
  },
};
