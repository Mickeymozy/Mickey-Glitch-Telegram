/**
 * TELEGRAM BOT MODULE - MICKEY GLITCH ULTIMATE
 * Version 4.0 - Auto-Adapter for WhatsApp-to-Telegram Compatibility
 * (Supports: Images, Audio/Voice, Videos, Buttons, Documents, Buffers, Streams)
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const os = require('os');
const FormData = require('form-data');
const { Bot, InlineKeyboard } = require('grammy');
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const settings = require('../settings');
const { createCtx } = require('../lib/messageBuilder');
const storage = require('../lib/storage');

// ============================================================
// 📁 DIRECTORIES & CONFIGURATION
// ============================================================
const TELEGRAM_DATA_DIR = path.join(__dirname, '..', 'data');
const TELEGRAM_STATE_FILE = path.join(TELEGRAM_DATA_DIR, 'telegramBot.json');
const TELEGRAM_BASE_URL = (token) => `https://api.telegram.org/bot${token}`;
const MENU_IMAGE_URL = 'https://raw.githubusercontent.com/Mickeymozy/Mickey-Vip/main/Privacy/menu.png';
const TEMP_DIR = path.join(__dirname, '..', 'tmp');
const COMMANDS_DIR = path.join(__dirname, '..', 'commands');

const whatsappCommands = new Map();
let globalSock = null;
let telegramBot = null;
let pairingHandler = null;
let logoutHandler = null;
let getSocketForSession = null;
let forceDisconnectHandler = null;
let broadcastQueue = Promise.resolve();
let githubUpdateTimer = null;
let githubUpdateInitialTimer = null;
let githubUpdateCheckRunning = false;
const pendingPairings = new Map();
const waitingForPhone = new Set();
const PAIR_CONSENT_VERSION = '2026-12-16';
const SETTING_CALLBACK_KEYS = {
    v: 'auto_view_status',
    l: 'auto_like_status',
    o: 'always_online',
    a: 'anti_delete',
    d: 'self_dm_opt_in',
};

function readTelegramState() {
    try {
        const state = JSON.parse(fs.readFileSync(TELEGRAM_STATE_FILE, 'utf8'));
        return { enabled: state.enabled !== false };
    } catch {
        return { enabled: true };
    }
}

function writeTelegramState(enabled) {
    fs.writeFileSync(TELEGRAM_STATE_FILE, JSON.stringify({ enabled: !!enabled }, null, 2));
}

const AXIOS_DEFAULTS = {
    timeout: 60000,
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Accept': 'application/json'
    }
};

const dirs = [TEMP_DIR, COMMANDS_DIR, TELEGRAM_DATA_DIR];
dirs.forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Logging Helpers
const logSuccess = (t) => console.log(`\x1b[32m[Telegram Engine] ✅ ${t}\x1b[0m`);
const logError = (t) => console.log(`\x1b[31m[Telegram Engine] ❌ ${t}\x1b[0m`);
const logInfo = (t) => console.log(`\x1b[34m[Telegram Engine] ℹ️ ${t}\x1b[0m`);
const logDebug = (t) => console.log(`\x1b[36m[Telegram Engine] 🐛 ${t}\x1b[0m`);
const telegramButton = (text, callback_data, style = 'primary') => ({ text, callback_data, style });

// ============================================================
// 🚀 START TELEGRAM BOT ENGINE
// ============================================================

async function startTelegramBot(options = {}) {
    const token = settings.telegram?.botToken?.trim();

    if (!token) {
        logError('Telegram bot token is not configured.');
        return false;
    }

    if (options && typeof options.sendMessage === 'function') globalSock = options;
    pairingHandler = typeof options.onPairRequest === 'function' ? options.onPairRequest : null;
    logoutHandler = typeof options.onLogout === 'function' ? options.onLogout : null;
    getSocketForSession = typeof options.getSocket === 'function' ? options.getSocket : null;
    forceDisconnectHandler = typeof options.onForceDisconnect === 'function' ? options.onForceDisconnect : null;

    if (telegramBot) {
        try { telegramBot.stop(); } catch {}
        telegramBot = null;
    }

    loadWhatsappCommands();

    try {
        telegramBot = new Bot(token);
        await telegramBot.api.deleteWebhook({ drop_pending_updates: false });
        const botInfo = await telegramBot.api.getMe();
        registerTelegramHandlers(telegramBot);
        telegramBot.catch(() => logError('Telegram update handler failed.'));
        writeTelegramState(true);
        telegramBot.start().catch(() => {
            if (telegramBot) logError('Telegram polling stopped unexpectedly.');
        });
        scheduleGithubUpdateChecks();
        for (const job of storage.listQueuedBroadcastJobs()) enqueueBroadcast(job.id);
        logSuccess(`Telegram bot connected: @${botInfo.username}`);
        return true;
    } catch (error) {
        telegramBot = null;
        writeTelegramState(false);
        const errorMessage = String(error?.message || error || 'Unknown error').replaceAll(token, '[redacted]');
        logError(`Failed to start Telegram bot: ${errorMessage}`);
        return false;
    }
}

function isTelegramBotRunning() {
    return telegramBot !== null;
}

function isTelegramBotEnabled() {
    return readTelegramState().enabled;
}

async function stopTelegramBot() {
    writeTelegramState(false);
    if (githubUpdateTimer) {
        clearInterval(githubUpdateTimer);
        githubUpdateTimer = null;
    }
    if (githubUpdateInitialTimer) {
        clearTimeout(githubUpdateInitialTimer);
        githubUpdateInitialTimer = null;
    }
    if (telegramBot) {
        try { telegramBot.stop(); } catch {}
        telegramBot = null;
    }
    logInfo('Telegram Bot imezimwa.');
    return true;
}

function registerTelegramHandlers(bot) {
    bot.command('start', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await registerUser(ctx);
        const keyboard = {
            inline_keyboard: [
                [telegramButton('🔗 Link WhatsApp', 'menu:pair', 'success'), telegramButton('📱 My sessions', 'menu:sessions')],
                [telegramButton('⚙️ Settings', 'menu:settings'), telegramButton('📶 Status', 'menu:status')],
                [telegramButton('❔ Help', 'menu:help')],
            ],
        };
        if (isTelegramAdmin(ctx.from.id)) {
            keyboard.inline_keyboard.push([telegramButton('🛡 Owner panel', 'owner:panel')]);
        }
        try {
            await ctx.replyWithPhoto(MENU_IMAGE_URL, {
                caption: '<b>MICKEY GLITCH</b>\nWhatsApp account and session control',
                parse_mode: 'HTML',
                reply_markup: keyboard,
            });
        } catch {
            await ctx.reply('Mickey Glitch account linking. Choose an option to continue.', { reply_markup: keyboard });
        }
    });

    bot.command('pair', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await registerUser(ctx);
        await beginPairingConsent(ctx, ctx.match);
    });

    bot.command('my_sessions', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await replyWithSessions(ctx);
    });

    bot.command('settings', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await replyWithSessions(ctx, 'settings');
    });

    bot.command('status', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await replyWithSessions(ctx, 'status');
    });

    bot.command('logout', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await endOwnedSession(ctx, false);
    });

    bot.command('delete_session', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await endOwnedSession(ctx, true, String(ctx.match || '').trim() || null);
    });

    bot.command('help', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await sendTelegramHelp(ctx);
    });

    bot.command('broadcast', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) {
            await ctx.reply('This command is limited to the bot administrator.');
            return;
        }
        const match = String(ctx.match || '').trim().match(/^(\S+)(?:\s+([\s\S]*))?$/);
        const target = match?.[1] || '';
        const bodyText = String(match?.[2] || '').trim();
        if (!['telegram', 'self', 'all'].includes(target.toLowerCase()) || !bodyText) {
            await ctx.reply('Usage: /broadcast telegram|self|all <text>');
            return;
        }
        if (bodyText.length > 3000) {
            await ctx.reply('Broadcast is too long. Keep it under 3,000 characters so the preview fits.');
            return;
        }
        const normalizedTarget = target.toLowerCase();
        if (['self', 'all'].includes(normalizedTarget) && !storage.listOptedInSelfMessageSessions().length && normalizedTarget === 'self') {
            await ctx.reply('No connected users have opted in to self-chat test messages.');
            return;
        }
        const job = storage.createBroadcastJob({
            id: crypto.randomUUID(),
            adminTelegramId: ctx.from.id,
            target: normalizedTarget,
            bodyText,
        });
        const keyboard = {
            inline_keyboard: [[
                telegramButton('✅ Confirm broadcast', `broadcast:confirm:${job.id}`, 'success'),
                telegramButton('✖ Cancel', `broadcast:cancel:${job.id}`, 'danger'),
            ]],
        };
        const targetLabel = {
            telegram: 'Telegram bot users',
            self: 'Opted-in WhatsApp self chats',
            all: 'Telegram users + opted-in WhatsApp self chats',
        }[normalizedTarget];
        const previewText = normalizedTarget === 'telegram'
            ? bodyText
            : `${formatWhatsAppBroadcast(bodyText)}${normalizedTarget === 'all' ? `\n\nTelegram copy:\n${bodyText}` : ''}`;
        await ctx.reply(
            `Broadcast preview\nTarget: ${targetLabel}\n\n${previewText}`,
            { reply_markup: keyboard },
        );
    });

    bot.command('owner', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) return ctx.reply('Administrator only.');
        await showOwnerPanel(ctx);
    });

    bot.command('list_sessions', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) return ctx.reply('Administrator only.');
        await sendAdminSessionList(ctx);
    });

    bot.command('stats', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) return ctx.reply('Administrator only.');
        await sendAdminStats(ctx);
    });

    bot.command('check_update', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) return ctx.reply('Administrator only.');
        await checkGithubUpdate(ctx, false);
    });

    bot.command('update', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) return ctx.reply('Administrator only.');
        await checkGithubUpdate(ctx, true);
    });

    bot.command('force_disconnect', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) return ctx.reply('Administrator only.');
        const sessionId = String(ctx.match || '').trim();
        const session = sessionId && storage.getSession(sessionId);
        if (!session) return ctx.reply('Usage: /force_disconnect <session-id>');
        const keyboard = {
            inline_keyboard: [[
                telegramButton('⚠️ Disconnect', `admin:disconnect:${session.id}`, 'danger'),
                telegramButton('Cancel', 'admin:cancel'),
            ]],
        };
        await ctx.reply(`Disconnect WhatsApp ${maskNumber(session.phone_number)} owned by ${session.owner_telegram_id}?`, { reply_markup: keyboard });
    });

    bot.command('ban_user', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) return ctx.reply('Administrator only.');
        await setUserBan(ctx, String(ctx.match || '').trim(), true);
    });

    bot.command('unban_user', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) return ctx.reply('Administrator only.');
        await setUserBan(ctx, String(ctx.match || '').trim(), false);
    });

    bot.callbackQuery('menu:pair', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        waitingForPhone.add(String(ctx.from.id));
        await ctx.answerCallbackQuery();
        await ctx.reply('Send /pair followed by your number using digits only, including country code.');
    });

    bot.callbackQuery('menu:sessions', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await ctx.answerCallbackQuery();
        await replyWithSessions(ctx);
    });

    bot.callbackQuery('menu:settings', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await ctx.answerCallbackQuery();
        await replyWithSessions(ctx, 'settings');
    });

    bot.callbackQuery('menu:status', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await ctx.answerCallbackQuery();
        await replyWithSessions(ctx, 'status');
    });

    bot.callbackQuery('menu:help', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await ctx.answerCallbackQuery();
        await sendTelegramHelp(ctx);
    });

    bot.callbackQuery('pair:agree', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await ctx.answerCallbackQuery();
        const telegramId = String(ctx.from.id);
        const request = pendingPairings.get(telegramId);
        pendingPairings.delete(telegramId);
        if (!request || request.expiresAt < Date.now()) {
            await ctx.reply('Pairing request expired. Start again with /pair <number>.');
            return;
        }
        if (!pairingHandler) {
            await ctx.reply('Pairing is temporarily unavailable.');
            return;
        }

        storage.setConsent(telegramId, PAIR_CONSENT_VERSION);
        await ctx.reply('Starting WhatsApp pairing. Keep WhatsApp open on Linked Devices.');
        try {
            await pairingHandler({
                telegramId,
                phoneNumber: request.phoneNumber,
                sendCode: (code) => ctx.reply(`WhatsApp pairing code: ${code}\nEnter it in WhatsApp under Linked Devices.`),
            });
        } catch {
            await ctx.reply('Could not start pairing. Use /pair again to retry.');
        }
    });

    bot.callbackQuery('pair:decline', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        pendingPairings.delete(String(ctx.from.id));
        await ctx.answerCallbackQuery({ text: 'Pairing cancelled.' });
        await ctx.reply('Pairing cancelled.');
    });

    bot.callbackQuery(/^broadcast:(confirm|cancel):([\w-]+)$/, async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        if (!isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        const [, action, jobId] = ctx.match;
        const job = storage.getBroadcastJob(jobId);
        if (!job || String(job.admin_telegram_id) !== String(ctx.from.id) || job.status !== 'preview') {
            await ctx.answerCallbackQuery({ text: 'Broadcast preview expired.' });
            return;
        }
        await ctx.answerCallbackQuery();
        if (action === 'cancel') {
            storage.updateBroadcastJob(job.id, 'cancelled');
            await ctx.editMessageText('Broadcast cancelled.');
            return;
        }
        storage.updateBroadcastJob(job.id, 'queued');
        await ctx.editMessageText('Broadcast added to the delivery queue.');
        enqueueBroadcast(job.id);
    });

    bot.callbackQuery('owner:panel', async (ctx) => {
        if (!await authorizeTelegram(ctx) || !isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        await ctx.answerCallbackQuery();
        await showOwnerPanel(ctx);
    });

    bot.callbackQuery('admin:sessions', async (ctx) => {
        if (!await authorizeTelegram(ctx) || !isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        await ctx.answerCallbackQuery();
        await sendAdminSessionList(ctx);
    });

    bot.callbackQuery('admin:stats', async (ctx) => {
        if (!await authorizeTelegram(ctx) || !isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        await ctx.answerCallbackQuery();
        await sendAdminStats(ctx);
    });

    bot.callbackQuery('admin:check-update', async (ctx) => {
        if (!await authorizeTelegram(ctx) || !isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        await ctx.answerCallbackQuery();
        await checkGithubUpdate(ctx, false);
    });

    bot.callbackQuery('admin:update', async (ctx) => {
        if (!await authorizeTelegram(ctx) || !isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        await ctx.answerCallbackQuery();
        await checkGithubUpdate(ctx, true);
    });

    bot.callbackQuery('admin:broadcast-help', async (ctx) => {
        if (!await authorizeTelegram(ctx) || !isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        await ctx.answerCallbackQuery();
        await ctx.reply('Broadcast text with preview and confirmation:\n/broadcast telegram <text>\n/broadcast self <text>\n/broadcast all <text>\nWhatsApp delivery is limited to connected users who opted in under Settings.');
    });

    bot.callbackQuery(/^admin:disconnect:([\w-]+)$/, async (ctx) => {
        if (!await authorizeTelegram(ctx) || !isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        const session = storage.getSession(ctx.match[1]);
        if (!session || !forceDisconnectHandler) {
            await ctx.answerCallbackQuery({ text: 'Session unavailable.' });
            return;
        }
        await ctx.answerCallbackQuery();
        await forceDisconnectHandler({ sessionId: session.id });
        await ctx.editMessageText(`Disconnected ${maskNumber(session.phone_number)} (owner ${session.owner_telegram_id}).`);
    });

    bot.callbackQuery('admin:cancel', async (ctx) => {
        if (!await authorizeTelegram(ctx) || !isTelegramAdmin(ctx.from.id)) {
            await ctx.answerCallbackQuery({ text: 'Administrator only.' });
            return;
        }
        await ctx.answerCallbackQuery({ text: 'Cancelled.' });
        await ctx.editMessageText('Action cancelled.');
    });

    bot.on('callback_query:data', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        await ctx.answerCallbackQuery();
        const callbackData = ctx.callbackQuery.data;
        const settingsMatch = callbackData.match(/^session-settings:([\w-]+)$/);
        if (settingsMatch) {
            const session = getOwnedSession(ctx.from.id, settingsMatch[1]);
            if (session) await showSessionSettings(ctx, session);
            return;
        }

        const toggleMatch = callbackData.match(/^setting-toggle:([\w-]+):([vload])$/);
        if (toggleMatch) {
            const session = getOwnedSession(ctx.from.id, toggleMatch[1]);
            if (!session) return;
            const current = storage.getSessionSettings(session.id);
            const column = SETTING_CALLBACK_KEYS[toggleMatch[2]];
            if (!column) return;
            const enabled = !Boolean(current?.[column]);
            storage.updateSessionSettings(session.id, { [column]: enabled });
            if (column === 'always_online') {
                const sock = getSocketForSession?.(session.id);
                if (sock?.sendPresenceUpdate) {
                    void sock.sendPresenceUpdate(enabled ? 'available' : 'unavailable').catch(() => {});
                }
            }
            await showSessionSettings(ctx, session, true);
            return;
        }

        const logoutMatch = callbackData.match(/^session-logout:([\w-]+)$/);
        if (logoutMatch) {
            const session = getOwnedSession(ctx.from.id, logoutMatch[1]);
            if (!session || !logoutHandler) return;
            await logoutHandler({ telegramId: String(ctx.from.id), sessionId: session.id, deleteSession: false });
            await ctx.reply(`Session ${maskNumber(session.phone_number)} disconnected and credentials removed.`);
            return;
        }

        const deleteMatch = callbackData.match(/^session-delete:([\w-]+)$/);
        if (deleteMatch) {
            const session = getOwnedSession(ctx.from.id, deleteMatch[1]);
            if (!session || !logoutHandler) return;
            await logoutHandler({ telegramId: String(ctx.from.id), sessionId: session.id, deleteSession: true });
            await ctx.reply(`Session ${maskNumber(session.phone_number)} and its credentials were deleted.`);
            return;
        }

        if (!isTelegramAdmin(ctx.from.id)) {
            await ctx.reply('This command is limited to the bot administrator.');
            return;
        }
        const message = {
            ...ctx.callbackQuery.message,
            from: ctx.from,
        };
        const mockSock = createTelegramSock(ctx.chat.id, message.message_id);
        await executeCommand(mockSock, ctx.chat.id, message, ctx.callbackQuery.data, ctx.from);
    });

    bot.on('message:text', async (ctx) => {
        if (!await authorizeTelegram(ctx)) return;
        const text = ctx.message.text.trim();
        const telegramId = String(ctx.from.id);

        if (waitingForPhone.has(telegramId) && !text.startsWith('/')) {
            waitingForPhone.delete(telegramId);
            await beginPairingConsent(ctx, text);
            return;
        }
        if (/^\/(?:start|pair|my_sessions|logout|delete_session|help|check_update|update)(?:\s|$)/i.test(text)) return;
        if (!/^[./!#]/.test(text)) return;

        if (!isTelegramAdmin(ctx.from.id)) {
            await ctx.reply('WhatsApp command access through Telegram is limited to the bot administrator.');
            return;
        }

        const mockSock = createTelegramSock(ctx.chat.id, ctx.message.message_id);
        await executeCommand(mockSock, ctx.chat.id, ctx.message, text, ctx.from);
    });
}

async function authorizeTelegram(ctx) {
    if (ctx.chat?.type !== 'private' || !ctx.from?.id) {
        if (ctx.chat?.type !== 'private') await ctx.reply('Please use this bot in a private chat.');
        return false;
    }
    if (!isTelegramAdmin(ctx.from.id) && storage.getTelegramUser(ctx.from.id)?.is_banned) {
        await ctx.reply('Your Telegram access has been disabled.');
        return false;
    }
    return true;
}

function isTelegramAdmin(telegramId) {
    const admins = [settings.telegram?.ownerId, ...(settings.telegram?.adminIds || [])]
        .map((id) => String(id || '').trim())
        .filter(Boolean);
    return admins.includes(String(telegramId));
}

function scheduleGithubUpdateChecks() {
    if (githubUpdateTimer) clearInterval(githubUpdateTimer);
    if (githubUpdateInitialTimer) clearTimeout(githubUpdateInitialTimer);
    const check = () => { void checkGithubUpdate(null, true); };
    githubUpdateInitialTimer = setTimeout(check, 30000);
    githubUpdateInitialTimer.unref?.();
    githubUpdateTimer = setInterval(check, 5 * 60 * 1000);
    githubUpdateTimer.unref?.();
}

async function checkGithubUpdate(ctx, applyUpdate) {
    if (githubUpdateCheckRunning) {
        if (ctx) await ctx.reply('Ukaguzi au update nyingine inaendelea tayari.');
        return;
    }
    githubUpdateCheckRunning = true;
    try {
        const updateCommand = require('../commands/update');
        const latestSha = await updateCommand.getLatestGithubSha();
        const installedSha = updateCommand.getInstalledGithubSha();
        if (latestSha === installedSha) {
            if (ctx) await ctx.reply(`Bot iko kwenye toleo la sasa (${latestSha.slice(0, 7)}).`);
            return;
        }

        const chatId = ctx?.chat?.id || settings.telegram?.ownerId;
        if (!chatId) return;
        if (!applyUpdate) {
            if (ctx) {
                await ctx.reply(`Update mpya ipo (${latestSha.slice(0, 7)}). Tumia /update kuiweka.`);
            } else {
                await sendTelegramMessage(chatId, `Update mpya ipo (${latestSha.slice(0, 7)}), lakini haijawekwa.`);
            }
            return;
        }

        const sock = createTelegramSock(chatId, ctx?.message?.message_id || null);
        await sock.sendMessage(chatId, { text: `Update ya GitHub (${latestSha.slice(0, 7)}) inaanza. Session zako zitahifadhiwa.` });
        await updateCommand(sock, chatId, { telegramOwner: true }, { targetSha: latestSha });
    } catch (error) {
        logError(`GitHub update check failed: ${error.message}`);
        if (ctx) await ctx.reply('Imeshindikana kuangalia update ya GitHub. Jaribu tena baadaye.');
    } finally {
        githubUpdateCheckRunning = false;
    }
}

async function registerUser(ctx) {
    storage.upsertTelegramUser({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        firstName: ctx.from.first_name || null,
    });
}

async function beginPairingConsent(ctx, rawNumber) {
    const number = String(rawNumber || '').trim();
    if (!/^\d{8,15}$/.test(number)) {
        await ctx.reply('Use digits only, including the country calling code. Example: /pair 255612345678');
        return;
    }

    const parsed = parsePhoneNumberFromString(`+${number}`);
    if (!parsed?.isValid() || parsed.number.slice(1) !== number) {
        await ctx.reply('That phone number is not valid. Include the country calling code and digits only.');
        return;
    }

    const telegramId = String(ctx.from.id);
    const numberOwner = storage.getSessionByPhoneNumber(number);
    if (numberOwner && String(numberOwner.owner_telegram_id) !== telegramId) {
        await ctx.reply('That WhatsApp number is already linked to another Telegram user.');
        return;
    }
    const existing = numberOwner;
    if (existing?.status === 'connected') {
        await ctx.reply('This WhatsApp number is already connected. Use /my_sessions to check its status.');
        return;
    }
    const maxSessions = Number(settings.maxSessionsPerUser || 3);
    if (!existing && storage.getSessionCountForOwner(telegramId) >= maxSessions) {
        await ctx.reply(`Session limit reached (${maxSessions}). Disconnect an existing session first.`);
        return;
    }
    if (!storage.canStartPairing(telegramId)) {
        await ctx.reply('Pairing rate limit reached. Try again later.');
        return;
    }

    await registerUser(ctx);
    pendingPairings.set(telegramId, { phoneNumber: number, expiresAt: Date.now() + 5 * 60 * 1000 });
    const keyboard = {
        inline_keyboard: [[
            telegramButton('✅ I agree', 'pair:agree', 'success'),
            telegramButton('✖ Cancel', 'pair:decline', 'danger'),
        ]],
    };
    await ctx.reply(
        'Before linking: this bot can read and process messages, group activity, and statuses available to the linked WhatsApp account, and may perform actions enabled by its commands. Unofficial WhatsApp clients can result in the number being restricted or banned. Only continue if you control this account and accept these risks. Do you agree?',
        { reply_markup: keyboard },
    );
}

async function replyWithSessions(ctx, view = 'sessions') {
    const sessions = storage.getSessionsByOwner(ctx.from.id);
    if (!sessions.length) {
        const keyboard = new InlineKeyboard().text('Link WhatsApp', 'menu:pair').text('Help', 'menu:help');
        await ctx.reply('No WhatsApp session is linked yet.', { reply_markup: keyboard });
        return;
    }

    const lines = sessions.map((session) => {
        const status = formatSessionStatus(session.status);
        return `${status.icon} <b>${maskNumber(session.phone_number)}</b>\n${status.label}`;
    });
    if (view === 'status') {
        await ctx.reply(`<b>WhatsApp status</b>\n\n${lines.join('\n\n')}`, { parse_mode: 'HTML' });
        return;
    }

    const keyboard = {
        inline_keyboard: sessions.map((session) => [telegramButton(
            `${formatSessionStatus(session.status).icon} ${maskNumber(session.phone_number)} · ${formatSessionStatus(session.status).label}`,
            `session-settings:${session.id}`,
            session.status === 'connected' ? 'success' : 'primary',
        )]),
    };
    const heading = view === 'settings' ? 'Choose a session to configure' : 'Your WhatsApp sessions';
    await ctx.reply(`📱 <b>${heading}</b>\n\n${lines.join('\n\n')}`, {
        parse_mode: 'HTML',
        reply_markup: keyboard,
    });
}

function formatSessionStatus(status) {
    const normalized = String(status || '').toLowerCase();
    if (normalized === 'connected') return { icon: '🟢', label: 'Connected' };
    if (normalized === 'pairing') return { icon: '🟡', label: 'Pairing in progress' };
    if (normalized === 'logged_out') return { icon: '⚪', label: 'Logged out' };
    if (normalized === 'force_disconnected') return { icon: '🔴', label: 'Disconnected by owner' };
    return { icon: '⚪', label: normalized || 'Unknown' };
}

async function sendTelegramHelp(ctx) {
    const lines = [
        '<b>Account</b>',
        '/pair 255612345678  Link WhatsApp',
        '/my_sessions  View linked accounts',
        '/settings  Manage session options',
        '/status  Check connection status',
        '/logout  Disconnect your session',
        '/delete_session &lt;id&gt;  Remove a session',
    ];
    if (isTelegramAdmin(ctx.from.id)) {
        lines.push(
            '',
            '<b>Owner</b>',
            '/owner  Open owner panel',
            '/list_sessions  List all sessions',
            '/stats  Show bot stats',
            '/check_update  Check GitHub update',
            '/update  Apply GitHub update',
        );
    }
    const keyboard = new InlineKeyboard()
        .text('Link WhatsApp', 'menu:pair')
        .text('My sessions', 'menu:sessions')
        .row()
        .text('Settings', 'menu:settings')
        .text('Status', 'menu:status');
    await ctx.reply(`<b>MICKEY GLITCH · HELP</b>\n\n${lines.join('\n')}`, {
        parse_mode: 'HTML',
        reply_markup: keyboard,
    });
}

function getOwnedSession(telegramId, sessionId) {
    const session = storage.getSession(sessionId);
    return session && String(session.owner_telegram_id) === String(telegramId) ? session : null;
}

function maskNumber(number) {
    return String(number || '').replace(/\d(?=\d{3})/g, '*');
}

async function showSessionSettings(ctx, session, edit = false) {
    const current = storage.getSessionSettings(session.id) || {};
    const labels = {
        auto_view_status: 'Auto-view status',
        auto_like_status: 'Auto-like status',
        always_online: 'Always online',
        anti_delete: 'Anti-delete',
        self_dm_opt_in: 'Allow test message to my own chat',
    };
    const keyboard = { inline_keyboard: [] };
    for (const [key, label] of Object.entries(labels)) {
        const shortKey = Object.keys(SETTING_CALLBACK_KEYS).find((candidate) => SETTING_CALLBACK_KEYS[candidate] === key);
        const enabled = Boolean(current[key]);
        keyboard.inline_keyboard.push([telegramButton(
            `${enabled ? '🟢 ON' : '⚪ OFF'} · ${label}`,
            `setting-toggle:${session.id}:${shortKey}`,
            enabled ? 'success' : 'primary',
        )]);
    }
    keyboard.inline_keyboard.push([
        telegramButton('🔌 Disconnect', `session-logout:${session.id}`, 'danger'),
        telegramButton('🗑 Delete session', `session-delete:${session.id}`, 'danger'),
    ]);
    const text = `⚙️ <b>Session settings</b>\n${maskNumber(session.phone_number)}\n\nAutomation options default to OFF.`;
    if (edit && ctx.callbackQuery?.message) {
        await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard });
    } else {
        await ctx.reply(text, { parse_mode: 'HTML', reply_markup: keyboard });
    }
}

async function showOwnerPanel(ctx) {
    const keyboard = new InlineKeyboard()
        .text('📋 Sessions', 'admin:sessions')
        .text('📊 Stats', 'admin:stats')
        .row()
        .text('📣 Broadcast', 'admin:broadcast-help')
        .row()
        .text('🔎 Check update', 'admin:check-update')
        .text('⬇️ Update now', 'admin:update');
    await ctx.reply('<b>🛡 Owner panel</b>\nManage sessions, broadcasts, and updates.', {
        parse_mode: 'HTML',
        reply_markup: keyboard,
    });
}

async function sendAdminSessionList(ctx) {
    const sessions = storage.listSessions();
    if (!sessions.length) {
        await ctx.reply('No WhatsApp sessions are registered.');
        return;
    }
    const keyboard = { inline_keyboard: [] };
    const rows = sessions.map((session) => {
        keyboard.inline_keyboard.push([telegramButton(
            `🔌 Disconnect ${maskNumber(session.phone_number)}`,
            `admin:disconnect:${session.id}`,
            'danger',
        )]);
        return `${maskNumber(session.phone_number)} | ${session.status} | owner ${session.owner_telegram_id}`;
    });
    await ctx.reply(`📋 <b>Registered WhatsApp sessions</b>\n\n${rows.join('\n')}`, {
        parse_mode: 'HTML',
        reply_markup: keyboard,
    });
}

async function sendAdminStats(ctx) {
    const startCpu = process.cpuUsage();
    const startTime = Date.now();
    await wait(100);
    const cpu = process.cpuUsage(startCpu);
    const elapsedMs = Math.max(1, Date.now() - startTime);
    const cpuPercent = ((cpu.user + cpu.system) / (elapsedMs * 1000 * Math.max(1, os.cpus().length))) * 100;
    const activeSessions = storage.listSessions().filter((session) => session.status === 'connected').length;
    const ramMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
    await ctx.reply([
        `RAM: ${ramMb} MB`,
        `CPU: ${cpuPercent.toFixed(1)}%`,
        `Uptime: ${Math.floor(process.uptime() / 60)} minutes`,
        `Telegram users: ${storage.countTelegramUsers()}`,
        `Active WhatsApp sessions: ${activeSessions}`,
    ].join('\n'));
}

async function setUserBan(ctx, targetId, banned) {
    const telegramId = String(targetId || '').trim();
    if (!/^\d{5,20}$/.test(telegramId)) {
        await ctx.reply(`Usage: /${banned ? 'ban_user' : 'unban_user'} <telegram-user-id>`);
        return;
    }
    if (isTelegramAdmin(telegramId)) {
        await ctx.reply('Admin accounts cannot be banned here.');
        return;
    }

    storage.upsertTelegramUser({ telegramId });
    storage.setTelegramUserBanned(telegramId, banned);
    if (banned) {
        for (const session of storage.getSessionsByOwner(telegramId)) {
            if (forceDisconnectHandler) await forceDisconnectHandler({ sessionId: session.id });
        }
        try { await telegramBot.api.sendMessage(telegramId, 'Your access to this bot has been disabled.'); } catch {}
        await ctx.reply(`User ${telegramId} banned; their linked sessions were disconnected.`);
        return;
    }
    try { await telegramBot.api.sendMessage(telegramId, 'Your access to this bot has been restored.'); } catch {}
    await ctx.reply(`User ${telegramId} unbanned.`);
}

function enqueueBroadcast(jobId) {
    broadcastQueue = broadcastQueue
        .then(() => deliverBroadcast(jobId))
        .catch(() => logError('Broadcast queue worker failed.'));
    return broadcastQueue;
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatWhatsAppBroadcast(text) {
    const botName = String(settings.botName || settings.botname || 'Mickey Glitch').replace(/[*_~`]/g, '').slice(0, 60);
    return `📣 *${botName} Broadcast*\n\n${String(text || '').trim()}`;
}

async function deliverBroadcast(jobId) {
    const job = storage.getBroadcastJob(jobId);
    if (!job || job.status !== 'queued' || !telegramBot) return;
    storage.updateBroadcastJob(job.id, 'sending');
    const report = { sent: 0, failed: 0, skipped: 0 };

    if (job.target === 'telegram' || job.target === 'all') {
        const recipients = storage.listTelegramUserIds();
        for (const telegramId of recipients) {
            let delivered = false;
            for (let attempt = 0; attempt < 4 && !delivered; attempt++) {
                try {
                    await telegramBot.api.sendMessage(telegramId, job.body_text);
                    delivered = true;
                    report.sent++;
                } catch (error) {
                    const retryAfter = Number(error?.parameters?.retry_after || error?.error?.parameters?.retry_after || 0);
                    if (retryAfter > 0 && attempt < 3) await wait(Math.min(retryAfter, 60) * 1000);
                    else {
                        report.failed++;
                        if (error?.error_code === 403 || error?.error?.error_code === 403) report.skipped++;
                    }
                }
            }
            await wait(100);
        }
    }
    if (job.target === 'self' || job.target === 'all') {
        const recipients = storage.listOptedInSelfMessageSessions();
        for (const session of recipients) {
            const sock = getSocketForSession?.(session.id);
            if (!sock?.user?.id || typeof sock.sendMessage !== 'function') {
                report.skipped++;
                continue;
            }
            const ownJid = `${String(sock.user.id).split(':')[0].split('@')[0]}@s.whatsapp.net`;
            try {
                await sock.sendMessage(ownJid, { text: formatWhatsAppBroadcast(job.body_text) });
                report.sent++;
            } catch {
                report.failed++;
            }
            await wait(1000);
        }
    }

    storage.updateBroadcastJob(job.id, 'completed', report);
    try {
        await telegramBot.api.sendMessage(
            job.admin_telegram_id,
            `Broadcast delivery report\nTarget: ${job.target}\nSent: ${report.sent}\nFailed: ${report.failed}\nSkipped: ${report.skipped}`,
        );
    } catch {}
}

async function endOwnedSession(ctx, deleteSession, requestedSessionId = null) {
    const session = requestedSessionId
        ? getOwnedSession(ctx.from.id, requestedSessionId)
        : storage.getSessionByOwner(ctx.from.id);
    if (!session) {
        await ctx.reply('No WhatsApp session is linked.');
        return;
    }
    if (!logoutHandler) {
        await ctx.reply('Session control is temporarily unavailable.');
        return;
    }
    try {
        await logoutHandler({ telegramId: String(ctx.from.id), sessionId: session.id, deleteSession });
        await ctx.reply(deleteSession ? 'Session and stored credentials deleted.' : 'Session logged out and stored credentials deleted.');
    } catch {
        await ctx.reply('Could not end the session. Try again later.');
    }
}

// ============================================================
// 🛠️ AUTO-ADAPTER MOCK SOCK (WhatsApp -> Telegram Bridge)
// ============================================================

function createTelegramSock(chatId, messageId) {
    return {
        sendMessage: async (jid, content, options = {}) => {
            const targetChat = String(jid || chatId);
            const replyId = options.quoted?.message_id || messageId;

            // Normalize content structure
            if (typeof content === 'string') {
                return await sendTelegramMessage(targetChat, content, {}, replyId);
            }

            // Extract Caption/Text
            const caption = content.caption || content.text || '';

            // Handle WhatsApp Inline Buttons & Interactive Layouts
            const buttons = content.interactiveButtons || content.buttons || content.templateButtons || [];
            if (buttons.length > 0) {
                return await sendTelegramButtons(targetChat, caption, buttons, replyId);
            }

            // Handle Images (Buffer, Stream, URL, Local Path)
            if (content.image) {
                return await sendTelegramMediaSmart(targetChat, 'sendPhoto', 'photo', content.image, caption, replyId);
            }

            // Handle Audio / Voice (Buffer, Stream, URL, Local Path)
            if (content.audio) {
                const method = content.ptt ? 'sendVoice' : 'sendAudio';
                const field = content.ptt ? 'voice' : 'audio';
                return await sendTelegramMediaSmart(targetChat, method, field, content.audio, caption, replyId);
            }

            // Handle Video
            if (content.video) {
                return await sendTelegramMediaSmart(targetChat, 'sendVideo', 'video', content.video, caption, replyId);
            }

            // Handle Documents
            if (content.document) {
                return await sendTelegramMediaSmart(targetChat, 'sendDocument', 'document', content.document, caption, replyId, content.fileName);
            }

            // Fallback for Text
            if (content.text) {
                return await sendTelegramMessage(targetChat, content.text, {}, replyId);
            }

            return false;
        },
        sendMessageAck: async () => true,
        react: async (jid, { text }) => sendTelegramMessage(String(jid || chatId), text, {}, messageId),
        user: { id: 'telegram_bridge@s.whatsapp.net', name: 'Mickey Bridge' },
        profilePictureUrl: async (jid) => {
            const token = settings.telegram?.botToken?.trim();
            const targetId = String(jid || chatId).split('@')[0];
            if (!token || !targetId) throw new Error('Telegram profile target is missing');
            const photos = await axios.get(`${TELEGRAM_BASE_URL(token)}/getUserProfilePhotos`, {
                params: { user_id: targetId, limit: 1 },
                ...AXIOS_DEFAULTS,
            });
            const sizes = photos.data?.result?.photos?.[0];
            const largest = sizes?.[sizes.length - 1];
            if (!largest?.file_id) throw new Error('Telegram user has no profile picture');
            const file = await axios.get(`${TELEGRAM_BASE_URL(token)}/getFile`, {
                params: { file_id: largest.file_id },
                ...AXIOS_DEFAULTS,
            });
            const filePath = file.data?.result?.file_path;
            if (!filePath) throw new Error('Telegram profile picture path unavailable');
            return `https://api.telegram.org/file/bot${token}/${filePath}`;
        },
        getChatId: () => String(chatId),
        getMessageId: () => messageId
    };
}

// ============================================================
// 🔘 AUTO-CONVERT WHATSAPP BUTTONS TO TELEGRAM INLINE KEYBOARD
// ============================================================

async function sendTelegramButtons(chatId, text, buttons, replyToId = null) {
    const token = settings.telegram?.botToken?.trim();
    if (!token || !chatId) return false;

    try {
        const inlineKeyboard = [];
        let currentRow = [];

        for (const btn of buttons) {
            let label = 'Button';
            let actionData = 'none';
            let isUrl = false;

            // Auto-Parse WhatsApp Button Types
            if (btn.displayText) label = btn.displayText;
            else if (btn.buttonText?.displayText) label = btn.buttonText.displayText;
            else if (btn.display_text) label = btn.display_text;
            else if (btn.text) label = btn.text;

            if (btn.buttonId) actionData = btn.buttonId;
            else if (btn.id) actionData = btn.id;
            else if (btn.url) { actionData = btn.url; isUrl = true; }
            else if (btn.buttonParamsJson) {
                try {
                    const parsed = JSON.parse(btn.buttonParamsJson);
                    if (parsed.display_text) label = parsed.display_text;
                    if (parsed.url) { actionData = parsed.url; isUrl = true; }
                    else if (parsed.id) actionData = parsed.id;
                } catch (e) {}
            }

            if (!actionData || actionData === 'none') {
                actionData = `.${label.toLowerCase().replace(/\s+/g, '')}`;
            }

            const normalizedLabel = label.toLowerCase();
            const style = /cancel|delete|remove|disconnect|decline/.test(normalizedLabel)
                ? 'danger'
                : /confirm|agree|enable|start|pair|connect|yes/.test(normalizedLabel)
                    ? 'success'
                    : 'primary';
            const buttonObj = { text: label };
            if (isUrl) buttonObj.url = actionData;
            else {
                buttonObj.callback_data = actionData;
                buttonObj.style = style;
            }

            currentRow.push(buttonObj);
            if (currentRow.length === 2) {
                inlineKeyboard.push(currentRow);
                currentRow = [];
            }
        }
        if (currentRow.length > 0) inlineKeyboard.push(currentRow);

        const payload = {
            chat_id: String(chatId),
            text: text || 'Select an option:',
            reply_markup: { inline_keyboard: inlineKeyboard }
        };
        if (replyToId) payload.reply_to_message_id = replyToId;

        const res = await axios.post(`${TELEGRAM_BASE_URL(token)}/sendMessage`, payload, AXIOS_DEFAULTS);
        return res?.data?.ok === true;
    } catch (e) {
        logError('Telegram button delivery failed.');
        return await sendTelegramMessage(chatId, text, {}, replyToId);
    }
}

// ============================================================
// 📤 SMART MEDIA SENDER (Buffers, URLs, Streams & Local Files)
// ============================================================

async function sendTelegramMediaSmart(chatId, apiMethod, fileField, mediaSource, caption = '', replyToId = null, fileName = 'file') {
    const token = settings.telegram?.botToken?.trim();
    if (!token || !chatId || !mediaSource) return false;

    try {
        // Case 1: Simple URL string
        if (typeof mediaSource === 'string' && /^https?:\/\//i.test(mediaSource)) {
            const payload = {
                chat_id: String(chatId),
                [fileField]: mediaSource,
                caption: String(caption || '').slice(0, 1024)
            };
            if (replyToId) payload.reply_to_message_id = replyToId;

            const res = await axios.post(`${TELEGRAM_BASE_URL(token)}/${apiMethod}`, payload, AXIOS_DEFAULTS);
            return res?.data?.ok === true;
        }

        // Case 2: Buffer / Stream / Local Path Object { url: ... } or Direct Buffer
        const form = new FormData();
        form.append('chat_id', String(chatId));
        if (caption) form.append('caption', String(caption).slice(0, 1024));
        if (replyToId) form.append('reply_to_message_id', String(replyToId));

        let mediaData = mediaSource?.url || mediaSource;

        if (Buffer.isBuffer(mediaData)) {
            form.append(fileField, mediaData, { filename: `${fileName}.${getFileExtension(fileField)}` });
        } else if (typeof mediaData === 'string' && fs.existsSync(mediaData)) {
            form.append(fileField, fs.createReadStream(mediaData));
        } else if (typeof mediaData === 'string' && /^https?:\/\//i.test(mediaData)) {
            const response = await axios.get(mediaData, { responseType: 'arraybuffer' });
            form.append(fileField, Buffer.from(response.data), { filename: `${fileName}.${getFileExtension(fileField)}` });
        } else {
            logError(`Unsupported media format for ${fileField}`);
            return false;
        }

        const res = await axios.post(`${TELEGRAM_BASE_URL(token)}/${apiMethod}`, form, {
            headers: { ...form.getHeaders() },
            timeout: 120000
        });

        return res?.data?.ok === true;
    } catch (e) {
        logError(`Telegram media delivery failed (${apiMethod}).`);
        return false;
    }
}

function getFileExtension(field) {
    if (field === 'photo') return 'jpg';
    if (field === 'audio' || field === 'voice') return 'mp3';
    if (field === 'video') return 'mp4';
    return 'bin';
}

// ============================================================
// ⚡ EXECUTION ENGINE & COMMAND PARSER
// ============================================================

async function executeCommand(sock, chatId, message, commandText, actor = message?.from || {}) {
    try {
        const parsed = parseCommandText(commandText || '');
        if (!parsed) return false;

        const target = whatsappCommands.get(parsed.name);
        if (!target || typeof target.execute !== 'function') {
            logDebug(`Command .${parsed.name} haikupatikana.`);
            return false;
        }

        logInfo(`Executing command .${parsed.name}`);

        // Construct WhatsApp-like 'm' message object for Telegram
        const fakeMessage = {
            key: {
                remoteJid: String(chatId),
                fromMe: false,
                id: message.message_id
            },
            message: { conversation: commandText },
            chat: String(chatId),
            sender: String(actor?.id || chatId),
            pushName: actor?.first_name || 'Telegram User',
            reply: async (text) => sendTelegramMessage(chatId, text, {}, message.message_id)
        };

        const legacyArgumentOrder = new Set(['pair', 'status', 'unpair']);
        if (legacyArgumentOrder.has(parsed.name)) {
            await target.execute(sock, chatId, parsed.args || '', fakeMessage, {
                senderId: actor?.id || chatId,
                chatId,
                telegram: true,
            });
        } else {
            await target.execute(sock, chatId, fakeMessage, parsed.args || '', {
                senderId: message.from?.id || chatId,
                chatId,
                telegram: true,
            });
        }
        return true;
    } catch {
        logError('Telegram command execution failed.');
        return false;
    }
}

function normalizeCommandName(command) {
    if (typeof command !== 'string') return '';
    return command.trim().replace(/^[\/!.#]+/, '').toLowerCase();
}

function parseCommandText(text) {
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!trimmed) return null;

    let cleanText = trimmed;
    if (/^[/.!#]/.test(cleanText)) {
        cleanText = cleanText.slice(1);
    }

    const [rawCommand, ...rest] = cleanText.split(/\s+/);
    const name = normalizeCommandName(rawCommand);
    if (!name) return null;

    return {
        name,
        args: rest.join(' ').trim(),
        raw: trimmed
    };
}

function loadWhatsappCommands() {
    if (!fs.existsSync(COMMANDS_DIR)) return;

    const files = fs.readdirSync(COMMANDS_DIR).filter(f => f.endsWith('.js'));
    whatsappCommands.clear();

    for (const file of files) {
        try {
            const baseName = file.replace('.js', '');
            const filePath = path.join(COMMANDS_DIR, file);

            delete require.cache[require.resolve(filePath)];
            const cmdModule = require(filePath);

            let handler = null;
            if (typeof cmdModule === 'function') handler = cmdModule;
            else if (typeof cmdModule?.execute === 'function') handler = cmdModule.execute;
            else if (typeof cmdModule?.run === 'function') handler = cmdModule.run;
            else if (typeof cmdModule?.handler === 'function') handler = cmdModule.handler;
            else if (typeof cmdModule?.default === 'function') handler = cmdModule.default;
            else if (typeof cmdModule?.code === 'function') {
                handler = async (sock, chatId, message, args, options = {}) => cmdModule.code(
                    createCtx(sock, chatId, message, {
                        args: typeof args === 'string' ? args.trim().split(/\s+/).filter(Boolean) : args,
                        ...options,
                    }),
                );
            }

            if (handler) {
                const entry = { execute: handler };
                whatsappCommands.set(normalizeCommandName(baseName), entry);
                if (cmdModule.name) whatsappCommands.set(normalizeCommandName(cmdModule.name), entry);

                if (Array.isArray(cmdModule.alias || cmdModule.aliases)) {
                    (cmdModule.alias || cmdModule.aliases).forEach(a => {
                        whatsappCommands.set(normalizeCommandName(a), entry);
                    });
                }
            }
        } catch (e) {
            logError(`Imeshindwa ku-load command ${file}: ${e.message}`);
        }
    }
    logSuccess(`Zimepakiwa commands ${whatsappCommands.size} kikamilifu kwa ajili ya Telegram Bridge`);
}

// ============================================================
// 📤 TELEGRAM DIRECT SEND APIS
// ============================================================

async function sendTelegramMessage(chatId, text, options = {}, replyToMessageId = null) {
    const token = settings?.telegram?.botToken?.trim();
    if (!token || !chatId) return false;

    try {
        if (telegramBot) {
            const payload = { disable_web_page_preview: true, ...options };
            if (replyToMessageId) payload.reply_to_message_id = replyToMessageId;
            await telegramBot.api.sendMessage(String(chatId), String(text ?? '').slice(0, 4000), payload);
            return true;
        }

        const payload = {
            chat_id: String(chatId),
            text: String(text ?? '').slice(0, 4000),
            disable_web_page_preview: true,
            ...options
        };
        if (replyToMessageId) payload.reply_to_message_id = replyToMessageId;

        const res = await axios.post(`${TELEGRAM_BASE_URL(token)}/sendMessage`, payload, AXIOS_DEFAULTS);
        return res?.data?.ok === true;
    } catch {
        logError('Telegram message delivery failed.');
        return false;
    }
}

async function notifyTelegram(telegramId, text) {
    if (!telegramBot || !telegramId) return false;
    try {
        await telegramBot.api.sendMessage(String(telegramId), String(text).slice(0, 4000));
        return true;
    } catch {
        return false;
    }
}

module.exports = {
    startTelegramBot,
    stopTelegramBot,
    isTelegramBotRunning,
    isTelegramBotEnabled,
    sendTelegramMessage,
    notifyTelegram,
    sendTelegramButtons,
    executeCommand,
    loadWhatsappCommands
};
