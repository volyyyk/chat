'use strict';

/**
 * Doctor's own specialty name ("Другое" in the signup form).
 *
 * The registration form offers a fixed list of specialties plus "other".
 * When a doctor picks "other" they type their own title (for example
 * «клинический фармаколог»). That text is personal data about the doctor
 * and belongs on the doctor profile — it is not a new entry in the shared
 * `specialties` catalogue, where arbitrary signup text would be visible to
 * every clinic and impossible to moderate.
 *
 * - `custom_specialty` is set only when `category = 'other'`, otherwise NULL.
 * - The server enforces the rule on every write (validators/auth.js) and
 *   the clinic review queue reads it back.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('doctors', 'custom_specialty', {
      type: Sequelize.STRING(100),
      allowNull: true,
      comment: 'Free-text specialty entered at signup when category is "other"',
    });

    // Backfill: before this migration the free text was turned into a shared
    // Specialty row and linked as the primary one. Recover it so already
    // registered doctors keep the title they typed.
    if (queryInterface.sequelize.getDialect() === 'postgres') {
      await queryInterface.sequelize.query(`
        UPDATE doctors AS d
           SET custom_specialty = s.name
          FROM specialties AS s
         WHERE d.primary_specialty_id = s.id
           AND d.category = 'other'
           AND d.custom_specialty IS NULL
      `);
    }
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('doctors', 'custom_specialty');
  },
};
