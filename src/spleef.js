'use strict';

// Spleef, ported from HermitBot's SpleefPlugin and Game.
//
// A 50x50 snow arena is built at y=310 over a spot picked once per bot, the
// players are put in a circle above it, and the last one standing wins. A
// player leaves the game by falling, by being tracked too high, by losing the
// bot's track of them, or by leaving the tab list. Everyone else in adventure
// who is not in the game is put in spectator for the duration.
//
// The reference checks a player's height from the client's tracked entities;
// this does the same through the bot's entity table, which now keeps positions
// from the same packets.

const GAME_Y = 310;
const MAX_PLAYER_HEIGHT = 10;
const ARENA_SIZE = 50;
const SPAWN_RADIUS = 45;
const NAME = /^[A-Za-z0-9_]{1,16}$/;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function playerName(player) {
    return player.name;
}

class Player {
    constructor({ uuid, name }) {
        this.uuid = uuid || null;
        this.name = name;
    }
}

class Effect {
    constructor({ run, effect, level }) {
        this.run = run;
        this.effect = effect;
        this.level = level;
    }

    apply() {
        this.run(`effect give @a[tag=hermit.spleef] ${this.effect} infinite ${this.level} true`);
    }

    unapply(player) {
        this.run(`effect clear ${playerName(player)} ${this.effect}`);
    }
}

class Attribute {
    constructor({ run, attribute, value }) {
        this.run = run;
        this.attribute = attribute;
        this.value = value;
    }

    apply(player) {
        this.run(`attribute ${playerName(player)} ${this.attribute} base set ${this.value}`);
    }

    unapply(player) {
        this.run(`attribute ${playerName(player)} ${this.attribute} base reset`);
    }
}

class Game {
    constructor({ bot, run, announce, starter }) {
        this.bot = bot;
        this.run = run;
        this.announce = announce;
        this.starter = starter;
        this.players = [starter];
        this.annoyed = new Set();
        this.position = null;
        this.creationTime = Date.now();
        this.countdownStarted = false;
        this.started = false;
        this.effects = [];
        this.attributes = [];
        this.arenaPosition = null;
    }

    display(player) {
        return player.name;
    }

    pickPosition() {
        if (this.arenaPosition) return this.arenaPosition;
        const saved = this.bot.spleefPosition;
        if (saved) {
            this.arenaPosition = saved;
            return saved;
        }
        const spot = {
            x: 10000 + Math.floor(Math.random() * 980000),
            z: 10000 + Math.floor(Math.random() * 980000)
        };
        this.bot.spleefPosition = spot;
        this.arenaPosition = spot;
        return spot;
    }

    async buildArena() {
        const spot = this.pickPosition();
        this.position = { x: spot.x, y: GAME_Y, z: spot.z };

        // The arena is far from everything else, so the bot goes there first:
        // commands only work in loaded chunks.
        this.run(`tp ${this.bot.server?.username || this.bot.id} `
            + `${this.position.x + ARENA_SIZE / 2} ${this.position.y - 5} ${this.position.z + ARENA_SIZE / 2}`);
        await sleep(500);
        this.placeArena();
    }

    placeArena() {
        this.run('gamerule max_block_modifications 32768');
        this.run(`fill ${this.position.x} ${this.position.y} ${this.position.z} `
            + `${this.position.x + ARENA_SIZE} ${this.position.y} ${this.position.z + ARENA_SIZE} snow_block replace`);
    }

    async startSequence() {
        this.announce('Spleef players, &c&ldisable your creative selfcare');

        for (const player of this.players) {
            this.run(`effect give ${playerName(player)} minecraft:resistance infinite 255 true`);
            this.run(`gamemode adventure ${playerName(player)}`);
        }

        this.announce('Spleef starting in &e10&r seconds...');
        for (let i = 10; i > 0; i--) {
            this.players.forEach((player, index) => {
                const angle = index * 2 * Math.PI / this.players.length;
                const x = SPAWN_RADIUS / 2 * Math.sin(angle);
                const z = SPAWN_RADIUS / 2 * Math.cos(angle);
                this.run(`tp ${playerName(player)} `
                    + `${this.position.x + x + SPAWN_RADIUS / 2 + (ARENA_SIZE - SPAWN_RADIUS) / 2} `
                    + `${GAME_Y + 1} `
                    + `${this.position.z + z + SPAWN_RADIUS / 2 + (ARENA_SIZE - SPAWN_RADIUS) / 2} `
                    + `${180 + index * -360 / this.players.length} 0`);
            });

            for (const player of this.players) {
                this.run(`xp set ${playerName(player)} ${i} levels`);
                this.run(`gamemode adventure ${playerName(player)}`);
                const entity = this.bot.entities?.byUuid(player.uuid);
                if (entity) {
                    this.run(`playsound minecraft:block.note_block.bell ui ${playerName(player)} `
                        + `${entity.x} ${entity.y} ${entity.z} 1 0.5`);
                }
            }
            await sleep(1000);
        }

        this.placeArena();
        this.announce('Spleef has begun!');

        for (const player of this.players) {
            this.run(`tag ${playerName(player)} add hermit.spleef`);
            this.run(`minecraft:clear ${playerName(player)}`);
            this.run(`minecraft:item replace entity ${playerName(player)} weapon.mainhand `
                + 'with golden_shovel[minecraft:enchantments={efficiency: 255},minecraft:unbreakable={},'
                + 'minecraft:can_break={"blocks":["snow_block"]}] 1');
            this.run(`xp set ${playerName(player)} 0 levels`);

            const entity = this.bot.entities?.byUuid(player.uuid);
            if (entity) {
                this.run(`playsound minecraft:block.note_block.bell ui ${playerName(player)} `
                    + `${entity.x} ${entity.y} ${entity.z} 1 0.7`);
            }
            for (const attribute of this.attributes) attribute.apply(player);
        }

        for (const effect of this.effects) effect.apply();

        this.run('gamemode adventure @a[tag=hermit.spleef]');
        this.run('effect give @a[tag=hermit.spleef] minecraft:resistance infinite 255 true');
        this.run('effect give @a[tag=hermit.spleef] minecraft:saturation infinite 255 true');
        this.started = true;
    }

    eliminate(player) {
        this.run(`tag ${playerName(player)} remove hermit.spleef`);
        for (const effect of this.effects) effect.unapply(player);
        for (const attribute of this.attributes) attribute.unapply(player);
    }

    // One check of the game: true when it is over.
    tick() {
        for (let index = this.players.length - 1; index >= 0; index--) {
            const player = this.players[index];
            const entity = this.bot.entities?.byUuid(player.uuid);

            if (!entity) {
                this.players.splice(index, 1);
                this.announce(`Due to having lost tracking to them, ${playerName(player)} was eliminated. `
                    + `${this.players.length} players remaining.`);
                this.eliminate(player);
                continue;
            }
            if (entity.y < GAME_Y) {
                this.players.splice(index, 1);
                this.announce(`${playerName(player)} fell! ${this.players.length} players remaining.`);
                this.eliminate(player);
                continue;
            }
            if (entity.y > GAME_Y + MAX_PLAYER_HEIGHT) {
                this.players.splice(index, 1);
                this.announce(`${playerName(player)} was eliminated due to being abnormally high up! `
                    + `${this.players.length} players remaining.`);
                this.run(`tp ${playerName(player)} ${entity.x} ${GAME_Y - 2} ${entity.z}`);
                this.eliminate(player);
                continue;
            }

            const tab = this.bot.online?.get(playerName(player).toLowerCase());
            if (!tab) {
                this.players.splice(index, 1);
                this.announce(`Due to a missing tablist entry, ${playerName(player)} was eliminated. `
                    + `${this.players.length} players remaining.`);
                this.eliminate(player);
                continue;
            }
            // Adventure is 2 in the tab list's gamemode field.
            if (Number(tab.gamemode) !== 2) {
                this.run(`gamemode adventure ${playerName(player)}`);
            }
        }

        this.run('minecraft:clear @a[tag=hermit.spleef] *[!can_break]');

        // Everyone the bot can see who is a listed player, not in spectator and
        // not in the game is put in spectator so nobody walks onto the arena.
        for (const entity of this.bot.entities?.byId.values() || []) {
            const online = [...(this.bot.online?.values() || [])]
                .find(entry => entry.uuid && entry.uuid === entity.uuid);
            if (!online) continue;
            if (Number(online.gamemode) === 3) continue; // spectator
            if (this.players.some(player => player.uuid === entity.uuid)) continue;

            this.run(`gamemode spectator ${online.name}`);
            this.annoyed.add(online.name);
        }

        return this.players.length <= 1;
    }

    destroyArena() {
        if (!this.position) return;
        this.run(`fill ${this.position.x} ${this.position.y} ${this.position.z} `
            + `${this.position.x + ARENA_SIZE} ${this.position.y} ${this.position.z + ARENA_SIZE} air replace`);
    }
}

module.exports = { Game, Player, Effect, Attribute, GAME_Y, ARENA_SIZE, SPAWN_RADIUS, NAME };
