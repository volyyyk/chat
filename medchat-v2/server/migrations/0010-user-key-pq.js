'use strict';

/**
 * Hybrid post-quantum key material per device.
 *
 * `pq_public_key` is the base64 ML-KEM-768 encapsulation key (1184 bytes) with
 * the 32-byte X25519 public key prepended, i.e. 1216 bytes — the same wire form
 * `core/src/pq.rs` uses. Purely additive: existing rows keep NULL and stay
 * classic-only, so v1/v2 clients and already-registered devices keep working.
 */

/** @type {import('sequelize').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('user_keys');
    if (table.pq_public_key) return;

    await queryInterface.addColumn('user_keys', 'pq_public_key', {
      type: Sequelize.TEXT,
      allowNull: true,
    });
  },

  async down(queryInterface) {
    const table = await queryInterface.describeTable('user_keys');
    if (!table.pq_public_key) return;

    await queryInterface.removeColumn('user_keys', 'pq_public_key');
  },
};
