/**
 * OlmOneTimeKey Model
 * Public one-time keys (Olm / vodozemac) uploaded by a device. Each key is
 * handed out at most once (claimedAt is set on claim), so a sender can start
 * an asynchronous session without the recipient being online.
 * PUBLIC keys only; private halves stay in the device's Olm account.
 */

module.exports = (sequelize, DataTypes) => {
  const OlmOneTimeKey = sequelize.define(
    'OlmOneTimeKey',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      userId: { type: DataTypes.UUID, allowNull: false, field: 'user_id' },
      // Same device label as UserKey.keyId
      keyId: { type: DataTypes.STRING(64), allowNull: false, field: 'key_id' },
      // Base64 Curve25519 one-time public key (32 bytes)
      publicKey: { type: DataTypes.TEXT, allowNull: false, field: 'public_key' },
      claimedAt: { type: DataTypes.DATE, allowNull: true, field: 'claimed_at' },
      claimId: { type: DataTypes.STRING(64), allowNull: true, field: 'claim_id' },
      claimedIdentityKey: { type: DataTypes.TEXT, allowNull: true, field: 'claimed_identity_key' },
    },
    {
      tableName: 'olm_one_time_keys',
      indexes: [
        { fields: ['user_id', 'key_id', 'claimed_at'] },
        { unique: true, fields: ['user_id', 'key_id', 'public_key'] },
        { unique: true, fields: ['user_id', 'key_id', 'claim_id'], name: 'olm_one_time_keys_claim_id_unique' },
      ],
    }
  );

  OlmOneTimeKey.associate = (models) => {
    OlmOneTimeKey.belongsTo(models.User, {
      foreignKey: 'userId',
      as: 'user',
      onDelete: 'CASCADE',
    });
  };

  return OlmOneTimeKey;
};
