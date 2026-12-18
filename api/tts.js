/**
 * Vercel Serverless TTS Audio Proxy (/api/tts)
 * Trả về luồng MP3 (audio/mpeg) chuẩn có hỗ trợ HTTP 206 Range Requests
 * để HTML5 <audio> trên iOS Safari / PWA phát qua kênh Media Playback
 * (vượt qua nút gạt im lặng iPhone giống YouTube) và không bị lỗi CORS/Referer.
 */

const MAX_TEXT_LENGTH = 500;
const MAX_CHUNK_LENGTH = 180;
const MAX_CHUNKS = 3;
const MAX_MEMORY_CACHE_ITEMS = 250;

// In-memory LRU cache trong warm Vercel instance:
// Tránh gọi Google TTS 2 lần khi Safari iOS gửi Range: bytes=0-1 rồi Range: bytes=0-...
const memoryAudioCache = new Map();

function getCachedAudio(cacheKey) {
    if (!memoryAudioCache.has(cacheKey)) return null;
    const val = memoryAudioCache.get(cacheKey);
    memoryAudioCache.delete(cacheKey);
    memoryAudioCache.set(cacheKey, val);
    return val;
}

function setCachedAudio(cacheKey, buffer) {
    if (memoryAudioCache.has(cacheKey)) {
        memoryAudioCache.delete(cacheKey);
    } else if (memoryAudioCache.size >= MAX_MEMORY_CACHE_ITEMS) {
        const oldestKey = memoryAudioCache.keys().next().value;
        if (oldestKey !== undefined) memoryAudioCache.delete(oldestKey);
    }
    memoryAudioCache.set(cacheKey, buffer);
}

const UPSTREAM_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    'Accept': 'audio/mpeg, audio/*;q=0.9, */*;q=0.8'
};

function sanitizeText(raw) {
    return String(raw || '')
        .replace(/[/\\|]+/g, ' ')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_TEXT_LENGTH);
}

function splitIntoChunks(text, maxLen = MAX_CHUNK_LENGTH, maxChunks = MAX_CHUNKS) {
    if (text.length <= maxLen) return [text];

    const chunks = [];
    let remaining = text;

    while (remaining.length > 0 && chunks.length < maxChunks) {
        if (remaining.length <= maxLen) {
            chunks.push(remaining);
            break;
        }

        const slice = remaining.slice(0, maxLen);
        let cutIdx = Math.max(
            slice.lastIndexOf('. '),
            slice.lastIndexOf('? '),
            slice.lastIndexOf('! '),
            slice.lastIndexOf(', '),
            slice.lastIndexOf('; ')
        );
        if (cutIdx < Math.floor(maxLen * 0.4)) {
            cutIdx = slice.lastIndexOf(' ');
        }
        if (cutIdx < 1) {
            cutIdx = maxLen;
        } else {
            cutIdx += 1;
        }

        chunks.push(remaining.slice(0, cutIdx).trim());
        remaining = remaining.slice(cutIdx).trim();
    }

    return chunks.filter(Boolean);
}

async function fetchChunkMp3(chunk, lang) {
    const encoded = encodeURIComponent(chunk);
    const endpoints = [
        `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=${encodeURIComponent(lang)}&q=${encoded}`,
        `https://translate.google.com/translate_tts?ie=UTF-8&tl=${encodeURIComponent(lang)}&client=tw-ob&q=${encoded}`
    ];

    let lastError = null;
    for (const url of endpoints) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 7000);
        try {
            const upstream = await fetch(url, {
                method: 'GET',
                headers: UPSTREAM_HEADERS,
                redirect: 'follow',
                signal: controller.signal
            });
            clearTimeout(timer);

            if (!upstream.ok) {
                lastError = new Error(`Upstream HTTP ${upstream.status}`);
                continue;
            }

            const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
            const arrayBuf = await upstream.arrayBuffer();
            const buf = Buffer.from(arrayBuf);

            if (buf.length > 64 && (contentType.includes('audio') || contentType.includes('mpeg') || contentType.includes('octet-stream'))) {
                return buf;
            }
            lastError = new Error(`Invalid audio payload (${contentType}, ${buf.length} bytes)`);
        } catch (err) {
            clearTimeout(timer);
            lastError = err;
        }
    }

    throw lastError || new Error('All TTS upstream providers failed');
}

module.exports = async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range');

    if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
    }

    let query = req.query;
    if (!query || (!query.q && req.url && req.url.includes('?'))) {
        const parsed = new URL(req.url, 'http://localhost');
        query = { q: parsed.searchParams.get('q'), tl: parsed.searchParams.get('tl') };
    }
    const text = sanitizeText(query && query.q);
    if (!text) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Missing query parameter q' }));
        return;
    }

    const rawLang = String(query.tl || 'en').trim();
    const lang = /^[a-zA-Z]{2,5}(-[a-zA-Z]{2,4})?$/.test(rawLang) ? rawLang : 'en';

    try {
        const cacheKey = `${lang.toLowerCase()}::${text}`;
        let audioBuffer = getCachedAudio(cacheKey);
        if (!audioBuffer) {
            const chunks = splitIntoChunks(text);
            const buffers = chunks.length === 1
                ? [await fetchChunkMp3(chunks[0], lang)]
                : await Promise.all(chunks.map(chunk => fetchChunkMp3(chunk, lang)));
            audioBuffer = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
            setCachedAudio(cacheKey, audioBuffer);
        }
        const totalLength = audioBuffer.length;

        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');

        // Bắt buộc hỗ trợ HTTP 206 Partial Content cho Safari iOS (<audio> luôn gửi Range: bytes=0-1 trước)
        const rangeHeader = req.headers && req.headers.range;
        if (rangeHeader && typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
            if (!match) {
                res.statusCode = 416;
                res.setHeader('Content-Range', `bytes */${totalLength}`);
                res.end();
                return;
            }

            let start = match[1] === '' ? 0 : parseInt(match[1], 10);
            let end = match[2] === '' ? totalLength - 1 : parseInt(match[2], 10);

            if (match[1] === '' && match[2] !== '') {
                const suffixLen = parseInt(match[2], 10);
                start = Math.max(0, totalLength - suffixLen);
                end = totalLength - 1;
            }

            if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= totalLength || start > end) {
                res.statusCode = 416;
                res.setHeader('Content-Range', `bytes */${totalLength}`);
                res.end();
                return;
            }

            end = Math.min(end, totalLength - 1);
            const sliced = audioBuffer.subarray(start, end + 1);

            res.statusCode = 206;
            res.setHeader('Content-Range', `bytes ${start}-${end}/${totalLength}`);
            res.setHeader('Content-Length', String(sliced.length));
            if (req.method === 'HEAD') {
                res.end();
            } else {
                res.end(sliced);
            }
            return;
        }

        res.statusCode = 200;
        res.setHeader('Content-Length', String(totalLength));
        if (req.method === 'HEAD') {
            res.end();
        } else {
            res.end(audioBuffer);
        }
    } catch (err) {
        console.error('TTS proxy error:', err);
        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ error: 'TTS upstream unavailable' }));
    }
};
