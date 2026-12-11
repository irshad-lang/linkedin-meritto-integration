const crypto = require('node:crypto');
const config = require('../config/env');

function keyFromConfig() {
  const key = Buffer.from(config.linkedin.tokenEncryptionKey, 'base64');
  if (key.length !== 32) {
    throw new Error('LINKEDIN_ACCESS_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }
  return key;
}

function assertEncryptionKey() {
  keyFromConfig();
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFromConfig(), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, ciphertext].map((part) => part.toString('base64')).join('.');
}

function decrypt(value) {
  const parts = value.split('.');
  if (parts.length !== 3) throw new Error('Encrypted token has an invalid format');
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, 'base64'));
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Encrypted token has invalid data');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFromConfig(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

module.exports = { assertEncryptionKey, encrypt, decrypt };
