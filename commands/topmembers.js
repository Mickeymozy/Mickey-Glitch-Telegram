const fs = require('fs');
const path = require('path');
const dataFilePath = path.join(__dirname, '..', 'data', 'messageCount.json');

let messageCountCache = null;
let saveTimer = null;
let saveInProgress = false;
let saveRequested = false;

function loadMessageCounts() {
    if (messageCountCache) return messageCountCache;

    try {
        messageCountCache = fs.existsSync(dataFilePath)
            ? JSON.parse(fs.readFileSync(dataFilePath, 'utf8'))
            : {};
    } catch (error) {
        console.error('[MessageCount] Failed to load counts:', error.message);
        messageCountCache = {};
    }
    return messageCountCache;
}

function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void saveMessageCounts();
    }, 1000);
    saveTimer.unref?.();
}

async function saveMessageCounts() {
    if (saveInProgress) {
        saveRequested = true;
        return;
    }

    saveInProgress = true;
    try {
        let latestData = {};
        try {
            latestData = JSON.parse(await fs.promises.readFile(dataFilePath, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }

        const messageCounts = loadMessageCounts();
        for (const [groupId, members] of Object.entries(messageCounts)) {
            if (groupId === 'isPublic' || !members || typeof members !== 'object' || Array.isArray(members)) continue;
            latestData[groupId] = { ...(latestData[groupId] || {}), ...members };
        }

        const tempPath = `${dataFilePath}.${process.pid}.tmp`;
        await fs.promises.writeFile(tempPath, JSON.stringify(latestData, null, 2));
        await fs.promises.rename(tempPath, dataFilePath);
    } catch (error) {
        console.error('[MessageCount] Failed to save counts:', error.message);
    } finally {
        saveInProgress = false;
        if (saveRequested) {
            saveRequested = false;
            scheduleSave();
        }
    }
}

function incrementMessageCount(groupId, userId) {
    const messageCounts = loadMessageCounts();

    if (!messageCounts[groupId]) {
        messageCounts[groupId] = {};
    }

    if (!messageCounts[groupId][userId]) {
        messageCounts[groupId][userId] = 0;
    }

    messageCounts[groupId][userId] += 1;

    scheduleSave();
}

function topMembers(sock, chatId, isGroup) {
    if (!isGroup) {
        sock.sendMessage(chatId, { text: 'This command is only available in group chats.' });
        return;
    }

    const messageCounts = loadMessageCounts();
    const groupCounts = messageCounts[chatId] || {};

    const sortedMembers = Object.entries(groupCounts)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 5); // Get top 5 members

    if (sortedMembers.length === 0) {
        sock.sendMessage(chatId, { text: 'No message activity recorded yet.' });
        return;
    }

    let message = '🏆 Top Members Based on Message Count:\n\n';
    sortedMembers.forEach(([userId, count], index) => {
        message += `${index + 1}. @${userId.split('@')[0]} - ${count} messages\n`;
    });

    sock.sendMessage(chatId, { text: message, mentions: sortedMembers.map(([userId]) => userId) });
}

module.exports = { incrementMessageCount, topMembers };
