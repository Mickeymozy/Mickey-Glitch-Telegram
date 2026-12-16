const axios = require('axios');
const cheerio = require('cheerio');
const yts = require('yt-search');
const { AIRich, createCtx } = require('../lib/messageBuilder');

const MAX_VIDEO_BYTES = 64 * 1024 * 1024;
const AXIOS_DEFAULTS = {
    timeout: 30000,
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    }
};

async function downloadVideoBuffer(url, options = {}) {
    const response = await tryRequest(() => axios.get(url, {
        ...AXIOS_DEFAULTS,
        ...options,
        responseType: 'arraybuffer',
        maxContentLength: MAX_VIDEO_BYTES,
        maxBodyLength: MAX_VIDEO_BYTES
    }));
    const buffer = Buffer.from(response.data);
    if (!buffer.length) throw new Error('Downloaded video is empty');
    if (buffer.length > MAX_VIDEO_BYTES) throw new Error('Video exceeds the 64 MB limit');
    return buffer;
}

function parseDurationSeconds(duration) {
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
        return Math.floor(duration);
    }
    if (typeof duration !== 'string') return undefined;

    const parts = duration.trim().split(':');
    if (!parts.length || parts.length > 3 || parts.some(part => !/^\d+$/.test(part))) {
        const numeric = Number(duration);
        return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : undefined;
    }

    return parts.reduce((seconds, part) => seconds * 60 + Number(part), 0) || undefined;
}

async function tryRequest(getter, attempts = 2) {
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
        try {
            return await getter();
        } catch (err) {
            lastErr = err;
            if (i < attempts) await new Promise(r => setTimeout(r, 2000));
        }
    }
    throw lastErr;
}

function extractYoutubeVideoId(ytUrl) {
    if (!ytUrl) return '';

    if (ytUrl.includes('youtu.be/')) {
        return ytUrl.split('youtu.be/')[1].split('?')[0];
    }

    if (ytUrl.includes('youtube.com/watch')) {
        const urlParams = new URLSearchParams(ytUrl.split('?')[1]);
        return urlParams.get('v') || '';
    }

    return '';
}

// 1. API MPYA: ZiaUl API (Chanzo cha Kwanza)
async function getVideoFromZiaUlAPI(ytUrl) {
    const encodedUrl = encodeURIComponent(ytUrl);
    const apiUrl = `https://prexzyapis.com/download/ytmp4?url=${encodedUrl}`;

    try {
        const res = await tryRequest(() => axios.get(apiUrl, {
            ...AXIOS_DEFAULTS,
            headers: {
                ...AXIOS_DEFAULTS.headers,
                'accept': '*/*'
            }
        }));

        if (res.data?.status === true && res.data?.result?.downloadUrl) {
            const result = res.data.result;

            // Kupakua faili la MP4 kupitia downloadUrl
            return {
                buffer: await downloadVideoBuffer(result.downloadUrl),
                title: result.title || 'YouTube Video',
                thumbnail: result.thumbnail || '',
                quality: result.quality || '720p',
                duration: result.duration,
                source: 'ZiaUl API'
            };
        }
        throw new Error('ZiaUl API returned invalid structure or missing downloadUrl');
    } catch (err) {
        throw new Error(`ZiaUl API failed: ${err.message}`);
    }
}

// 2. YouTubeMP4 Scraper
class YouTubeMP4Downloader {
    constructor() {
        this.baseUrl = 'https://youtubemp4.to';
        this.headers = {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
            'Accept-Language': 'id-ID,id;q=0.9',
            Referer: `${this.baseUrl}/HAOT/`,
            Origin: this.baseUrl
        };
    }

    async fetchCookies() {
        try {
            const res = await axios.head(`${this.baseUrl}/HAOT/`, { headers: this.headers });
            return res.headers['set-cookie'] ? res.headers['set-cookie'].join('; ') : '';
        } catch {
            return '';
        }
    }

    async downloadVideo(url) {
        const cookies = await this.fetchCookies();
        const headers = {
            ...this.headers,
            Cookie: cookies,
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest'
        };

        try {
            const { data } = await axios.post(
                `${this.baseUrl}/download_ajax/`,
                new URLSearchParams({ url }).toString(),
                { headers }
            );
            return this.parseDownloadPage(data);
        } catch (error) {
            console.error('[VIDEO] [YouTubeMP4] ajax fetch failed:', error.message);
            return null;
        }
    }

    parseDownloadPage(data) {
        const $ = cheerio.load(data?.result || '');
        const title = $('.meta h2').text().trim() || 'Unknown';
        const thumbnail = $('.poster img').attr('src') || '';
        const duration = $('.meta .duration').text().trim() || '';
        const allFormats = [];

        $('.results-other table tbody tr').each((_, el) => {
            const qualityText = $(el).find('td').eq(0).text().trim();
            const sizeText = $(el).find('td').eq(1).text().trim();
            const linkUrl = $(el).find('td a').attr('href') || '';

            if (linkUrl) {
                allFormats.push({ quality: qualityText, size: sizeText, link: linkUrl });
            }
        });

        const audioFormats = allFormats.filter(f => /audio|mp3|kbps|kbit/i.test(f.quality));
        const videoFormats = allFormats.filter(f => {
            if (/audio|mp3|kbps|kbit/i.test(f.quality)) return false;
            const match = f.quality.match(/\d+/);
            if (match) return ['480', '720', '1080'].includes(match[0]);
            return false;
        });

        return { title, thumbnail, duration, audio: audioFormats[0] || null, video: videoFormats };
    }
}

async function getVideoFromYouTubeMP4Scraper(ytUrl) {
    const videoId = extractYoutubeVideoId(ytUrl);
    if (!videoId) throw new Error('Invalid YouTube URL for YouTubeMP4 scraper');

    const downloader = new YouTubeMP4Downloader();
    const result = await downloader.downloadVideo(ytUrl);

    const bestVideo = result?.video?.[0];
    if (!bestVideo?.link) {
        throw new Error('YouTubeMP4 scraper returned no video link');
    }

    return {
        buffer: await downloadVideoBuffer(bestVideo.link, { headers: AXIOS_DEFAULTS.headers }),
        title: result.title || 'Unknown Title',
        thumbnail: result.thumbnail,
        quality: bestVideo.quality || 'MP4',
        duration: result.duration,
        source: 'YouTubeMP4.to'
    };
}

// 3. Nayan AllDown API
async function getVideoFromAllDown(ytUrl) {
    const videoId = extractYoutubeVideoId(ytUrl);
    if (!videoId) throw new Error('Invalid URL');

    const apiUrl = `https://nayan-video-downloader.vercel.app/alldown?url=https://youtu.be/${videoId}`;

    try {
        const res = await tryRequest(() => axios.get(apiUrl, AXIOS_DEFAULTS));

        if (res.data?.status === true && res.data?.data) {
            const data = res.data.data;
            const videoUrl = data.high || data.low;

            if (!videoUrl) throw new Error('No video URL');

            return {
                buffer: await downloadVideoBuffer(videoUrl),
                title: data.title,
                thumbnail: data.thumbnail,
                duration: data.duration,
                source: 'Nayan AllDown'
            };
        }
        throw new Error('API response invalid');
    } catch (err) {
        throw new Error(`AllDown failed: ${err.message}`);
    }
}

// 4. Nayan YouTube API
async function getVideoFromYoutubeAPI(ytUrl) {
    const videoId = extractYoutubeVideoId(ytUrl);
    if (!videoId) throw new Error('Invalid URL');

    const apiUrl = `https://nayan-video-downloader.vercel.app/youtube?url=https://youtu.be/${videoId}`;

    try {
        const res = await tryRequest(() => axios.get(apiUrl, AXIOS_DEFAULTS));

        if (res.data?.status === true && res.data?.data?.data?.formats) {
            const formats = res.data.data.data.formats;
            const title = res.data.data.data.title;
            const thumbnail = res.data.data.data.thumbnail;
            const author = res.data.data.data.author;

            let bestVideo = null;
            let bestQuality = 0;

            const qualityPriority = {
                '2160p': 100, '1440p': 90, '1080p': 80,
                '720p': 70, '480p': 60, '360p': 50, '240p': 40, '144p': 30
            };

            for (const format of formats) {
                if (format.type === 'video_with_audio') {
                    let quality = format.quality || format.label || '';
                    let priority = 0;

                    for (const [q, p] of Object.entries(qualityPriority)) {
                        if (quality.includes(q)) {
                            priority = p;
                            break;
                        }
                    }

                    if (priority > bestQuality) {
                        bestQuality = priority;
                        bestVideo = format;
                    }
                }
            }

            if (bestVideo?.url) {
                return {
                    buffer: await downloadVideoBuffer(bestVideo.url),
                    title: title,
                    thumbnail: thumbnail,
                    author: author,
                    quality: bestVideo.quality || bestVideo.label,
                    duration: bestVideo.duration || res.data.data.data.duration,
                    source: 'Nayan YouTube API'
                };
            }
        }
        throw new Error('No video format with its audio track was found');
    } catch (err) {
        throw new Error(`YouTube API failed: ${err.message}`);
    }
}

// Function inayojaribu kupakua video ikianzia na ZiaUl API
async function getYoutubeVideo(ytUrl) {
    try {
        console.log('[VIDEO] Trying ZiaUl API (1st priority)...');
        return await getVideoFromZiaUlAPI(ytUrl);
    } catch (ziaUlErr) {
        console.log(`[VIDEO] ZiaUl API failed: ${ziaUlErr.message}, trying YouTubeMP4 scraper...`);
        try {
            return await getVideoFromYouTubeMP4Scraper(ytUrl);
        } catch (scraperErr) {
            console.log(`[VIDEO] YouTubeMP4 failed: ${scraperErr.message}, trying AllDown API...`);
            try {
                return await getVideoFromAllDown(ytUrl);
            } catch (allDownErr) {
                console.log(`[VIDEO] AllDown failed: ${allDownErr.message}, trying YouTube API...`);
                try {
                    return await getVideoFromYoutubeAPI(ytUrl);
                } catch (ytErr) {
                    throw new Error(`All download sources failed: ${ytErr.message}`);
                }
            }
        }
    }
}

// Video Command Function
async function videoCommand(sock, chatId, message, args = []) {
    try {
        const text = message.message?.conversation || message.message?.extendedTextMessage?.text || '';
        const query = Array.isArray(args) && args.length > 0 ? args.join(' ').trim() : text.split(' ').slice(1).join(' ').trim();

        if (!query) {
            return sock.sendMessage(chatId, { 
                text: '🎥 *Download Video*\n\n📝 .video song name\n🔗 .video youtube_url' 
            });
        }

        await sock.sendMessage(chatId, { react: { text: '🔍', key: message.key } });

        let videoUrl = query;
        let videoInfo = null;
        let thumbnailUrl = '';

        if (!query.includes('youtube.com') && !query.includes('youtu.be')) {
            const searchResults = await yts(query);
            const videos = searchResults?.videos;

            if (!videos || videos.length === 0) {
                await sock.sendMessage(chatId, { react: { text: '❌', key: message.key } });
                return sock.sendMessage(chatId, { text: '❌ Video not found' });
            }

            videoInfo = videos[0];
            videoUrl = videoInfo.url;
            thumbnailUrl = videoInfo.thumbnail;

            try {
                const ctx = createCtx(sock, chatId, message, { args });
                const rich = new AIRich(ctx.sock || sock);
                rich.addPost({
                    profile: thumbnailUrl,
                    title: videoInfo.title || 'YouTube Video',
                    username: 'Mickey',
                    verified: true,
                    caption: `🎥 *${videoInfo.title}*\n⏱️ ${videoInfo.timestamp} | 👤 ${videoInfo.author.name}\n👁️ ${(videoInfo.views || 0).toLocaleString()}\n\n⬇️ Downloading video...`,
                    thumbnail: thumbnailUrl,
                    url: videoUrl,
                    source_app: 'YOUTUBE'
                });
                await rich.send(chatId, { quoted: message });
            } catch (e) {
                console.error('[AIRich Error]:', e.message);
            }
        } else {
            await sock.sendMessage(chatId, { text: '⬇️ Processing video...' });
        }

        const processMsg = await sock.sendMessage(chatId, { text: '⏳ Loading...' });

        const videoData = await getYoutubeVideo(videoUrl);

        await sock.sendMessage(chatId, { delete: processMsg.key });

        if (videoData.thumbnail && !thumbnailUrl) {
            try {
                const ctx = createCtx(sock, chatId, message, { args });
                const rich = new AIRich(ctx.sock || sock);
                rich.addPost({
                    profile: videoData.thumbnail,
                    title: videoData.title || 'YouTube Video',
                    username: 'Mickey',
                    verified: true,
                    caption: `🎥 *${videoData.title.substring(0, 50)}*\n🎚️ ${videoData.quality || 'HD'}\n📡 ${videoData.source}`,
                    thumbnail: videoData.thumbnail,
                    url: videoUrl,
                    source_app: 'YOUTUBE'
                });
                await rich.send(chatId, { quoted: message });
            } catch (e) {
                console.error('[AIRich Error]:', e.message);
            }
        }

        const title = String(videoData.title || 'YouTube Video');
        const durationSeconds = parseDurationSeconds(videoData.duration || videoInfo?.timestamp);
        const videoMessage = {
            video: videoData.buffer,
            mimetype: 'video/mp4',
            caption: `✅ *${title.substring(0, 50)}*\n📡 ${videoData.source}`,
            fileName: `${title.substring(0, 40)}.mp4`,
            ...(durationSeconds ? { seconds: durationSeconds } : {})
        };

        await sock.sendMessage(chatId, videoMessage, { quoted: message });
        await sock.sendMessage(chatId, { react: { text: '✅', key: message.key } });

    } catch (err) {
        console.error('[VIDEO Error Details]:', err);
        await sock.sendMessage(chatId, { react: { text: '❌', key: message.key } });
        await sock.sendMessage(chatId, { text: `❌ Error: ${err.message || 'Try again later'}` });
    }
}

async function handleVideoDownload(sock, chatId, ytUrl, message) {
    try {
        await sock.sendMessage(chatId, { react: { text: '📥', key: message.key } });

        const videoData = await getYoutubeVideo(ytUrl);
        const durationSeconds = parseDurationSeconds(videoData.duration);

        await sock.sendMessage(chatId, {
            video: videoData.buffer,
            mimetype: 'video/mp4',
            caption: `✅ Video ready!\n> Mickey Glitch`,
            ...(durationSeconds ? { seconds: durationSeconds } : {})
        }, { quoted: message });

        await sock.sendMessage(chatId, { react: { text: '✅', key: message.key } });
    } catch (e) {
        await sock.sendMessage(chatId, { text: "❌ Download failed: " + e.message }, { quoted: message });
    }
}

async function handleAudioDownload(sock, chatId, ytUrl, message) {
    try {
        await sock.sendMessage(chatId, { react: { text: '📥', key: message.key } });

        const { getYoutubeAudio } = require('./play.js');
        const audioData = await getYoutubeAudio(ytUrl);

        await sock.sendMessage(chatId, {
            audio: audioData.buffer,
            mimetype: 'audio/mp4',
            ptt: false
        }, { quoted: message });

        await sock.sendMessage(chatId, { react: { text: '✅', key: message.key } });
    } catch (e) {
        await sock.sendMessage(chatId, { text: "❌ Download failed: " + e.message }, { quoted: message });
    }
}

module.exports = videoCommand;
module.exports.handleAudioDownload = handleAudioDownload;
module.exports.handleVideoDownload = handleVideoDownload;
module.exports.getYoutubeVideo = getYoutubeVideo;
module.exports.parseDurationSeconds = parseDurationSeconds;
