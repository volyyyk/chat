'use strict';

/**
 * Resumable encrypted device transfer.
 *
 * The old device uploads ciphertext in idempotent chunks, can ask which
 * chunks arrived after a dropped connection, then finalizes with the
 * SHA-512 of the plaintext snapshot. The server stores only ciphertext,
 * chunk bookkeeping, the digest and count-only transfer manifest.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('data_transfers', 'chunks', {
      type: Sequelize.TEXT,
      allowNull: true,
      comment: 'JSON map index -> base64 ciphertext chunk (ciphertext only)',
    });
    await queryInterface.addColumn('data_transfers', 'total_chunks', {
      type: Sequelize.INTEGER,
      allowNull: true,
    });
    await queryInterface.addColumn('data_transfers', 'payload_sha512', {
      type: Sequelize.STRING(128),
      allowNull: true,
      comment: 'SHA-512 (hex) of the plaintext snapshot, verified on the new device',
    });
    await queryInterface.addColumn('data_transfers', 'manifest', {
      type: Sequelize.TEXT,
      allowNull: true,
      comment: 'Count-only report of what was transferred/left/impossible',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('data_transfers', 'manifest');
    await queryInterface.removeColumn('data_transfers', 'payload_sha512');
    await queryInterface.removeColumn('data_transfers', 'total_chunks');
    await queryInterface.removeColumn('data_transfers', 'chunks');
  },
};
