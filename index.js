/**
 * MICKEY GLITCH - A WhatsApp Bot
 * CUSTOM PAIRING - Uses Custom 8-digit code (MICKDADY)
 * MODERNISED CONSOLE UI & GITHUB IMAGE CONNECTION
 */

require("./settings");
const { assertValidBotName } = require('./lib/botGuard');
assertValidBotName();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chalk = require('chalk');
const pino = require("pino");
const NodeCache = require("node-cache");
const readline = require("readline");
const { 
    default: makeWASocket, 
    DisconnectReason, 
    fetchLatestBaileysVersion, 
    makeCacheableSignalKeyStore, 
    delay 
} = require("@whiskeysockets/baileys");

const { handleMessages, handleGroupParticipantUpdate, handleStatus } = require("./main");
const { handleAnticall } = require("./commands/anticall");
const { getButtonId, isButtonResponse, autoDetectButtonCommand, isCommandId } = require("./lib/buttonLoader");
const store = require("./lib/lightweight_store");
const settings = require("./settings");
const MickeyHelper = require("./lib/Mickey");
const storage = require('./lib/storage');
const { useDatabaseAuthState } = require('./lib/whatsapp/db-auth-state');
const { migrateLegacyAuthState } = require('./lib/whatsapp/legacy-auth-migration');

// Try to load telegram module
let startTelegramBot = null;
let telegramNotify = async () => false;
try {
    const telegramModule = require("./glitch/telegram-bot");
    startTelegramBot = telegramModule.startTelegramBot;
    telegramNotify = telegramModule.notifyTelegram;
} catch (err) {
    console.error('[Telegram Engine] Failed to load Telegram module:', err.message || err);
}

// ────────────────────────────────────────────────
// LOGGER - SILENT FOR CLEAN CONSOLE
// ────────────────────────────────────────────────
const pinoLogger = pino({ level: 'silent' });
const originalConsoleLog = console.log.bind(console);
const sensitiveSessionLogPattern = /closing (?:open )?session|sessionentry\s*\{/i;
const isSensitiveSessionDiagnostic = (args) => args.some(value =>
    (typeof value === 'string' && sensitiveSessionLogPattern.test(value)) ||
    (value && typeof value === 'object' &&
        value.registrationId !== undefined &&
        value.currentRatchet &&
        value._chains)
);

for (const method of ['info', 'warn', 'error', 'debug', 'dir']) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
        if (isSensitiveSessionDiagnostic(args)) return;
        original(...args);
    };
}

const consoleTimestamp = () => chalk.hex('#6E7681')(
    new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(new Date())
);
console.log = (...args) => {
    if (isSensitiveSessionDiagnostic(args)) return;
    originalConsoleLog(chalk.hex('#00D4FF')('  ●'), consoleTimestamp(), ...args);
};

// --- Global Settings ---
const _botName = settings.botName || settings.botname || "𝙼𝚒𝚌𝚔𝚎𝚢 𝙶𝚕𝚒𝚝𝚌𝚑™";
global.botname = _botName;
global.botName = _botName;
global.themeemoji = '•';

// ────────────────────────────────────────────────
// PATHS & AUTO CLEANUP
// ────────────────────────────────────────────────
const SESSION_DIR = path.resolve(process.cwd(), 'session');
const TEMP_DIR = path.resolve(process.cwd(), 'tmp');
const CACHE_DIR = path.resolve(process.cwd(), 'cache');
const MEDIA_DIR = path.resolve(process.cwd(), 'media');
const SESSION_KEY_FILE_PATTERN = /^(?:pre-key|session|sender-key|app-state-sync-key|app-state-sync-version|lid-mapping|device-list|tctoken)-.+\.json$/;
const SESSION_TEMP_FILE_PATTERN = /\.(?:tmp|temp|bak|old|lock)$/i;
const SESSION_STALE_ARTIFACT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_CORRUPT_FILE_MIN_AGE_MS = 60 * 60 * 1000;

function ensureDirectories() {
    [SESSION_DIR, TEMP_DIR, CACHE_DIR, MEDIA_DIR].forEach(dir => {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    });
}

function cleanSessionFiles() {
    try {
        if (!fs.existsSync(SESSION_DIR)) return;

        const now = Date.now();
        let cleaned = 0;

        for (const entry of fs.readdirSync(SESSION_DIR, { withFileTypes: true })) {
            if (!entry.isFile() || entry.name === 'creds.json' || entry.name.startsWith('creds.json.')) continue;

            const filePath = path.join(SESSION_DIR, entry.name);
            try {
                const age = now - fs.statSync(filePath).mtimeMs;
                let shouldDelete = SESSION_TEMP_FILE_PATTERN.test(entry.name) && age > SESSION_STALE_ARTIFACT_AGE_MS;

                if (!shouldDelete && SESSION_KEY_FILE_PATTERN.test(entry.name) && age > SESSION_CORRUPT_FILE_MIN_AGE_MS) {
                    try {
                        JSON.parse(fs.readFileSync(filePath, 'utf8'));
                    } catch {
                        shouldDelete = true;
                    }
                }

                if (shouldDelete) {
                    fs.unlinkSync(filePath);
                    cleaned++;
                }
            } catch (error) {
                UI.warning(`Could not inspect session file ${entry.name}: ${error.message}`);
            }
        }

        if (cleaned > 0) UI.info(`Removed ${cleaned} stale or corrupted session artifact(s); valid session keys were preserved.`);
    } catch (error) {
        UI.warning(`Session cleanup skipped: ${error.message}`);
    }
}

function autoClean() {
    try {
        let cleaned = 0;
        [TEMP_DIR, CACHE_DIR, MEDIA_DIR].forEach(dir => {
            if (fs.existsSync(dir)) {
                const files = fs.readdirSync(dir);
                files.forEach(file => {
                    const filePath = path.join(dir, file);
                    try {
                        const stats = fs.statSync(filePath);
                        if (Date.now() - stats.mtimeMs > 3600000) {
                            if (stats.isDirectory()) {
                                fs.rmSync(filePath, { recursive: true, force: true });
                            } else {
                                fs.unlinkSync(filePath);
                            }
                            cleaned++;
                        }
                    } catch (e) {}
                });
            }
        });
        if (cleaned > 0) console.log(chalk.cyan(`▓▒░ [CLEANER] auto-purged ${cleaned} temporary cache files.`));
    } catch (err) {}
}

// ────────────────────────────────────────────────
// SESSION MANAGEMENT
// ────────────────────────────────────────────────
function clearSession() {
    try {
        if (fs.existsSync(SESSION_DIR)) {
            UI.warning('Clearing corrupted/expired session files...');
            fs.rmSync(SESSION_DIR, { recursive: true, force: true });
            UI.success('Session directory wiped successfully!');
        }
        ensureDirectories();
        return true;
    } catch (err) {
        UI.error(`Failed to clear session: ${err.message}`);
        return false;
    }
}

// ────────────────────────────────────────────────
// READLINE FOR CONSOLE INPUT
// ────────────────────────────────────────────────
let rl = null;
let isPairing = false;
let pairingAttempts = 0;

function createReadline() {
    if (rl) {
        try { rl.close(); } catch(e) {}
        rl = null;
    }
    rl = readline.createInterface({ 
        input: process.stdin, 
        output: process.stdout 
    });
    return rl;
}

async function askPhoneNumber() {
    return new Promise((resolve) => {
        const readlineInterface = createReadline();
        
        console.log('\n' + chalk.cyan.bold('┌────────────────────────────────────────────────────────┐'));
        console.log(chalk.cyan.bold('│') + chalk.bgCyan.black.bold('              📱 WHATSAPP PAIRING INTERFACE             ') + chalk.cyan.bold('│'));
        console.log(chalk.cyan.bold('└────────────────────────────────────────────────────────┘'));
        console.log(chalk.dim('  Ingiza namba ya simu ya WhatsApp (Mfano: 255612130873)'));
        console.log('');
        
        readlineInterface.question(chalk.cyan.bold('  ⚡ Namba yako ➜ '), (answer) => {
            let num = answer.trim().replace(/[^0-9]/g, '');
            if (!num.startsWith("255")) {
                num = "255" + num;
            }
            UI.success(`Namba imethibitishwa: ${num}`);
            resolve(num);
        });
    });
}

// Initialize store
try {
    store.readFromFile();
} catch (err) {}
setInterval(() => {
    const stores = new Set([store, ...[...whatsappSessions.values()].map((runtime) => runtime.messageStore).filter(Boolean)]);
    for (const messageStore of stores) {
        void messageStore.writeToFile().catch(() => {
            console.error('[Store] Persist failed.');
        });
    }
}, settings.storeWriteInterval || 60000);

// ────────────────────────────────────────────────
// ULTRA-MODERN UI COMPONENTS
// ────────────────────────────────────────────────
const UI = {
    success: (text) => console.log(chalk.bgGreenBright.black.bold(' SUCCESS ') + chalk.greenBright('  ✔ ') + chalk.white(text)),
    error: (text) => console.log(chalk.bgRedBright.black.bold(' ERROR ') + chalk.redBright('  ✖ ') + chalk.white(text)),
    warning: (text) => console.log(chalk.bgYellowBright.black.bold(' WARNING ') + chalk.yellowBright('  ▲ ') + chalk.white(text)),
    info: (text) => console.log(chalk.bgBlueBright.black.bold(' INFO ') + chalk.cyanBright('  ◆ ') + chalk.hex('#C9D1D9')(text)),
    divider: () => console.log(chalk.hex('#30363D')('  ─'.repeat(54))),
    banner: () => {
        console.clear();
        console.log(chalk.magentaBright.bold(`
  ███╗   ███╗██╗ ██████╗██╗  ██╗███████╗██╗   ██╗
  ████╗ ████║██║██╔════╝██║ ██╔╝██╔════╝╚██╗ ██╔╝
  ██╔████╔██║██║██║     █████╔╝ █████╗   ╚████╔╝ 
  ██║╚██╔╝██║██║██║     ██╔═██╗ ██╔══╝    ╚██╔╝  
  ██║ ╚═╝ ██║██║╚██████╗██║  ██╗███████╗   ██║   
  ╚═╝     ╚═╝╚═╝ ╚═════╝╚═╝  ╚═╝╚══════╝   ╚═╝   `));
        console.log(chalk.hex('#FF4FD8')('  GLITCH ') + chalk.hex('#00D4FF').bold('BOT CORE') + chalk.hex('#6E7681')('  •  SYSTEM v3.1  •  LIVE') + '\n');
    }
};

// ────────────────────────────────────────────────
// MAIN BOT FUNCTION
// ────────────────────────────────────────────────
let startupCleanupDone = false;
const whatsappSessions = new Map();

function getSessionRuntime(sessionId) {
    if (!whatsappSessions.has(sessionId)) {
        whatsappSessions.set(sessionId, {
            sock: null,
            isRunning: false,
            reconnectAttempts: 0,
            pairingExpiryTimer: null,
            isPairing: false,
            isManualLogout: false,
        });
    }
    return whatsappSessions.get(sessionId);
}

async function requestPairingCode(sock, pairingRequest) {
    const customCode = String(settings.telegram?.pairCode || 'MICKDADY').trim().toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(customCode)) {
        const error = new Error('Configured custom pairing code must be exactly 8 letters or digits.');
        error.code = 'PAIR_CODE_INVALID';
        throw error;
    }
    const code = await sock.requestPairingCode(pairingRequest.phoneNumber, customCode);
    storage.setSessionStatus(pairingRequest.sessionId, 'pairing');
    await pairingRequest.sendCode(code);

    const runtime = getSessionRuntime(pairingRequest.sessionId);
    if (runtime.pairingExpiryTimer) clearTimeout(runtime.pairingExpiryTimer);
    runtime.pairingExpiryTimer = setTimeout(() => {
        if (sock.user?.id) return;
        storage.setSessionStatus(pairingRequest.sessionId, 'pairing_expired');
        void telegramNotify(pairingRequest.telegramId, 'Pairing code expired. Start a new request with /pair <number>.');
    }, 2 * 60 * 1000);
    runtime.pairingExpiryTimer.unref?.();
}

async function startMickeyBot(pairingRequest = null) {
    const sessionId = pairingRequest?.sessionId || 'primary';
    const runtime = getSessionRuntime(sessionId);
    if (runtime.sock) {
        if (pairingRequest?.phoneNumber) await requestPairingCode(runtime.sock, pairingRequest);
        return runtime.sock;
    }

    try {
        ensureDirectories();
        if (!startupCleanupDone) {
            cleanSessionFiles();
            autoClean();
            startupCleanupDone = true;
        }
        
        UI.banner();

        const { version } = await fetchLatestBaileysVersion();
        console.log(chalk.bgHex('#161B22').hex('#00D4FF').bold(' CORE ') + chalk.hex('#00D4FF')('  Engine'), chalk.greenBright(`Baileys v${version.join('.')}`));

        const sessionRecord = storage.getSession(sessionId);
        if (!sessionRecord) return null;
        const messageStore = store.forSession(sessionId);
        runtime.messageStore = messageStore;
        const sessionSettings = storage.getSessionSettings(sessionId);
        const { state, saveCreds } = useDatabaseAuthState(storage, sessionId);
        
        const hasSession = state.creds?.registered === true;
        console.log(chalk.bgHex('#161B22').hex('#7D5FFF').bold(' AUTH ') + chalk.hex('#7D5FFF')('  Security'), hasSession ? chalk.greenBright('Session Loaded ✓') : chalk.yellowBright('Waiting for authentication'));

        const msgRetryCounterCache = new NodeCache();

        const Mickey = makeWASocket({
            version,
            logger: pinoLogger,
            printQRInTerminal: false,
            browser: ["Ubuntu", "Chrome", "120.0.0.0"],
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }).child({ level: 'silent' }))
            },
            markOnlineOnConnect: sessionSettings ? Boolean(sessionSettings.always_online) : true,
            syncFullHistory: false,
            generateHighQualityLinkPreview: true,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
            patchMessageBeforeSending: (message) => {
                const requiresPatch = !!(message.buttonsMessage || message.templateMessage || message.listMessage);
                if (requiresPatch) {
                    message = {
                        viewOnceMessage: {
                            message: {
                                messageContextInfo: {
                                    deviceListMetadataVersion: 2,
                                    deviceListMetadata: {},
                                },
                                ...message,
                            },
                        },
                    };
                }
                return message;
            },
            getMessage: async (key) => {
                if (!key || !key.id) return undefined;
                const jid = key.remoteJid || key.participant || key.sender || '';
                const msg = await messageStore.loadMessage(jid, key.id);
                return msg?.message || undefined;
            },
            msgRetryCounterCache
        });

        runtime.sock = Mickey;
        Mickey.sessionId = sessionId;
        Mickey.ev.on("creds.update", saveCreds);
        messageStore.bind(Mickey.ev);

        // --- Message Handler with Decrypt Error Recovery ---
        Mickey.ev.on("messages.upsert", chatUpdate => {
            const messages = Array.isArray(chatUpdate?.messages) ? chatUpdate.messages : [];
            for (const mek of messages) {
                const messageUpdate = { ...chatUpdate, messages: [mek] };
                void (async () => {
                    try {
                        if (!mek?.message) return;

                        if (isButtonResponse && isButtonResponse(mek)) {
                            const buttonId = getButtonId && getButtonId(mek);
                            if (buttonId && isCommandId && isCommandId(buttonId)) {
                                const command = autoDetectButtonCommand && autoDetectButtonCommand(mek);
                                if (command) {
                                    mek.message.conversation = command;
                                    mek.message.extendedTextMessage = null;
                                    await handleMessages(Mickey, messageUpdate, true);
                                    return;
                                }
                            }
                        }

                        if (mek.key?.remoteJid === "status@broadcast") {
                            if (handleStatus) await handleStatus(Mickey, messageUpdate, storage.getSessionSettings(sessionId));
                            return;
                        }

                        if (handleMessages) await handleMessages(Mickey, messageUpdate, true);
                    } catch (err) {
                        if (err.message?.includes('decrypt') || err.message?.includes('session')) {
                            console.log(chalk.dim(`  [Session] Decrypt error (normal): ${err.message?.substring(0, 50)}`));
                        } else if (err.message) {
                            console.log(chalk.yellow(`  [Message Handler] ${err.message?.substring(0, 60)}...`));
                        }
                    }
                })();
            }
        });

        // --- Call Handler with Error Recovery ---
        Mickey.ev.on("call", async (callData) => {
            try {
                if (handleAnticall) await handleAnticall(Mickey, { call: callData });
            } catch (err) {
                console.log(chalk.dim(`  [Call Handler] Error: ${err.message?.substring(0, 40)}`));
            }
        });

        // --- Group Participant Handler with Error Recovery ---
        Mickey.ev.on("group-participants.update", async (update) => {
            try {
                if (handleGroupParticipantUpdate) await handleGroupParticipantUpdate(Mickey, update);
            } catch (err) {
                console.log(chalk.dim(`  [Group Update] Error: ${err.message?.substring(0, 40)}`));
            }
        });

        // --- Error Event Handler ---
        Mickey.ev.on("error", (err) => {
            if (err.message?.includes('decrypt') || err.message?.includes('no session')) {
                console.log(chalk.dim(`  [Session Error] ${err.message?.substring(0, 50)}... (non-critical)`));
            } else {
                console.log(chalk.yellow(`  [Error] ${err.message}`));
            }
        });

        // --- Connection Handler ---
        Mickey.ev.on("connection.update", async (update) => {
            const { connection, lastDisconnect } = update;

            if (connection === "open") {
                runtime.isRunning = true;
                runtime.reconnectAttempts = 0;
                runtime.isPairing = false;
                if (runtime.pairingExpiryTimer) clearTimeout(runtime.pairingExpiryTimer);
                storage.setSessionStatus(sessionId, 'connected');
                const linkedSession = storage.getSession(sessionId);
                if (storage.getSessionSettings(sessionId)?.always_online) {
                    void Mickey.sendPresenceUpdate('available').catch(() => {});
                }
                if (linkedSession?.owner_telegram_id) {
                    void telegramNotify(linkedSession.owner_telegram_id, 'Your WhatsApp session is connected.');
                }
                
                console.log('\n' + chalk.bgGreenBright.black.bold('  CORE ONLINE  ') + chalk.greenBright('  System synchronized with WhatsApp.\n'));

                const myNumber = Mickey.user.id.split(':')[0] + "@s.whatsapp.net";
                const ramUsage = (process.memoryUsage().rss / 1024 / 1024).toFixed(2);
                
                console.log(chalk.bgHex('#161B22').hex('#00D4FF').bold(' BOT METRICS '));
                console.log(chalk.hex('#30363D')('  ├─ ') + chalk.hex('#C9D1D9')('User') + chalk.hex('#30363D')(' ─── ' ) + chalk.greenBright(Mickey.user.id.split(':')[0]));
                console.log(chalk.hex('#30363D')('  ├─ ') + chalk.hex('#C9D1D9')('Memory') + chalk.hex('#30363D')(' ─ ' ) + chalk.yellowBright(`${ramUsage} MB`));
                console.log(chalk.hex('#30363D')('  └─ ') + chalk.hex('#C9D1D9')('State') + chalk.hex('#30363D')(' ─── ' ) + chalk.greenBright('LIVE'));
                UI.divider();

                // Connection notification and auto-join handled by helper
                try {
                    await MickeyHelper.handleConnection(Mickey, UI);
                } catch (e) {
                    UI.warning('Connection helper failed: ' + (e.message || e));
                }
                
                if (rl) {
                    try { rl.close(); } catch(e) {}
                    rl = null;
                }
            }

            if (connection === "close") {
                runtime.isRunning = false;
                runtime.sock = null;
                if (runtime.isManualLogout) {
                    runtime.isManualLogout = false;
                    return;
                }
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const linkedSession = storage.getSession(sessionId);

                if (statusCode === DisconnectReason.loggedOut) {
                    storage.clearAuthState(sessionId);
                    storage.setSessionStatus(sessionId, 'logged_out');
                    if (linkedSession?.owner_telegram_id) {
                        void telegramNotify(linkedSession.owner_telegram_id, 'Your WhatsApp session was logged out. Pair again to reconnect.');
                    }
                    return;
                }

                if (statusCode === DisconnectReason.connectionReplaced) {
                    storage.setSessionStatus(sessionId, 'connection_replaced');
                    if (linkedSession?.owner_telegram_id) {
                        void telegramNotify(linkedSession.owner_telegram_id, 'WhatsApp disconnected because this account connected elsewhere.');
                    }
                    return;
                }

                if (statusCode === DisconnectReason.forbidden) {
                    storage.setSessionStatus(sessionId, 'forbidden');
                    if (linkedSession?.owner_telegram_id) {
                        void telegramNotify(linkedSession.owner_telegram_id, 'WhatsApp refused this connection. Check the linked device and try again later.');
                    }
                    return;
                }

                if (!state.creds?.registered) {
                    storage.setSessionStatus(sessionId, 'pairing_expired');
                    if (linkedSession?.owner_telegram_id) {
                        void telegramNotify(linkedSession.owner_telegram_id, 'Pairing did not complete. Use /pair again to request a fresh code.');
                    }
                    return;
                }

                const isRestartRequired = statusCode === DisconnectReason.restartRequired;
                storage.setSessionStatus(sessionId, isRestartRequired ? 'restarting' : 'disconnected');
                if (!isRestartRequired && linkedSession?.owner_telegram_id) {
                    void telegramNotify(linkedSession.owner_telegram_id, 'Your WhatsApp session disconnected. Reconnecting automatically.');
                }

                if (runtime.reconnectAttempts < 10) {
                    const delayTime = Math.min(1000 * (2 ** runtime.reconnectAttempts), 60000);
                    runtime.reconnectAttempts++;
                    await delay(delayTime);
                    return startMickeyBot({ sessionId });
                } else {
                    storage.setSessionStatus(sessionId, 'reconnect_failed');
                    if (linkedSession?.owner_telegram_id) {
                        void telegramNotify(linkedSession.owner_telegram_id, 'Automatic reconnect stopped after repeated failures. Restart the session when ready.');
                    }
                }
            }
        });

        // ────────────────────────────────────────────────
        // PAIRING - INJECTING CUSTOM CODE "MICKDADY"
        // ────────────────────────────────────────────────
        if (!hasSession && pairingRequest?.phoneNumber && !runtime.isPairing) {
            runtime.isPairing = true;
            try {
                await delay(3000);
                await requestPairingCode(Mickey, pairingRequest);
                const keepAliveInterval = setInterval(() => {
                    if (runtime.isRunning && typeof Mickey.sendPresenceUpdate === 'function') {
                        void Mickey.sendPresenceUpdate('available').catch(() => {});
                        clearInterval(keepAliveInterval);
                    }
                }, 5000);
                
            } catch (err) {
                runtime.isPairing = false;
                storage.setSessionStatus(sessionId, 'pairing_failed');
                throw err;
            }
        }

        return Mickey;

    } catch (err) {
        const errorId = err?.code || err?.name || 'UnknownError';
        UI.error(`WhatsApp session could not be started (${errorId}).`);
        runtime.sock = null;
        runtime.isRunning = false;
        if (pairingRequest) throw err;
        await delay(5000);
        return startMickeyBot({ sessionId });
    }
}

// ────────────────────────────────────────────────
// KEEP ALIVE & MONITORING
// ────────────────────────────────────────────────
function startKeepAlive() {
    setInterval(() => {
        let activeSessions = 0;
        for (const runtime of whatsappSessions.values()) {
            if (runtime.sock && runtime.isRunning) {
                activeSessions++;
                    const sessionSettings = storage.getSessionSettings(runtime.sock.sessionId);
                    if (sessionSettings?.always_online && typeof runtime.sock.sendPresenceUpdate === 'function') {
                    void runtime.sock.sendPresenceUpdate('available').catch(() => {});
                }
            }
        }
        const status = activeSessions ? chalk.greenBright(`${activeSessions} ONLINE`) : chalk.redBright('OFFLINE');
        const ram = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
        console.log(chalk.hex('#30363D')('  ├─') + chalk.bgHex('#161B22').hex('#C9D1D9').bold(' MONITOR ') + chalk.hex('#30363D')('  status ') + status + chalk.hex('#30363D')('  •  RAM ') + chalk.yellowBright(`${ram} MB`));
    }, 5 * 60 * 1000);
}

// ────────────────────────────────────────────────
// INITIALIZATION ENTRYPOINT
// ────────────────────────────────────────────────
async function initializeBot() {
    UI.banner();
    startKeepAlive();

    try {
        if (migrateLegacyAuthState(storage, {
            sessionDir: SESSION_DIR,
            telegramId: settings.telegram?.ownerId,
        })) {
            UI.success('Existing WhatsApp session copied into encrypted SQLite storage.');
        }
    } catch (error) {
        UI.error(error.message);
        process.exit(1);
    }
    
    const hasTelegramToken = settings.telegram?.botToken && settings.telegram.botToken?.trim()?.length > 0;
    let telegramStarted = false;
    
    if (hasTelegramToken && startTelegramBot) {
        try {
            telegramStarted = await startTelegramBot({
                getSocket: (sessionId) => whatsappSessions.get(sessionId)?.sock || null,
                onForceDisconnect: async ({ sessionId }) => {
                    const runtime = getSessionRuntime(sessionId);
                    runtime.isManualLogout = true;
                    if (runtime.sock) {
                        try {
                            if (typeof runtime.sock.logout === 'function') await runtime.sock.logout();
                            else await runtime.sock.end();
                        } catch {
                            try { await runtime.sock.end(); } catch {}
                        }
                    }
                    runtime.sock = null;
                    runtime.isRunning = false;
                    storage.clearAuthState(sessionId);
                    storage.setSessionStatus(sessionId, 'force_disconnected');
                },
                onPairRequest: async ({ telegramId, phoneNumber, sendCode }) => {
                    const existingByNumber = storage.getSessionByPhoneNumber(phoneNumber);
                    if (existingByNumber && String(existingByNumber.owner_telegram_id) !== String(telegramId)) {
                        throw new Error('That WhatsApp number is already linked to another Telegram user.');
                    }
                    const existing = existingByNumber;
                    const sessionId = existing?.id || crypto.randomUUID();
                    if (!existing) {
                        const limit = Number(settings.maxSessionsPerUser || 3);
                        if (storage.getSessionCountForOwner(telegramId) >= limit) {
                            throw new Error(`Session limit reached (${limit}).`);
                        }
                        storage.createSession({
                            id: sessionId,
                            ownerTelegramId: telegramId,
                            phoneNumber,
                            status: 'pairing',
                        });
                    } else {
                        storage.setSessionStatus(sessionId, 'pairing');
                    }
                    await startMickeyBot({ sessionId, telegramId, phoneNumber, sendCode });
                },
                onLogout: async ({ telegramId, sessionId, deleteSession }) => {
                    const session = storage.getSession(sessionId);
                    if (!session || String(session.owner_telegram_id) !== String(telegramId)) {
                        throw new Error('Session not owned by Telegram user.');
                    }
                    const runtime = getSessionRuntime(sessionId);
                    runtime.isManualLogout = true;
                    if (runtime.sock) {
                        try {
                            if (typeof runtime.sock.logout === 'function') await runtime.sock.logout();
                            else await runtime.sock.end();
                        } catch {
                            try { await runtime.sock.end(); } catch {}
                        }
                    }
                    runtime.sock = null;
                    runtime.isRunning = false;
                    storage.clearAuthState(sessionId);
                    if (deleteSession) storage.deleteSession(sessionId);
                    else storage.setSessionStatus(sessionId, 'logged_out');
                },
            });
            if (telegramStarted) {
                UI.success('Telegram mainframe operational.');
            } else {
                UI.warning('Telegram bot did not start. Check TELEGRAM_BOT_TOKEN and Telegram connection logs.');
            }
        } catch (err) {
            UI.warning(`Telegram linkage error: ${err.message}`);
        }
    } else {
        if (!hasTelegramToken) {
            UI.warning('Telegram disabled: TELEGRAM_BOT_TOKEN is missing. Set it in the hosting environment or .env file.');
        } else {
            UI.warning('Telegram disabled: Telegram module could not be loaded. Check the earlier Telegram Engine error.');
        }
    }
    
    for (const session of storage.listSessions()) {
        if (!storage.getCredsJson(session.id)) continue;
        await startMickeyBot({ sessionId: session.id });
        await delay(1500);
    }
    
    process.on('SIGINT', async () => {
        console.log(chalk.yellow('\n  👋 Terminating bot processes...'));
        for (const runtime of whatsappSessions.values()) {
            if (runtime.sock) {
                try { await runtime.sock.end(); } catch {}
            }
        }
        try {
            await store.writeToFile();
            for (const runtime of whatsappSessions.values()) {
                if (runtime.messageStore && runtime.messageStore !== store) await runtime.messageStore.writeToFile();
            }
        } catch (err) {
            console.error('[Store] Final persist failed:', err.message);
        }
        try { storage.close(); } catch {}
        if (rl) { try { rl.close(); } catch(e) {} }
        process.exit(0);
    });
}

initializeBot().catch(err => {
    UI.error(`Fatal crash: ${err.message}`);
    process.exit(1);
});