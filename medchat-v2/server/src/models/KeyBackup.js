/**
 * KeyBackup Model
 * Encrypted, device-independent backup of a client's E2E private key material.
 *
 * The server is a blind vault here: the client derives a key-encryption key
 * from a user passphrase (PBKDF2-HMAC-SHA256) and uploads only the AES-256-GCM
 * ciphertext together with the salt, nonce and KDF parameters. Neither the
 * passphrase nor the plaintext private key ever reaches the server, so a
 * database leak alone does not expose any identity key.
 */

module.exports = (sequelize, DataTypes) => {
  const KeyBackup = sequelize.define(
    'KeyBackup',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      userId: { type: DataTypes.UUID, allowNull: false, field: 'user_id' },
      // Logical device key label the backup belongs to (UserKey.keyId)
      keyId: { type: DataTypes.STRING(64), allowNull: false, field: 'key_id' },
      // Format marker so old blobs stay readable after the scheme changes
      version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
      kdf: { type: DataTypes.STRING(32), allowNull: false, field: 'kdf' },
      kdfIterations: { type: DataTypes.INTEGER, allowNull: false, field: 'kdf_iterations' },
      salt: { type: DataTypes.STRING(88), allowNull: false },
      nonce: { type: DataTypes.STRING(32), allowNull: false },
      ciphertext: { type: DataTypes.TEXT, allowNull: false },
    },
    {
      tableName: 'key_backups',
      indexes: [
        { fields: ['user_id'] },
        // One backup slot per user and device key; re-uploading replaces it.
        { unique: true, fields: ['user_id', 'key_id'] },
      ],
    }
  );

  KeyBackup.associate = (models) => {
    KeyBackup.belongsTo(models.User, {
      foreignKey: 'userId',
      as: 'user',
      onDelete: 'CASCADE',
    });
  };

  return KeyBackup;
};
