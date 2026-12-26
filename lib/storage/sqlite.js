const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

class SqliteStorage {
    constructor(filename = path.resolve(process.cwd(), require('../../settings').databasePath || path.join('data', 'bot.sqlite'))) {
        fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
        this.db = new Database(filename);
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('foreign_keys = ON');
        this.db.pragma('busy_timeout = 5000');
        this.initialize();
    }

    initialize() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS telegram_users (
                telegram_id TEXT PRIMARY KEY,
                username TEXT,
                first_name TEXT,
                is_banned INTEGER NOT NULL DEFAULT 0,
                consent_version TEXT,
                consent_at INTEGER,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS wa_sessions (
                id TEXT PRIMARY KEY,
                owner_telegram_id TEXT NOT NULL REFERENCES telegram_users(telegram_id) ON DELETE CASCADE,
                phone_number TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL DEFAULT 'pairing',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS wa_auth_creds (
                session_id TEXT PRIMARY KEY REFERENCES wa_sessions(id) ON DELETE CASCADE,
                creds_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS wa_auth_keys (
                session_id TEXT NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
                category TEXT NOT NULL,
                key_id TEXT NOT NULL,
                value_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (session_id, category, key_id)
            );

            CREATE TABLE IF NOT EXISTS session_settings (
                session_id TEXT PRIMARY KEY REFERENCES wa_sessions(id) ON DELETE CASCADE,
                auto_view_status INTEGER NOT NULL DEFAULT 1,
                auto_like_status INTEGER NOT NULL DEFAULT 1,
                auto_forward_status INTEGER NOT NULL DEFAULT 0,
                status_forward_number TEXT NOT NULL DEFAULT '',
                always_online INTEGER NOT NULL DEFAULT 0,
                anti_delete INTEGER NOT NULL DEFAULT 0,
                self_dm_opt_in INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS pairing_attempts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                telegram_id TEXT NOT NULL REFERENCES telegram_users(telegram_id) ON DELETE CASCADE,
                attempted_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS storage_migrations (
                name TEXT PRIMARY KEY,
                completed_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS broadcast_jobs (
                id TEXT PRIMARY KEY,
                admin_telegram_id TEXT NOT NULL,
                target TEXT NOT NULL,
                body_text TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'preview',
                report_json TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS pairing_attempts_user_time
                ON pairing_attempts(telegram_id, attempted_at);
        `);

        const settingsColumns = new Set(this.db.pragma('table_info(session_settings)').map((column) => column.name));
        if (!settingsColumns.has('auto_forward_status')) {
            this.db.exec('ALTER TABLE session_settings ADD COLUMN auto_forward_status INTEGER NOT NULL DEFAULT 0');
        }
        if (!settingsColumns.has('status_forward_number')) {
            this.db.exec("ALTER TABLE session_settings ADD COLUMN status_forward_number TEXT NOT NULL DEFAULT ''");
        }

        const autoStatusMigration = 'enable_auto_status_defaults_v1';
        const hasAutoStatusMigration = this.db.prepare('SELECT 1 FROM storage_migrations WHERE name = ?')
            .get(autoStatusMigration);
        if (!hasAutoStatusMigration) {
            const migrateAutoStatusDefaults = this.db.transaction(() => {
                this.db.prepare(`
                    UPDATE session_settings
                    SET auto_view_status = 1, auto_like_status = 1
                `).run();
                this.db.prepare('INSERT INTO storage_migrations (name, completed_at) VALUES (?, ?)')
                    .run(autoStatusMigration, Date.now());
            });
            migrateAutoStatusDefaults();
        }
    }

    upsertTelegramUser({ telegramId, username = null, firstName = null }) {
        const now = Date.now();
        this.db.prepare(`
            INSERT INTO telegram_users (telegram_id, username, first_name, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(telegram_id) DO UPDATE SET username = excluded.username,
                first_name = excluded.first_name
        `).run(String(telegramId), username, firstName, now);
        return this.getTelegramUser(telegramId);
    }

    getTelegramUser(telegramId) {
        return this.db.prepare('SELECT * FROM telegram_users WHERE telegram_id = ?').get(String(telegramId)) || null;
    }

    listTelegramUserIds() {
        return this.db.prepare('SELECT telegram_id FROM telegram_users WHERE is_banned = 0 ORDER BY created_at')
            .all().map((row) => row.telegram_id);
    }

    setTelegramUserBanned(telegramId, banned) {
        return this.db.prepare('UPDATE telegram_users SET is_banned = ? WHERE telegram_id = ?')
            .run(banned ? 1 : 0, String(telegramId)).changes > 0;
    }

    countTelegramUsers() {
        return this.db.prepare('SELECT COUNT(*) AS count FROM telegram_users').get().count;
    }

    setConsent(telegramId, version) {
        return this.db.prepare(`
            UPDATE telegram_users SET consent_version = ?, consent_at = ? WHERE telegram_id = ?
        `).run(String(version), Date.now(), String(telegramId)).changes > 0;
    }

    canStartPairing(telegramId, { limit = 3, windowMs = 60 * 60 * 1000 } = {}) {
        const userId = String(telegramId);
        const now = Date.now();
        const check = this.db.transaction(() => {
            this.db.prepare('DELETE FROM pairing_attempts WHERE attempted_at < ?').run(now - windowMs);
            const count = this.db.prepare(`
                SELECT COUNT(*) AS count FROM pairing_attempts
                WHERE telegram_id = ? AND attempted_at >= ?
            `).get(userId, now - windowMs).count;
            if (count >= limit) return false;
            this.db.prepare('INSERT INTO pairing_attempts (telegram_id, attempted_at) VALUES (?, ?)').run(userId, now);
            return true;
        });
        return check();
    }

    createSession({ id, ownerTelegramId, phoneNumber, status = 'pairing' }) {
        const now = Date.now();
        const insert = this.db.transaction(() => {
            this.db.prepare(`
                INSERT INTO wa_sessions (id, owner_telegram_id, phone_number, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
            `).run(String(id), String(ownerTelegramId), String(phoneNumber), status, now, now);
            this.db.prepare(`
                INSERT INTO session_settings (session_id, auto_view_status, auto_like_status)
                VALUES (?, 1, 1)
            `).run(String(id));
        });
        insert();
        return this.getSession(id);
    }

    getSession(id) {
        return this.db.prepare('SELECT * FROM wa_sessions WHERE id = ?').get(String(id)) || null;
    }

    getSessionByOwner(telegramId) {
        return this.db.prepare(`
            SELECT * FROM wa_sessions WHERE owner_telegram_id = ? ORDER BY created_at DESC LIMIT 1
        `).get(String(telegramId)) || null;
    }

    getSessionsByOwner(telegramId) {
        return this.db.prepare(`
            SELECT * FROM wa_sessions WHERE owner_telegram_id = ? ORDER BY created_at DESC
        `).all(String(telegramId));
    }

    getSessionByPhoneNumber(phoneNumber) {
        return this.db.prepare('SELECT * FROM wa_sessions WHERE phone_number = ?').get(String(phoneNumber)) || null;
    }

    getSessionCountForOwner(telegramId) {
        return this.db.prepare('SELECT COUNT(*) AS count FROM wa_sessions WHERE owner_telegram_id = ?')
            .get(String(telegramId)).count;
    }

    getSessionSettings(sessionId) {
        return this.db.prepare('SELECT * FROM session_settings WHERE session_id = ?').get(String(sessionId)) || null;
    }

    updateSessionSettings(sessionId, updates) {
        const allowed = new Set([
            'auto_view_status',
            'auto_like_status',
            'auto_forward_status',
            'always_online',
            'anti_delete',
            'self_dm_opt_in',
        ]);
        const entries = Object.entries(updates || {}).filter(([key, value]) =>
            (allowed.has(key) && typeof value === 'boolean') ||
            (key === 'status_forward_number' && typeof value === 'string')
        );
        if (!entries.length) return false;

        const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
        const values = entries.map(([key, value]) => key === 'status_forward_number' ? value : value ? 1 : 0);
        return this.db.prepare(`UPDATE session_settings SET ${assignments} WHERE session_id = ?`)
            .run(...values, String(sessionId)).changes > 0;
    }

    listSessions() {
        return this.db.prepare('SELECT * FROM wa_sessions ORDER BY created_at').all();
    }

    listOptedInSelfMessageSessions() {
        return this.db.prepare(`
            SELECT s.* FROM wa_sessions s
            INNER JOIN session_settings x ON x.session_id = s.id
            WHERE s.status = 'connected' AND x.self_dm_opt_in = 1
            ORDER BY s.created_at
        `).all();
    }

    createBroadcastJob({ id, adminTelegramId, target, bodyText }) {
        const now = Date.now();
        this.db.prepare(`
            INSERT INTO broadcast_jobs (id, admin_telegram_id, target, body_text, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(String(id), String(adminTelegramId), String(target), String(bodyText), now, now);
        return this.getBroadcastJob(id);
    }

    getBroadcastJob(id) {
        return this.db.prepare('SELECT * FROM broadcast_jobs WHERE id = ?').get(String(id)) || null;
    }

    listQueuedBroadcastJobs() {
        return this.db.prepare("SELECT * FROM broadcast_jobs WHERE status = 'queued' ORDER BY created_at")
            .all();
    }

    updateBroadcastJob(id, status, report = null) {
        return this.db.prepare(`
            UPDATE broadcast_jobs SET status = ?, report_json = ?, updated_at = ? WHERE id = ?
        `).run(String(status), report ? JSON.stringify(report) : null, Date.now(), String(id)).changes > 0;
    }

    setSessionStatus(id, status) {
        return this.db.prepare('UPDATE wa_sessions SET status = ?, updated_at = ? WHERE id = ?')
            .run(status, Date.now(), String(id)).changes > 0;
    }

    getCredsJson(sessionId) {
        return this.db.prepare('SELECT creds_json FROM wa_auth_creds WHERE session_id = ?')
            .get(String(sessionId))?.creds_json || null;
    }

    hasAuthState(sessionId) {
        return Boolean(this.db.prepare(`
            SELECT 1 FROM wa_auth_creds WHERE session_id = ?
            UNION ALL
            SELECT 1 FROM wa_auth_keys WHERE session_id = ?
            LIMIT 1
        `).get(String(sessionId), String(sessionId)));
    }

    saveCredsJson(sessionId, credsJson) {
        this.db.prepare(`
            INSERT INTO wa_auth_creds (session_id, creds_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET creds_json = excluded.creds_json,
                updated_at = excluded.updated_at
        `).run(String(sessionId), credsJson, Date.now());
    }

    getAuthKeyJson(sessionId, category, keyId) {
        return this.db.prepare(`
            SELECT value_json FROM wa_auth_keys WHERE session_id = ? AND category = ? AND key_id = ?
        `).get(String(sessionId), String(category), String(keyId))?.value_json || null;
    }

    saveAuthKeys(sessionId, updates) {
        const remove = this.db.prepare(`
            DELETE FROM wa_auth_keys WHERE session_id = ? AND category = ? AND key_id = ?
        `);
        const save = this.db.prepare(`
            INSERT INTO wa_auth_keys (session_id, category, key_id, value_json, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(session_id, category, key_id) DO UPDATE SET value_json = excluded.value_json,
                updated_at = excluded.updated_at
        `);
        const apply = this.db.transaction(() => {
            for (const [category, entries] of Object.entries(updates || {})) {
                for (const [keyId, valueJson] of Object.entries(entries || {})) {
                    if (valueJson === null) remove.run(String(sessionId), category, keyId);
                    else save.run(String(sessionId), category, keyId, valueJson, Date.now());
                }
            }
        });
        apply();
    }

    clearAuthState(sessionId) {
        const clear = this.db.transaction(() => {
            this.db.prepare('DELETE FROM wa_auth_creds WHERE session_id = ?').run(String(sessionId));
            this.db.prepare('DELETE FROM wa_auth_keys WHERE session_id = ?').run(String(sessionId));
        });
        clear();
    }

    hasMigration(name) {
        return !!this.db.prepare('SELECT 1 FROM storage_migrations WHERE name = ?').get(String(name));
    }

    markMigrationComplete(name) {
        this.db.prepare('INSERT OR IGNORE INTO storage_migrations (name, completed_at) VALUES (?, ?)')
            .run(String(name), Date.now());
    }

    deleteSession(id) {
        return this.db.prepare('DELETE FROM wa_sessions WHERE id = ?').run(String(id)).changes > 0;
    }

    close() {
        if (this.db.open) this.db.close();
    }
}

module.exports = SqliteStorage;