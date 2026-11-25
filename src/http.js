'use strict';

// Minimal JSON GET with a timeout. Node's fetch is available on every version
// the bot supports (>=22.5), so the two lookups need no dependency.

async function getJson(url, { headers = {}, timeoutMs = 6000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
        const response = await fetch(url, {
            signal: controller.signal,
            headers: { accept: 'application/json', ...headers }
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
    } catch (error) {
        if (error?.name === 'AbortError') throw new Error(`timed out after ${timeoutMs}ms`);
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { getJson };
