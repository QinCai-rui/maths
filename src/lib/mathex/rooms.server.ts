import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";

import type { Room, RoomSocketData } from "./schemas";
import { closeAwayInterval, restorePlayerCounts, sanitizeRoomSettings } from "./room-state";

type StoredRoom = Omit<Room, "players"> & { players: [string, RoomSocketData][] };

export class RoomStore {
  private database: Database;

  constructor(path = process.env.MATHEX_DB_PATH || "data/mathex.sqlite") {
    mkdirSync(dirname(path), { recursive: true });
    this.database = new Database(path, { create: true });
    this.database.run(`
      CREATE TABLE IF NOT EXISTS mathex_rooms (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
  }

  loadRooms(): Map<string, Room> {
    const rooms = new Map<string, Room>();
    const rows = this.database.query<{ id: string; data: string }, []>("SELECT id, data FROM mathex_rooms").all();
    for (const row of rows) {
      try {
        const stored = JSON.parse(row.data) as StoredRoom;
        const players = new Map(stored.players);
        // Pending answer timers cannot survive a restart. Let affected players continue normally.
        for (const player of players.values()) {
          player.isRunning = false;
          player.runningUntil = null;
          // Skips were already accepted and counted. Restore their delivery deadline.
          if (
            stored.state !== "started" ||
            player.finishingTime !== null ||
            player.currentQuestion >= stored.questions.length ||
            !Number.isFinite(player.skipRunningUntil)
          ) {
            player.skipRunningUntil = null;
          }
          restorePlayerCounts(player, stored);
        }
        const room: Room = {
          ...stored,
          players,
          settings: sanitizeRoomSettings(stored.settings),
          endsAt: typeof stored.endsAt === "number" && Number.isFinite(stored.endsAt) ? stored.endsAt : null,
          startedAt:
            stored.startedAt ??
            [...players.values()].find((player) => player.startingTime !== null)?.startingTime ??
            null,
          chat: Array.isArray(stored.chat) ? stored.chat.slice(-200) : []
        };
        let changed = false;
        for (const player of players.values()) {
          if (player.awaySince == null) continue;
          if (player.finishingTime != null && player.awaySince < player.finishingTime) {
            const log = closeAwayInterval(player, player.finishingTime, "finished");
            if (log) room.logs.push(log);
            changed = true;
          } else if (room.state === "finished" || player.finishingTime != null) {
            player.awaySince = null;
            changed = true;
          }
        }
        // Finish overdue rounds at the saved deadline so downtime does not count.
        if (room.state === "started" && room.endsAt !== null && room.endsAt <= Date.now()) {
          const deadline = room.endsAt;
          room.state = "finished";
          room.endsAt = null;
          for (const player of room.players.values()) {
            if (player.startingTime !== null) player.finishingTime ??= deadline;
            const log = closeAwayInterval(player, player.finishingTime ?? deadline, "finished");
            if (log) room.logs.push(log);
            player.isRunning = false;
            player.runningUntil = null;
            player.skipRunningUntil = null;
          }
          changed = true;
        }
        if (changed) this.save(room);
        rooms.set(row.id, room);
      } catch {
        // Keep a corrupt historical row from preventing active rooms from loading.
      }
    }
    return rooms;
  }

  save(room: Room) {
    const stored: StoredRoom = { ...room, players: [...room.players.entries()] };
    this.database
      .query("INSERT OR REPLACE INTO mathex_rooms (id, data, updated_at) VALUES (?, ?, ?)")
      .run(room.id, JSON.stringify(stored), Date.now());
  }
}
