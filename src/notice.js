'use strict';

// A command that has to wait - a lookup the server answers, a payload sized on
// the bot's own connection - should not sit silent until it is done. If the
// work is still running when the delay passes, the caller is told so; the
// answer follows as its own line when the work finishes. Fast work stays one
// message: the timer is cleared before it can fire.

const NOTICE_DELAY_MS = 600;

async function withNotice(ctx, text, work, delayMs = NOTICE_DELAY_MS) {
    let done = false;
    const timer = setTimeout(() => {
        if (!done) ctx.reply(text);
    }, delayMs);
    timer.unref?.();

    try {
        return await work();
    } finally {
        done = true;
        clearTimeout(timer);
    }
}

module.exports = { withNotice, NOTICE_DELAY_MS };
