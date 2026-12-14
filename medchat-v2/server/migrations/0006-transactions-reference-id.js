'use strict';

/**
 * Связь возврата с исходной операцией: transactions.reference_id.
 *
 * TransactionController.refund() создавал возврат с полем referenceId, но в
 * модели Transaction его не было — Sequelize молча отбрасывал неизвестный
 * атрибут. В результате возврат нигде не был связан с исходной операцией:
 * нельзя было ни восстановить историю, ни посчитать, сколько уже возвращено,
 * ни не дать вернуть одну и ту же сумму дважды.
 */

const TABLE = 'transactions';
const COLUMN = 'reference_id';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn(TABLE, COLUMN, {
      type: Sequelize.UUID,
      allowNull: true,
      references: { model: TABLE, key: 'id' },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE',
    });

    await queryInterface.addIndex(TABLE, [COLUMN], {
      name: 'transactions_reference_id',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex(TABLE, 'transactions_reference_id');
    await queryInterface.removeColumn(TABLE, COLUMN);
  },
};
