const fs = require('fs/promises');
const path = require('path');
const isOwnerOrSudo = require('../lib/isOwner');
const storage = require('../lib/storage');

const CONFIG_FILE = path.join(__dirname, '../data/autoStatus.json');
const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    viewEnabled: true,
    likeEnabled: true,
    forwardEnabled: false,
    forwardNumber: ''
});

const GREEN_HEART = '💚';

let configCache = null;
const processedStatusIds = new Set();

async function loadConfig() {
    if (configCache) return configCache;
    try {
        const data = await fs.readFile(CONFIG_FILE, 'utf8');
        configCache = { ...DEFAULT_CONFIG, ...JSON.parse(data) };
    } catch (err) {
        configCache = { ...DEFAULT_CONFIG };
        await saveConfig(configCache);
    }
    return configCache;
}

async function saveConfig(updates) {
    configCache = { ...configCache, ...updates };
    try {
        await fs.mkdir(path.dirname(CONFIG_FILE), { recursive: true });
        await fs.writeFile(CONFIG_FILE, JSON.stringify(configCache, null, 2), 'utf8');
    } catch (err) {
        console.error('[AutoStatus] Save failed:', err.message);
    }
}

function getStatusEmoji() {
    return GREEN_HEART;
}

function getStatusType(mimetype) {
    if (!mimetype) return '📝 TEXT';
    if (mimetype.startsWith('image/')) return '🖼️ IMAGE';
    if (mimetype.startsWith('video/')) return '🎥 VIDEO';
    if (mimetype.startsWith('audio/')) return '🎵 AUDIO';
    return '📄 DOC';
}

function formatFileSize(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1048576).toFixed(1) + ' MB';
}

async function autoView(sock, statusKey) {
    if (!statusKey?.id) return;
    try {
        await sock.readMessages([statusKey]);
    } catch (err) {
        console.error(`[AutoView] Failed:`, err.message);
    }
}

async function autoLike(sock, statusKey) {
    if (!statusKey?.id || !statusKey?.participant) return;
    try {
        await sock.sendMessage('status@broadcast', {
            react: { text: getStatusEmoji(), key: statusKey }
        }, { statusJidList: [statusKey.participant] });
    } catch (err) {
        console.error('[AutoLike] Failed:', err.message);
    }
}

async function forwardStatusToBot(sock, statusKey, fullMessage, botNumber) {
    if (!statusKey?.id) return null;
    
    try {
        const cfg = await loadConfig();
        const targetNumber = botNumber || cfg.forwardNumber;
        if (!targetNumber) return null;

        const senderJid = statusKey.participant;
        const senderName = senderJid.split('@')[0];
        const message = fullMessage.message;
        if (!message) return null;

        // Extract metadata
        let mimetype = null;
        let caption = '';
        if (message.imageMessage) { mimetype = message.imageMessage.mimetype; caption = message.imageMessage.caption; }
        else if (message.videoMessage) { mimetype = message.videoMessage.mimetype; caption = message.videoMessage.caption; }
        else if (message.audioMessage) { mimetype = message.audioMessage.mimetype; }
        else if (message.documentMessage) { mimetype = message.documentMessage.mimetype; caption = message.documentMessage.caption; }
        else if (message.conversation) { caption = message.conversation; }

        const statusType = getStatusType(mimetype);
        const shortId = statusKey.id.slice(-6);

        const headerText = `✨ *STATUS UPDATE*\n👤 @${senderName}\n📁 ${statusType} (${shortId})\n💬 ${caption || 'No caption'}\n───`;

        // Method 1: Try Native Forward (Fastest & saves data)
        if (sock.copyNForward && (message.imageMessage || message.videoMessage || message.audioMessage || message.documentMessage)) {
            try {
                await sock.sendMessage(targetNumber, { text: headerText, mentions: [senderJid] });
                await sock.copyNForward(targetNumber, fullMessage, false);
                return true;
            } catch (fwdErr) {
                console.log('[AutoForward] Native forward failed, falling back to download...');
            }
        }

        // Method 2: Fallback to manual download if native forward fails or it's text
        if (message.conversation) {
            await sock.sendMessage(targetNumber, { text: headerText, mentions: [senderJid] });
            return true;
        }

        const mediaBuffer = await sock.downloadMediaMessage(fullMessage);
        if (!mediaBuffer) return null;

        const mediaSize = formatFileSize(mediaBuffer.length);
        const forwardCaption = `${headerText}\n📊 Size: ${mediaSize}`;

        const msgOptions = { caption: forwardCaption, mentions: [senderJid] };
        if (message.imageMessage) msgOptions.image = mediaBuffer;
        else if (message.videoMessage) msgOptions.video = mediaBuffer;
        else if (message.audioMessage) { msgOptions.audio = mediaBuffer; msgOptions.mimetype = mimetype; delete msgOptions.caption; }
        else if (message.documentMessage) { 
            msgOptions.document = mediaBuffer; 
            msgOptions.mimetype = mimetype; 
            msgOptions.fileName = `status_${senderName}.${mimetype.split('/')[1]}`; 
        }

        await sock.sendMessage(targetNumber, msgOptions);
        if (message.audioMessage) {
            await sock.sendMessage(targetNumber, { text: `👆 Audio from @${senderName}`, mentions: [senderJid] });
        }
        return true;

    } catch (err) {
        console.error('[AutoForward] Failed:', err.message);
        return null;
    }
}

async function handleStatusUpdate(sock, ev, botNumber, sessionSettings = null) {
    const cfg = sessionSettings ? {
        enabled: Boolean(sessionSettings.auto_view_status || sessionSettings.auto_like_status || sessionSettings.auto_forward_status),
        viewEnabled: Boolean(sessionSettings.auto_view_status),
        likeEnabled: Boolean(sessionSettings.auto_like_status),
        forwardEnabled: Boolean(sessionSettings.auto_forward_status),
        forwardNumber: sessionSettings.status_forward_number || '',
    } : await loadConfig();
    const shouldBeEnabled = cfg.viewEnabled || cfg.likeEnabled || cfg.forwardEnabled;
    
    if (cfg.enabled !== shouldBeEnabled) {
        await saveConfig({ enabled: shouldBeEnabled });
        cfg.enabled = shouldBeEnabled;
    }

    if (!cfg.enabled) return;

    const liveMessages = Array.isArray(ev.messages) ? ev.messages : ev.message ? [ev.message] : [ev];

    const statusMessages = liveMessages.filter((liveMessage) => liveMessage?.key?.remoteJid === 'status@broadcast');
    const batchSize = 5;
    for (let index = 0; index < statusMessages.length; index += batchSize) {
        const batch = statusMessages.slice(index, index + batchSize);
        await Promise.allSettled(batch.map(async (liveMessage) => {
        const statusKey = liveMessage?.key?.remoteJid === 'status@broadcast'
            ? liveMessage.key
            : (liveMessage?.key?.remoteJid ? null : null);
        const fullMessage = statusKey ? liveMessage : null;

        const scopedStatusId = `${sock.sessionId || 'legacy'}:${statusKey?.id || ''}`;
        if (!statusKey?.id || processedStatusIds.has(scopedStatusId)) return;
        await processStatusMessage(sock, statusKey, fullMessage, botNumber, cfg, scopedStatusId);
        }));
    }
}

async function processStatusMessage(sock, statusKey, fullMessage, botNumber, cfg, scopedStatusId) {
    const statusOwner = String(statusKey.participant || '').replace(/:\d+(?=@)/, '');
    const ownJid = String(sock.user?.id || '').replace(/:\d+(?=@)/, '');
    if (statusOwner && statusOwner === ownJid) return;

    processedStatusIds.add(scopedStatusId);

    if (processedStatusIds.size > 1000) {
        const arr = Array.from(processedStatusIds);
        processedStatusIds.clear();
        arr.slice(-500).forEach(id => processedStatusIds.add(id));
    }

    const promises = [];
    if (cfg.viewEnabled) promises.push(autoView(sock, statusKey));
    if (cfg.likeEnabled) promises.push(autoLike(sock, statusKey));
    if (cfg.forwardEnabled && fullMessage) promises.push(forwardStatusToBot(sock, statusKey, fullMessage, botNumber));

    if (promises.length > 0) await Promise.allSettled(promises);
}

async function autoStatusCommand(sock, chatId, msg, args = [], botNumber = null) {
    try {
        const sender = msg.key.participant || msg.key.remoteJid;
        const isAllowed = msg.key.fromMe || (await isOwnerOrSudo(sender, sock, chatId));
        if (!isAllowed) return;

        const sub = (args[0] || '').toLowerCase();
        const option = (args[1] || '').toLowerCase();
        const managedSession = sock.sessionId ? storage.getSessionSettings(sock.sessionId) : null;

        if (managedSession) {
            if (sub === 'on' || sub === 'off') {
                const enabled = sub === 'on';
                storage.updateSessionSettings(sock.sessionId, {
                    auto_view_status: enabled,
                    auto_like_status: enabled,
                    auto_forward_status: false,
                });
                return sock.sendMessage(chatId, { text: `✅ *Auto Status:* ${enabled ? 'ON' : 'OFF'}` });
            }
            if (['view', 'like', 'forward'].includes(sub) && ['on', 'off'].includes(option)) {
                const column = { view: 'auto_view_status', like: 'auto_like_status', forward: 'auto_forward_status' }[sub];
                storage.updateSessionSettings(sock.sessionId, { [column]: option === 'on' });
                return sock.sendMessage(chatId, { text: `✨ *Auto ${sub.toUpperCase()}:* ${option.toUpperCase()}` });
            }
            if (sub === 'setnumber' && option) {
                const number = option.replace(/\D/g, '');
                if (!/^\d{8,15}$/.test(number)) {
                    return sock.sendMessage(chatId, { text: 'Tumia namba halali yenye country code.' });
                }
                storage.updateSessionSettings(sock.sessionId, { status_forward_number: `${number}@s.whatsapp.net` });
                return sock.sendMessage(chatId, { text: '✅ *Status forward number saved for this account.*' });
            }
            const current = storage.getSessionSettings(sock.sessionId);
            return sock.sendMessage(chatId, {
                text: `📊 *AUTO STATUS*\n• View: ${current.auto_view_status ? 'ON' : 'OFF'}\n• Like: ${current.auto_like_status ? 'ON' : 'OFF'}\n• Forward: ${current.auto_forward_status ? 'ON' : 'OFF'}\n• Target: ${(current.status_forward_number || botNumber || 'Not Set').split('@')[0]}\n\n.autostatus on | off\n.autostatus view|like|forward on|off\n.autostatus setnumber <number>`
            });
        }

        if (sub === 'on') {
            await saveConfig({ enabled: true, viewEnabled: true, likeEnabled: true, forwardEnabled: true });
            return sock.sendMessage(chatId, { text: '✅ *Auto Status:* ON (All features active)' });
        }

        if (sub === 'off') {
            await saveConfig({ enabled: false, viewEnabled: false, likeEnabled: false, forwardEnabled: false });
            return sock.sendMessage(chatId, { text: '❌ *Auto Status:* OFF' });
        }

        if (['view', 'like', 'forward'].includes(sub)) {
            if (option === 'on' || option === 'off') {
                const state = option === 'on';
                const updates = {};
                updates[`${sub}Enabled`] = state;
                await saveConfig(updates);

                const nCfg = await loadConfig();
                const shouldEnable = nCfg.viewEnabled || nCfg.likeEnabled || nCfg.forwardEnabled;
                if (nCfg.enabled !== shouldEnable) await saveConfig({ enabled: shouldEnable });

                return sock.sendMessage(chatId, { text: `✨ *Auto ${sub.toUpperCase()}:* ${state ? 'ON' : 'OFF'}` });
            }
        }

        if (sub === 'setnumber' && option) {
            const newBotNumber = option.includes('@') ? option : `${option}@s.whatsapp.net`;
            await saveConfig({ forwardNumber: newBotNumber });
            return sock.sendMessage(chatId, { text: `✅ *Forward Number Set:* ${option}` });
        }

        // Show simplified status text
        const cfg = await loadConfig();
        const target = cfg.forwardNumber || botNumber || 'Not Set';
        
        let statusText = `📊 *AUTO STATUS*\n`;
        statusText += `• Status: ${cfg.enabled ? '🟢 ON' : '🔴 OFF'}\n`;
        statusText += `• View: ${cfg.viewEnabled ? '✅' : '❌'}\n`;
        statusText += `• Like: ${cfg.likeEnabled ? `✅ ${GREEN_HEART}` : '❌'}\n`;
        statusText += `• Forward: ${cfg.forwardEnabled ? '✅' : '❌'}\n`;
        statusText += `• Target: ${target.split('@')[0]}\n\n`;
        statusText += `💡 *Commands:*\n`;
        statusText += `⚡ _.autostatus on | off_\n`;
        statusText += `⚙️ _.autostatus [view/like/forward] on/off_\n`;
        statusText += `📱 _.autostatus setnumber [number]_`;

        return sock.sendMessage(chatId, { text: statusText });

    } catch (err) {
        console.error('[AutoStatus] Command error', err.message);
        return sock.sendMessage(chatId, { text: `❌ *Error:* ${err.message}` });
    }
}

module.exports = {
    autoStatusCommand,
    handleAutoStatus: handleStatusUpdate,
    autoLike,
    autoView,
    forwardStatusToBot
};
