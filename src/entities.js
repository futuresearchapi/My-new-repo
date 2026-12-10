'use strict';

// Where the entities around the bot are, and what their metadata says.
//
// The reference plugins read positions and metadata straight from the client's
// tracked entity table, so the ports need the same table. This keeps exactly
// what they use: the position from spawn and movement packets, the uuid of a
// player or item entity, and the metadata a firework carries once it is thrown.
//
// Nothing here is used by the bot's own work; it exists for the game plugins.

const { normalizeUuid } = require('./minecraft/uuid');

function finite(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

class Entities {
    constructor(bot) {
        this.bot = bot;
        this.byId = new Map();
    }

    bind(client) {
        const isCurrent = () => this.bot.client === client;

        // Both shapes: newer protocols spawn players with spawn_entity and the
        // player's own uuid; older ones send named_entity_spawn.
        client.on('spawn_entity', packet => {
            if (!isCurrent()) return;
            this.spawn(packet?.entityId, packet?.objectUUID, packet?.type, packet);
        });
        client.on('named_entity_spawn', packet => {
            if (!isCurrent()) return;
            this.spawn(packet?.entityId, packet?.playerUUID, null, packet);
        });

        client.on('rel_entity_move', packet => {
            if (!isCurrent()) return;
            const entity = this.byId.get(packet?.entityId);
            if (!entity) return;
            entity.x += (finite(packet.dX) ?? 0) / 4096;
            entity.y += (finite(packet.dY) ?? 0) / 4096;
            entity.z += (finite(packet.dZ) ?? 0) / 4096;
        });
        client.on('entity_move_look', packet => {
            if (!isCurrent()) return;
            const entity = this.byId.get(packet?.entityId);
            if (!entity) return;
            entity.x += (finite(packet.dX) ?? 0) / 4096;
            entity.y += (finite(packet.dY) ?? 0) / 4096;
            entity.z += (finite(packet.dZ) ?? 0) / 4096;
            entity.yaw = finite(packet.yaw);
            entity.pitch = finite(packet.pitch);
        });
        client.on('entity_look', packet => {
            if (!isCurrent()) return;
            const entity = this.byId.get(packet?.entityId);
            if (!entity) return;
            entity.yaw = finite(packet.yaw);
            entity.pitch = finite(packet.pitch);
        });
        for (const event of ['entity_teleport', 'sync_entity_position']) {
            client.on(event, packet => {
                if (!isCurrent()) return;
                const entity = this.byId.get(packet?.entityId);
                if (!entity) return;
                if (finite(packet.x) !== null) entity.x = finite(packet.x);
                if (finite(packet.y) !== null) entity.y = finite(packet.y);
                if (finite(packet.z) !== null) entity.z = finite(packet.z);
            });
        }
        client.on('entity_destroy', packet => {
            if (!isCurrent()) return;
            for (const id of packet?.entityIds || []) this.byId.delete(id);
        });
        client.on('entity_metadata', packet => {
            if (!isCurrent()) return;
            const entity = this.byId.get(packet?.entityId);
            if (!entity) return;
            for (const entry of packet?.metadata || []) {
                if (entry && typeof entry === 'object' && 'key' in entry) entity.metadata.set(entry.key, entry.value);
            }
        });
    }

    spawn(entityId, uuid, type, packet) {
        if (!Number.isFinite(Number(entityId))) return;
        const id = Number(type ?? packet?.type);
        this.byId.set(Number(entityId), {
            id: Number(entityId),
            uuid: normalizeUuid(uuid) || null,
            type: Number.isFinite(id) ? id : null,
            x: finite(packet?.x),
            y: finite(packet?.y),
            z: finite(packet?.z),
            yaw: finite(packet?.yaw),
            pitch: finite(packet?.pitch),
            metadata: new Map()
        });
    }

    // The entity a uuid belongs to, or null: the reference's
    // `trackedEntitiesUUID.get(uuid)`.
    byUuid(uuid) {
        const wanted = normalizeUuid(uuid);
        if (!wanted) return null;
        for (const entity of this.byId.values()) {
            if (entity.uuid === wanted) return entity;
        }
        return null;
    }

    get(id) {
        return this.byId.get(Number(id)) || null;
    }

    // Every entity of one type id: the chess board watches fireworks, whose
    // position is where the player clicked.
    ofType(typeId) {
        const found = [];
        for (const entity of this.byId.values()) {
            if (entity.type === typeId) found.push(entity);
        }
        return found;
    }

    clear() {
        this.byId.clear();
    }
}

module.exports = { Entities };
