'use strict';

// Minimal JSON GET with a timeout. Node's fetch is available on every version
// the bot supports (>=22.5), so the two lookups need no dependency.

// Retry-After is either a number of seconds or an HTTP date. Both become a
// delay in milliseconds; anything unrecognised is no hint at all.
function retryAfterMs(response) {
    const header = response?.headers?.get?.('retry-after');
    if (!header) return 0;

    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));

    const date = Date.parse(header);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

class HttpError extends Error {
    constructor(message, { status = 0, retryAfterMs = 0 } = {}) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.retryAfterMs = retryAfterMs;
    }
}

async function getJson(url, { headers = {}, timeoutMs = 6000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
        const response = await fetch(url, {
            signal: controller.signal,
            headers: { accept: 'application/json', ...headers }
        });
        if (!response.ok) {
            throw new HttpError(`HTTP ${response.status}`, {
                status: response.status,
                retryAfterMs: retryAfterMs(response)
            });
        }
        return await response.json();
    } catch (error) {
        if (error?.name === 'AbortError') throw new Error(`timed out after ${timeoutMs}ms`);
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { getJson, retryAfterMs, HttpError };
