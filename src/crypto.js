/**
 * Crypto Module — AES-256-GCM + PBKDF2 + Braille Encoding
 * 
 * Maps raw ciphertext bytes directly to Braille Unicode block (U+2800–U+28FF)
 * for maximum density (1 byte = 1 Braille char), avoiding the base64 bloat.
 */

const crypto = require('crypto');

const BRAILLE_BASE = 0x2800; // Unicode Braille Patterns block start
const SALT_LENGTH = 16;
const IV_LENGTH = 12;       // 96-bit IV for AES-GCM
const TAG_LENGTH = 16;      // 128-bit auth tag
const KEY_LENGTH = 32;      // 256-bit key

// Default prefix that marks a message as encrypted
const DEFAULT_PREFIX = '⠓⠑';

/**
 * Derive a 256-bit key from a passphrase using PBKDF2
 */
function deriveKey(passphrase, salt, iterations = 600000) {
    return crypto.pbkdf2Sync(passphrase, salt, iterations, KEY_LENGTH, 'sha512');
}

/**
 * Encode raw bytes to Braille Unicode characters
 * Maps each byte (0-255) to U+2800 through U+28FF
 */
function bytesToBraille(buffer) {
    let result = '';
    for (let i = 0; i < buffer.length; i++) {
        result += String.fromCodePoint(BRAILLE_BASE + buffer[i]);
    }
    return result;
}

/**
 * Decode Braille Unicode characters back to raw bytes
 */
function brailleToBytes(brailleStr) {
    const bytes = [];
    for (const char of brailleStr) {
        const code = char.codePointAt(0);
        if (code < BRAILLE_BASE || code > BRAILLE_BASE + 255) {
            throw new Error(`Invalid Braille character: ${char}`);
        }
        bytes.push(code - BRAILLE_BASE);
    }
    return Buffer.from(bytes);
}

/**
 * Encrypt a plaintext message
 * 
 * Output format (all Braille-encoded):
 *   PREFIX + SALT(16) + IV(12) + CIPHERTEXT(N) + TAG(16)
 * 
 * @param {string} plaintext - The message to encrypt
 * @param {string} passphrase - Shared secret passphrase
 * @param {number} iterations - PBKDF2 iteration count
 * @param {string} prefix - Braille prefix marker
 * @returns {string} Braille-encoded encrypted message
 */
function encrypt(plaintext, passphrase, iterations = 600000, prefix = DEFAULT_PREFIX) {
    const salt = crypto.randomBytes(SALT_LENGTH);
    const key = deriveKey(passphrase, salt, iterations);
    const iv = crypto.randomBytes(IV_LENGTH);

    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([
        cipher.update(plaintext, 'utf8'),
        cipher.final()
    ]);
    const tag = cipher.getAuthTag();

    // Combine: salt + iv + ciphertext + tag
    const combined = Buffer.concat([salt, iv, encrypted, tag]);

    return prefix + bytesToBraille(combined);
}

/**
 * Decrypt a Braille-encoded encrypted message
 * 
 * @param {string} brailleMessage - The full Braille message (with prefix)
 * @param {string} passphrase - Shared secret passphrase
 * @param {number} iterations - PBKDF2 iteration count
 * @param {string} prefix - Braille prefix marker
 * @returns {string|null} Decrypted plaintext, or null if decryption fails
 */
function decrypt(brailleMessage, passphrase, iterations = 600000, prefix = DEFAULT_PREFIX) {
    try {
        // Strip prefix
        if (!brailleMessage.startsWith(prefix)) return null;
        const payload = brailleMessage.slice(prefix.length);

        const combined = brailleToBytes(payload);

        // Extract components
        const salt = combined.slice(0, SALT_LENGTH);
        const iv = combined.slice(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
        const tag = combined.slice(combined.length - TAG_LENGTH);
        const ciphertext = combined.slice(SALT_LENGTH + IV_LENGTH, combined.length - TAG_LENGTH);

        const key = deriveKey(passphrase, salt, iterations);

        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);

        const decrypted = Buffer.concat([
            decipher.update(ciphertext),
            decipher.final()
        ]);

        return decrypted.toString('utf8');
    } catch (err) {
        // Decryption failed — wrong key, corrupted data, or not an encrypted message
        return null;
    }
}

/**
 * Check if a message looks like it's encrypted with our format
 */
function isEncrypted(message, prefix = DEFAULT_PREFIX) {
    if (!message.startsWith(prefix)) return false;
    const payload = message.slice(prefix.length);
    // Check that remaining chars are all in the Braille block
    for (const char of payload) {
        const code = char.codePointAt(0);
        if (code < BRAILLE_BASE || code > BRAILLE_BASE + 255) return false;
    }
    // Minimum length: salt(16) + iv(12) + at least 1 byte ciphertext + tag(16) = 45 Braille chars
    return payload.length >= 45;
}

/**
 * Estimate if a plaintext message will fit within Discord's 2000-char limit after encryption
 */
function willFit(plaintext, prefix = DEFAULT_PREFIX) {
    // Overhead: prefix + salt(16) + iv(12) + tag(16) = prefix.length + 44 Braille chars
    // Ciphertext length ≈ plaintext byte length (AES block-stream)
    const overhead = prefix.length + SALT_LENGTH + IV_LENGTH + TAG_LENGTH;
    const estimatedLength = overhead + Buffer.byteLength(plaintext, 'utf8');
    return estimatedLength <= 2000;
}

module.exports = {
    encrypt,
    decrypt,
    isEncrypted,
    willFit,
    bytesToBraille,
    brailleToBytes,
    deriveKey,
    DEFAULT_PREFIX
};
