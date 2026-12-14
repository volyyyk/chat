'use strict';

/**
 * Device key signing material.
 *
 * Adds, for every registered device key:
 *  - signing_public_key             Ed25519 public key the device signs
 *                                   envelopes with (private half stays on device)
 *  - previous_fingerprint           fingerprint of the encryption key this
 *                                   keyId had before its latest rotation, so
 *                                   peers can see (and warn about) a change
 *  - rotated_at                     when the encryption/signing key last changed
 */

/** @type {import('sequelize').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const table = 'user_keys';
    const description = await queryInterface.describeTable(table);

    if (!description.signing_public_key) {
      await queryInterface.addColumn(table, 'signing_public_key', {
        type: Sequelize.TEXT,
        allowNull: true,
      });
    }
    if (!description.previous_fingerprint) {
      await queryInterface.addColumn(table, 'previous_fingerprint', {
        type: Sequelize.STRING(64),
        allowNull: true,
      });
    }
    if (!description.rotated_at) {
      await queryInterface.addColumn(table, 'rotated_at', {
        type: Sequelize.DATE,
        allowNull: true,
      });
    }
  },

  async down(queryInterface) {
    const table = 'user_keys';
    const description = await queryInterface.describeTable(table);

    if (description.rotated_at) await queryInterface.removeColumn(table, 'rotated_at');
    if (description.previous_fingerprint) await queryInterface.removeColumn(table, 'previous_fingerprint');
    if (description.signing_public_key) await queryInterface.removeColumn(table, 'signing_public_key');
  },
};
