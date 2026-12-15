'use strict';

/**
 * Guest access provenance.
 *
 * A guest patient is a real account row, but never a verified identity and
 * never a full patient account: `isGuest` keeps the two apart so that
 * discovery endpoints can refuse guests and the UI can say «гостевой вход».
 * `guestExpiresAt` bounds the session independently of the JWT lifetime.
 *
 * `chat_invites` gains who issued the QR and in which clinical context:
 * a doctor at the desk (doctor_qr), a clinic administrator
 * (clinic_qr), or an imported clinical record (mis_import, adapter in
 * src/services/clinicalRecordsAdapter.js). The token itself stays opaque —
 * no personal data ever lives in the QR.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('users', 'isGuest', {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: false,
      comment: 'Guest patient: limited scope, not a verified identity',
    });
    await queryInterface.addColumn('users', 'guestExpiresAt', {
      type: Sequelize.DATE,
      allowNull: true,
      comment: 'End of the guest session; a later login cannot revive it',
    });
    await queryInterface.addColumn('users', 'guestUpgradedAt', {
      type: Sequelize.DATE,
      allowNull: true,
      comment: 'When the guest converted to a permanent account',
    });

    await queryInterface.addColumn('chat_invites', 'clinic_id', {
      type: Sequelize.UUID,
      allowNull: true,
      comment: 'Clinic that issued the invitation (null for legacy doctor QR)',
    });
    await queryInterface.addColumn('chat_invites', 'appointment_id', {
      type: Sequelize.UUID,
      allowNull: true,
      comment: 'Clinical appointment the invitation belongs to, when known',
    });
    await queryInterface.addColumn('chat_invites', 'issued_by_user_id', {
      type: Sequelize.UUID,
      allowNull: true,
      comment: 'Account that created the QR (doctor, clinic admin, integration)',
    });
    await queryInterface.addColumn('chat_invites', 'source', {
      type: Sequelize.STRING(32),
      allowNull: false,
      defaultValue: 'doctor_qr',
      comment: 'doctor_qr | clinic_qr | mis_import',
    });
    await queryInterface.addColumn('chat_invites', 'external_record_id', {
      type: Sequelize.STRING(128),
      allowNull: true,
      comment: 'Opaque record id from the clinic system (adapter input, never a token)',
    });

    await queryInterface.addIndex('users', ['isGuest'], { name: 'users_is_guest_idx' });
    await queryInterface.addIndex('chat_invites', ['clinic_id'], { name: 'chat_invites_clinic_idx' });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex('chat_invites', 'chat_invites_clinic_idx');
    await queryInterface.removeIndex('users', 'users_is_guest_idx');
    await queryInterface.removeColumn('chat_invites', 'external_record_id');
    await queryInterface.removeColumn('chat_invites', 'source');
    await queryInterface.removeColumn('chat_invites', 'issued_by_user_id');
    await queryInterface.removeColumn('chat_invites', 'appointment_id');
    await queryInterface.removeColumn('chat_invites', 'clinic_id');
    await queryInterface.removeColumn('users', 'guestUpgradedAt');
    await queryInterface.removeColumn('users', 'guestExpiresAt');
    await queryInterface.removeColumn('users', 'isGuest');
  },
};
