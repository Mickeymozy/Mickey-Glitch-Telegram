const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const http = require('http');
const { spawnSync } = require('child_process');
const isOwnerOrSudo = require('../lib/isOwner');

const voipClients = new WeakMap();
const activeCalls = new WeakMap();
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.mov', '.webm', '.avi']);
const TEMP_DIR = path.join(os.tmpdir(), 'livecall-videos');

if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

function getFfmpegPath() {
    if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
    try { return require('ffmpeg-static') || 'ffmpeg'; } catch { return 'ffmpeg'; }
}

// Kagua video kwa ffmpeg kabla ya kuitumia (hii inanasa video mbovu mapema)
function validateVideoWithFfmpeg(filePath) {
    const ffmpegPath = getFfmpegPath();
    const check = spawnSync(ffmpegPath, ['-v', 'error', '-i', filePath, '-f', 'null', '-'], {
        timeout: 15000,
        encoding: 'utf8',
    });
    if (check.error) {
        throw new Error(`FFmpeg haipatikani: ${check.error.message}`);
    }
    if (check.status !== 0 || (check.stderr && check.stderr.trim())) {
        const msg = (check.stderr || '').trim().split('\n')[0] || 'video haisomeki';
        throw new Error(`Video ni mbovu au haisomeki: ${msg}`);
    }
}

// Pakua video kutoka link (http/https) kwenda faili la muda
function downloadVideo(url) {
    return new Promise((resolve, reject) => {
        let parsed;
        try { parsed = new URL(url); } catch { return reject(new Error('Link si sahihi.')); }
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            return reject(new Error('Link lazima ianze na http:// au https://'));
        }

        const ext = path.extname(parsed.pathname).toLowerCase() || '.mp4';
        if (!VIDEO_EXTENSIONS.has(ext)) {
            return reject(new Error('Link lazima iwe na video ya MP4, MKV, MOV, WEBM au AVI.'));
        }

        const fileName = `livecall_${Date.now()}${ext}`;
        const filePath = path.join(TEMP_DIR, fileName);
        const file = fs.createWriteStream(filePath);

        const client = parsed.protocol === 'https:' ? https : http;
        const req = client.get(url, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                file.close();
                fs.unlink(filePath, () => {});
                return downloadVideo(new URL(res.headers.location, url).toString())
                    .then(resolve).catch(reject);
            }
            if (res.statusCode !== 200) {
                file.close();
                fs.unlink(filePath, () => {});
                return reject(new Error(`Imeshindwa kupakua video (HTTP ${res.statusCode}).`));
            }
            res.pipe(file);
            file.on('finish', () => {
                file.close(() => resolve(filePath));
            });
        });

        req.on('error', (err) => {
            file.close();
            fs.unlink(filePath, () => {});
            reject(new Error(`Hitilafu ya mtandao: ${err.message}`));
        });

        req.setTimeout(120000, () => {
            req.destroy();
            file.close();
            fs.unlink(filePath, () => {});
            reject(new Error('Muda wa kupakua umeisha.'));
        });
    });
}

function resolveLocalVideoPath(file) {
    const videoPath = path.resolve(process.cwd(), file);
    const relativePath = path.relative(process.cwd(), videoPath);
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        throw new Error('Video lazima iwe ndani ya folder la project.');
    }
    if (!VIDEO_EXTENSIONS.has(path.extname(videoPath).toLowerCase())) {
        throw new Error('Tumia video ya MP4, MKV, MOV, WEBM au AVI.');
    }
    if (!fs.existsSync(videoPath) || !fs.statSync(videoPath).isFile()) {
        throw new Error(`Video haijapatikana: ${file}`);
    }
    return videoPath;
}

async function resolveVideoSource(source) {
    if (/^https?:\/\//i.test(source)) {
        const p = await downloadVideo(source);
        validateVideoWithFfmpeg(p);
        return p;
    }
    const p = resolveLocalVideoPath(source);
    validateVideoWithFfmpeg(p);
    return p;
}

async function getVoipClient(sock) {
    let client = voipClients.get(sock);
    if (client) return client;

    const ffmpegPath = getFfmpegPath();
    const ffmpegCheck = spawnSync(ffmpegPath, ['-version'], {
        stdio: 'ignore',
        timeout: 5000,
    });
    if (ffmpegCheck.error || ffmpegCheck.status !== 0) {
        throw new Error(`FFmpeg haipatikani: ${ffmpegCheck.error?.message || ffmpegPath}`);
    }

    const ffmpegDirectory = path.dirname(ffmpegPath);
    const pathEntries = (process.env.PATH || '').split(path.delimiter);
    if (!pathEntries.includes(ffmpegDirectory)) {
        process.env.PATH = [ffmpegDirectory, ...pathEntries].filter(Boolean).join(path.delimiter);
    }

    const baileys = await import('@whiskeysockets/baileys');
    const makeVoipClient = baileys.makeVoipClient || baileys.default?.makeVoipClient;
    if (typeof makeVoipClient !== 'function') {
        throw new Error('makeVoipClient haipatikani kwenye Baileys hii.');
    }

    client = await makeVoipClient(sock, { ffmpegPath });
    voipClients.set(sock, client);
    return client;
}

async function liveCallCommand(sock, chatId, message, args = []) {
    const senderId = message?.key?.participant || message?.key?.remoteJid || '';
    const allowed = Boolean(message?.key?.fromMe) || await isOwnerOrSudo(senderId, sock, chatId);
    if (!allowed) {
        await sock.sendMessage(chatId, {
            text: 'Command hii inapatikana kwa owner/sudo pekee.',
        }, { quoted: message });
        return;
    }

    const isGroup = String(chatId).endsWith('@g.us');
    if (!isGroup) {
        await sock.sendMessage(chatId, {
            text: '❌ `livecall` inafanya kazi kwenye vikundi pekee. Itumie ndani ya kikundi.',
        }, { quoted: message });
        return;
    }

    const input = Array.isArray(args)
        ? args.map(String)
        : String(args || '').trim().split(/\s+/).filter(Boolean);

    const first = String(input[0] || '');
    const controlActions = ['play', 'queue', 'skip', 'share', 'end', 'status'];
    const active = activeCalls.get(sock);
    let startedCall = null;
    let tempFile = null;

    try {
        if (controlActions.includes(first.toLowerCase()) && !/^https?:\/\//i.test(first)) {
            if (!active) {
                await sock.sendMessage(chatId, { text: 'Hakuna livecall inayoendelea.' }, { quoted: message });
                return;
            }

            const action = first.toLowerCase();

            if (action === 'play' || action === 'queue') {
                const sources = input.slice(1);
                if (!sources.length) throw new Error(`Taja video: .livecall ${action} <link|file>`);
                const paths = [];
                for (const s of sources) paths.push(await resolveVideoSource(s));
                if (action === 'play') {
                    active.call.playVideo(paths[0]);
                    await sock.sendMessage(chatId, { text: `🎬 Inacheza: ${path.basename(paths[0])}` }, { quoted: message });
                } else {
                    active.call.enqueueVideo(paths);
                    await sock.sendMessage(chatId, {
                        text: `📥 Video ${paths.length} zimeongezwa kwenye foleni. Zilizopo: ${active.call.queuedVideo()}`,
                    }, { quoted: message });
                }
                return;
            }

            if (action === 'skip') {
                active.call.skipVideo();
                await sock.sendMessage(chatId, { text: '⏭️ Video ya sasa imerukwa.' }, { quoted: message });
                return;
            }

            if (action === 'share') {
                const setting = String(input[1] || '').toLowerCase();
                if (!['on', 'off'].includes(setting)) throw new Error('Matumizi: .livecall share on|off');
                if (setting === 'on') await active.call.startScreenShare();
                else await active.call.stopScreenShare();
                await sock.sendMessage(chatId, { text: `🖥️ Screen sharing: ${setting}.` }, { quoted: message });
                return;
            }

            if (action === 'status') {
                await sock.sendMessage(chatId, {
                    text: `📞 Livecall kwenye kikundi\nInayocheza: ${active.call.nowPlayingVideo() || 'hakuna'}\nFoleni: ${active.call.queuedVideo()}`,
                }, { quoted: message });
                return;
            }

            active.call.end();
            await sock.sendMessage(chatId, { text: '📴 Inamaliza livecall...' }, { quoted: message });
            return;
        }

        let sourceIndex = 0;
        if (first.toLowerCase() === 'start') sourceIndex = 1;
        const source = input[sourceIndex];
        if (!source) {
            await sock.sendMessage(chatId, {
                text: 'Matumizi:\n.livecall <link.mp4>\n.livecall <link.mp4> start\n\nAmri za simu:\n.livecall play <link|file>\n.livecall queue <link|file>\n.livecall skip\n.livecall share on|off\n.livecall status\n.livecall end',
            }, { quoted: message });
            return;
        }

        if (active) {
            await sock.sendMessage(chatId, { text: '❌ Tayari kuna livecall inayoendelea. Tumia .livecall end kwanza.' }, { quoted: message });
            return;
        }

        await sock.sendMessage(chatId, { text: `⬇️ Inapakua na kukagua video...` }, { quoted: message });
        const videoPath = await resolveVideoSource(source);
        if (/^https?:\/\//i.test(source)) tempFile = videoPath;

        let call;
        try {
            const voip = await getVoipClient(sock);
            if (typeof voip.callGroup !== 'function') {
                throw new Error('API ya callGroup haipatikani kwenye Baileys hii. Sasisha baileys-voip.');
            }

            call = await voip.callGroup(chatId, { video: true, durationMs: 0 });
            startedCall = call;
            activeCalls.set(sock, { call, groupJid: chatId });

            call.on('ringing', () => {
                void sock.sendMessage(chatId, { text: '🔔 Livecall inaita wanachama wa kikundi...' }, { quoted: message }).catch(() => {});
            });
            call.on('connected', () => {
                void sock.sendMessage(chatId, { text: '✅ Livecall imeunganishwa.' }, { quoted: message }).catch(() => {});
            });
            call.on('participantJoin', (p) => console.log('[LIVECALL] Joined:', p?.jid));
            call.on('participantLeave', (p) => console.log('[LIVECALL] Left:', p?.jid));
            call.on('rosterUpdate', (r) => console.log('[LIVECALL] Roster:', r?.participants?.length));
            call.on('item', (item) => console.log('[LIVECALL] Media item:', item));
            call.on('playlist_ended', () => {
                console.log('[LIVECALL] Video playlist ended.');
                if (activeCalls.get(sock)?.call === call) call.end();
            });
            call.on('error', async (error) => {
                if (activeCalls.get(sock)?.call === call) activeCalls.delete(sock);
                console.error('[LIVECALL] Call error:', error?.message || error);
                await sock.sendMessage(chatId, { text: `❌ Livecall imekumbana na hitilafu: ${error?.message || 'kosa lisilojulikana'}.` }, { quoted: message }).catch(() => {});
            });

            const callEnded = call.waitForEnd();
            await sock.sendMessage(chatId, {
                text: `📞 Inaanzisha livecall kwenye kikundi hiki...\n🎬 Inacheza: ${path.basename(videoPath)}\nTumia .livecall end kumaliza.`,
            }, { quoted: message });
            call.playVideo(videoPath);

            void callEnded.then(async (reason) => {
                if (activeCalls.get(sock)?.call === call) activeCalls.delete(sock);
                if (tempFile) fs.unlink(tempFile, () => {});
                await sock.sendMessage(chatId, { text: `📴 Livecall imeisha (${reason}).` }).catch(() => {});
            }).catch(async (error) => {
                if (activeCalls.get(sock)?.call === call) activeCalls.delete(sock);
                if (tempFile) fs.unlink(tempFile, () => {});
                console.error('[LIVECALL] Call ended with error:', error?.message || error);
                await sock.sendMessage(chatId, { text: `❌ Livecall imeisha kwa hitilafu: ${error?.message || 'kosa lisilojulikana'}.` }).catch(() => {});
            });
        } catch (err) {
            if (activeCalls.get(sock)?.call === call) activeCalls.delete(sock);
            throw err;
        }
    } catch (error) {
        console.error('[LIVECALL] Command failed:', error?.message || error);
        if (tempFile) fs.unlink(tempFile, () => {});
        if (startedCall) {
            if (activeCalls.get(sock)?.call === startedCall) activeCalls.delete(sock);
            try { startedCall.end(); } catch {}
        }
        await sock.sendMessage(chatId, {
            text: `Imeshindikana kupiga Live Call: ${error?.message || 'hitilafu isiyojulikana'}.`,
        }, { quoted: message });
    }
}

liveCallCommand.name = 'livecall';
liveCallCommand.description = 'Livecall ya video kwenye kikundi kwa link ya MP4 (owner/sudo pekee)';
liveCallCommand.category = 'OWNER';
liveCallCommand.aliases = ['livecall'];

module.exports = liveCallCommand;