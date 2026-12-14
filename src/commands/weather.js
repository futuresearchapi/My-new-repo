'use strict';

const { COLOR } = require('../style');

// The weather somewhere, ported from NitoriBot's WeatherCommand: the same
// WeatherAPI request, the same fields and the same order. The API key is the
// one thing a port cannot carry, so it lives in config.json (`weather.apiKey`).

module.exports = {
    name: 'weather',
    description: 'check the weather in a area',
    usage: 'weather <location>',
    level: 'public',

    async execute(ctx) {
        const query = String(ctx.argString || '').trim();
        if (!query) return (typeof ctx.help === "function" ? ctx.help(this.name) : ctx.reply(`Usage: ${ctx.prefix}${this.usage || this.name}`));

        const key = ctx.config.weather?.apiKey;
        if (!key) return ctx.reply('No weather API key is set. Add one to config.json under weather.apiKey.');

        const url = 'https://api.weatherapi.com/v1/current.json'
            + `?key=${encodeURIComponent(key)}&q=${encodeURIComponent(query)}`;
        const response = await fetch(url);
        const data = await response.json();
        if (!response.ok || data?.error) {
            throw new Error(data?.error?.message || `the weather service answered ${response.status}`);
        }

        const location = data.location;
        const current = data.current;
        const time = new Date().toLocaleString('en-US', {
            timeZone: location.tz_id,
            month: 'long',
            day: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: true
        });

        const lines = [
            `Location: ${location.name} ${location.region}, ${location.country}`,
            `Coords: ${location.lat}, ${location.lon}`,
            `Time: ${time} (${location.tz_id})`,
            `Temp: ${current.temp_c}°C, ${current.temp_f}°F`,
            `Wind Speed: ${Math.floor(Number(current.wind_kph))} (kph, ${current.wind_dir}), `
                + `${Math.floor(Number(current.wind_mph))} (mph, ${current.wind_dir})`,
            `Condition: ${current.condition.text}`,
            `Humidity: ${Math.floor(Number(current.humidity))}`
        ];
        return ctx.reply(lines.join('\n'));
    }
};
