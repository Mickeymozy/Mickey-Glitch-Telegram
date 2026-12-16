const fs = require('fs');
const path = require('path');
const { BufferJSON } = require('@whiskeysockets/baileys');
const { importLegacyAuthState } = require('./db-auth-state');

const KEY_CATEGORIES = [
    'app-state-sync-version',
    'app-state-sync-key',
    'sender-key',
    'pre-key',
    'session',
    'lid-mapping',
    'device-list',
    'tctoken',
];

function migrateLegacyAuthState(storage, { sessionDir, telegramId }) {
    const legacyCredsPath = path.join(sessionDir, 'creds.json');
    if (storage.hasMigration('legacy-file-auth-v1') || !fs.existsSync(legacyCredsPath) || storage.getSession('primary')) return false;
    if (!telegramId) throw new Error('Set settings.telegram.ownerId before migrating the existing WhatsApp session.');

    const creds = JSON.parse(fs.readFileSync(legacyCredsPath, 'utf8'), BufferJSON.reviver);
    const phoneNumber = String(creds?.me?.id || '').split(':')[0].replace(/\D/g, '');
    if (!phoneNumber) throw new Error('The existing WhatsApp session has no registered phone number to migrate.');

    const keys = {};
    for (const entry of fs.readdirSync(sessionDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'creds.json') continue;
        const stem = entry.name.slice(0, -5);
        const category = KEY_CATEGORIES.find((candidate) => stem.startsWith(`${candidate}-`));
        if (!category) continue;
        const id = stem.slice(category.length + 1);
        if (!id) continue;
        try {
            keys[category] ||= {};
            keys[category][id] = JSON.parse(fs.readFileSync(path.join(sessionDir, entry.name), 'utf8'), BufferJSON.reviver);
        } catch {
            throw new Error('An existing WhatsApp auth key could not be read; migration was stopped without changing legacy files.');
        }
    }

    storage.upsertTelegramUser({ telegramId: String(telegramId) });
    storage.createSession({
        id: 'primary',
        ownerTelegramId: String(telegramId),
        phoneNumber,
        status: 'restoring',
    });
    try {
        importLegacyAuthState(storage, 'primary', creds, keys);
        storage.markMigrationComplete('legacy-file-auth-v1');
    } catch (error) {
        storage.deleteSession('primary');
        throw error;
    }
    return true;
}

module.exports = { migrateLegacyAuthState };