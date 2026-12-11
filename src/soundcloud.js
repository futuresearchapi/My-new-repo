'use strict';

// Resolve a SoundCloud track link to an MP3 the song player can read.
//
// SoundCloud has no public API key. The web player fetches one `client_id`
// from its JavaScript bundles, so this does the same, resolves the track, and
// downloads the progressive (128 kbps MP3) stream.

const MAX_BYTES = 10 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/120.0 Safari/537.36';

let cachedClientId = null;

function isSoundCloud(url) {
    try {
        const host = new URL(url).hostname.replace(/^m\./, '');
        return host === 'soundcloud.com' || host === 'on.soundcloud.com';
    } catch {
        return false;
    }
}

async function getClientId() {
    if (cachedClientId) return cachedClientId;
    const page = await fetch('https://soundcloud.com/', { headers: { 'user-agent': USER_AGENT } });
    if (!page.ok) throw new Error(`SoundCloud answered ${page.status}`);
    const html = await page.text();

    const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(match => match[1]);
    for (const src of scripts) {
        let script;
        try {
            script = await fetch(src, { headers: { 'user-agent': USER_AGENT } });
        } catch {
            continue;
        }
        if (!script.ok) continue;
        const text = await script.text();
        const match = /client_id\s*[:=]\s*"([A-Za-z0-9]{20,})"/.exec(text)
            || /client_id=([A-Za-z0-9]{20,})/.exec(text);
        if (match) {
            cachedClientId = match[1];
            return cachedClientId;
        }
    }
    throw new Error('Could not find the SoundCloud client id');
}

async function trackInfo(url, clientId) {
    const api = 'https://api-v2.soundcloud.com/resolve?url='
        + encodeURIComponent(url) + '&client_id=' + encodeURIComponent(clientId);
    const response = await fetch(api, { headers: { 'user-agent': USER_AGENT } });
    if (!response.ok) throw new Error(`SoundCloud resolve answered ${response.status}`);
    return response.json();
}

// SoundCloud no longer gives MP3 for most tracks: it gives an HLS playlist of
// fragmented MP4 (AAC) segments. Join the init segment and all media segments
// into one MP4 buffer; the audio decoder reads that as a normal file.
async function loadHls(transcodingUrl, clientId) {
    const info = await fetch(transcodingUrl + (transcodingUrl.includes('?') ? '&' : '?')
        + 'client_id=' + encodeURIComponent(clientId), { headers: { 'user-agent': USER_AGENT } });
    if (!info.ok) throw new Error(`SoundCloud stream answered ${info.status}`);
    const playlistUrl = (await info.json())?.url;
    if (!playlistUrl) throw new Error('SoundCloud did not give a stream URL');

    const playlist = await fetch(playlistUrl, { headers: { 'user-agent': USER_AGENT } });
    if (!playlist.ok) throw new Error(`SoundCloud playlist answered ${playlist.status}`);
    const text = await playlist.text();
    const lines = text.split('\n').map(line => line.trim()).filter(Boolean);

    const initUri = lines.map(line => /#EXT-X-MAP:.*URI="([^"]+)"/.exec(line)).find(Boolean)?.[1];
    const segments = lines.filter(line => !line.startsWith('#'));
    if (!initUri && !segments.length) throw new Error('SoundCloud playlist was empty');

    const parts = [];
    let total = 0;
    const grab = async uri => {
        const response = await fetch(new URL(uri, playlistUrl).href, { headers: { 'user-agent': USER_AGENT } });
        if (!response.ok) throw new Error(`SoundCloud segment answered ${response.status}`);
        const part = Buffer.from(await response.arrayBuffer());
        total += part.length;
        if (total > MAX_BYTES) throw new Error('That SoundCloud track is too large');
        parts.push(part);
    };
    if (initUri) await grab(initUri);
    for (const segment of segments) await grab(segment);

    return { bytes: Buffer.concat(parts), name: 'soundcloud.mp4' };
}

// Return { bytes, name } for a SoundCloud track URL.
async function loadSoundCloud(url) {
    const clientId = await getClientId();
    // Mobile links resolve through their canonical form.
    const canonical = url.replace('://m.soundcloud.com/', '://soundcloud.com/');
    const track = await trackInfo(canonical, clientId);

    const transcodings = track?.media?.transcodings;
    if (!Array.isArray(transcodings) || !transcodings.length) {
        throw new Error('SoundCloud did not give a playable stream');
    }

    // Prefer progressive MP3. HLS-only tracks cannot be read by the decoder.
    const progressive = transcodings.find(item =>
        item?.format?.protocol === 'progressive'
        && /mpeg|mp3/i.test(item.preset || item.format?.mime_type || 'mp3'));
    if (!progressive) {
        const hls = transcodings.find(item => item?.format?.protocol === 'hls');
        if (!hls) throw new Error('That SoundCloud track has no playable stream');
        const loaded = await loadHls(hls.url, clientId);
        const title = String(track.title || 'soundcloud').replace(/[\\/:*?"<>|]/g, '_');
        return { bytes: loaded.bytes, name: `${title}.mp4` };
    }

    const streamUrl = progressive.url + (progressive.url.includes('?') ? '&' : '?')
        + 'client_id=' + encodeURIComponent(clientId);
    const media = await fetch(streamUrl, { headers: { 'user-agent': USER_AGENT } });
    if (!media.ok) throw new Error(`SoundCloud stream answered ${media.status}`);
    const data = await media.json();
    if (!data?.url) throw new Error('SoundCloud did not give a stream URL');

    const audio = await fetch(data.url, { headers: { 'user-agent': USER_AGENT } });
    if (!audio.ok) throw new Error(`SoundCloud audio answered ${audio.status}`);
    const declared = Number(audio.headers.get('content-length') || 0);
    if (declared > MAX_BYTES) throw new Error('That SoundCloud track is too large');

    const bytes = Buffer.from(await audio.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new Error('That SoundCloud track is too large');
    if (!bytes.length) throw new Error('SoundCloud returned an empty stream');

    const title = String(track.title || 'soundcloud').replace(/[\\/:*?"<>|]/g, '_');
    return { bytes, name: `${title}.mp3` };
}

module.exports = { isSoundCloud, loadSoundCloud };
