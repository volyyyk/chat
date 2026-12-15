'use strict';

/**
 * Account jurisdiction (regional profile membership).
 *
 * Legal identity of an account, chosen at signup and confirmed by the
 * server. It is deliberately separate from the profile's postal
 * `country`/`region` fields (contact information) and never changes by a
 * settings toggle: a different jurisdiction means a different account.
 *
 * - Nullable now: existing beta accounts keep working; the default is
 *   applied at read time (profiles.DEFAULT_JURISDICTION) until the owner
 *   runs the backfill.
 * - The pair (jurisdiction, verifiedAt) is what the client renders as
 *   «правовой профиль аккаунта».
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('users', 'jurisdiction', {
      type: Sequelize.STRING(32),
      allowNull: true,
      comment: 'Regional profile id chosen at signup (profiles.js); immutable by design',
    });

    await queryInterface.addColumn('users', 'jurisdictionConfirmedAt', {
      type: Sequelize.DATE,
      allowNull: true,
      comment: 'When the server confirmed the account membership in the profile',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('users', 'jurisdictionConfirmedAt');
    await queryInterface.removeColumn('users', 'jurisdiction');
  },
};
