const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');
const settings = require('../../settings');

let cachedEncryptionKey = null;

function getEncryptionKey({ createIfMissing = true } = {}) {
    if (cachedEncryptionKey) return cachedEncryptionKey;

    let rawKey = settings.authEncryptionKey || '';
    const keyPath = path.join(process.cwd(), 'data', 'auth-encryption.key');
    if (!rawKey) {
        fs.mkdirSync(path.dirname(keyPath), { recursive: true });
        if (!fs.existsSync(keyPath) && !createIfMissing) {
            const error = new Error('Auth encryption key file is missing; restore data/auth-encryption.key from backup.');
            error.code = 'AUTH_KEY_MISSING';
            throw error;
        }
        if (!fs.existsSync(keyPath)) {
            try {
                fs.writeFileSync(keyPath, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
            } catch (error) {
                if (error?.code !== 'EEXIST') throw error;
            }
        }
        rawKey = fs.readFileSync(keyPath, 'utf8').trim();
    }

    if (!/^[a-f0-9]{64}$/i.test(rawKey)) {
        const error = new Error('Auth encryption key must contain exactly 64 hexadecimal characters.');
        error.code = 'AUTH_KEY_INVALID';
        throw error;
    }
    cachedEncryptionKey = Buffer.from(rawKey, 'hex');
    return cachedEncryptionKey;
}

function serialize(value) {
    return JSON.stringify(value, BufferJSON.replacer);
}

function deserialize(value) {
    return JSON.parse(value, BufferJSON.reviver);
}

function encrypt(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

function decrypt(value) {
    const [version, ivHex, tagHex, ciphertextHex] = String(value).split(':');
    if (version !== 'v1' || !ivHex || !tagHex || !ciphertextHex) {
        throw new Error('Unsupported encrypted auth state format.');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([
        decipher.update(Buffer.from(ciphertextHex, 'hex')),
        decipher.final(),
    ]).toString('utf8');
}

function importLegacyAuthState(storage, sessionId, creds, keys) {
    storage.saveCredsJson(sessionId, encrypt(serialize(creds)));
    const updates = {};
    for (const [category, entries] of Object.entries(keys || {})) {
        updates[category] = {};
        for (const [id, value] of Object.entries(entries || {})) {
            updates[category][id] = encrypt(serialize(value));
        }
    }
    storage.saveAuthKeys(sessionId, updates);
}

function useDatabaseAuthState(storage, sessionId) {
    const hasStoredAuthState = storage.hasAuthState(sessionId);
    getEncryptionKey({ createIfMissing: !hasStoredAuthState });
    const credsJson = storage.getCredsJson(sessionId);
    const creds = credsJson ? deserialize(decrypt(credsJson)) : initAuthCreds();

    const keys = {
        get: async (category, ids) => {
            const result = {};
            for (const id of ids) {
                const value = storage.getAuthKeyJson(sessionId, category, id);
                if (value !== null) result[id] = deserialize(decrypt(value));
            }
            return result;
        },
        set: async (data) => {
            const updates = {};
            for (const [category, entries] of Object.entries(data || {})) {
                updates[category] = {};
                for (const [id, value] of Object.entries(entries || {})) {
                    updates[category][id] = value === null ? null : encrypt(serialize(value));
                }
            }
            storage.saveAuthKeys(sessionId, updates);
        },
    };

    return {
        state: { creds, keys },
        saveCreds: async () => storage.saveCredsJson(sessionId, encrypt(serialize(creds))),
    };
}

module.exports = { useDatabaseAuthState, importLegacyAuthState };