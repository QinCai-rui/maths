import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { mock } from "node:test";
import { Database } from "bun:sqlite";
import { io, type Socket } from "socket.io-client";
import { createWSServer } from "./index.server";
import { DEFAULT_ROOM_SETTINGS, type LeaderboardEntry, type RoomSettings } from "../lib/mathex/schemas";
import { RoomStore } from "../lib/mathex/rooms.server";

const question = {
  contents: "2 + 2",
  solutions: [{ type: "number", value: 4, group: 0 }],
  allowEquivalent: true,
  answerComment: "",
  requireAllSolutionGroups: false,
  solutionOrderMatters: false,
  skippable: true
};
const sockets: Socket[] = [];
let server: Server;
let realtime: ReturnType<typeof createWSServer>;
let base: string;
let databasePath: string;
const previousDatabase = process.env.MATHEX_DB_PATH;
// Socket waits must still time out when a test controls the game clock.
const { setTimeout: setEventTimeout, clearTimeout: clearEventTimeout } = globalThis;

function event<T = any>(socket: Socket, name: string, timeout = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setEventTimeout(() => {
      socket.off(name, listener);
      reject(new Error(`Timed out waiting for ${name}`));
    }, timeout);
    const listener = (value: T) => {
      clearEventTimeout(timer);
      resolve(value);
    };
    socket.once(name, listener);
  });
}
function eventWhere<T>(socket: Socket, name: string, predicate: (value: T) => boolean, timeout = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setEventTimeout(() => {
      socket.off(name, listener);
      reject(new Error(`Timed out waiting for matching ${name}`));
    }, timeout);
    const listener = (value: T) => {
      if (!predicate(value)) return;
      clearEventTimeout(timer);
      socket.off(name, listener);
      resolve(value);
    };
    socket.on(name, listener);
  });
}
async function connect(namespace: string, query = {}) {
  const socket = io(base + namespace, { autoConnect: false, forceNew: true, transports: ["websocket"], query });
  sockets.push(socket);
  const connected = event(socket, "connect");
  socket.connect();
  await connected;
  return socket;
}
async function createRoom(settings: Partial<RoomSettings> = {}, questions = [question, question, question]) {
  const creator = await connect("/rooms");
  const destination = event<string>(creator, "goto");
  creator.emit("newRoom", "Test room", questions, 1000, false, {
    ...DEFAULT_ROOM_SETTINGS,
    ...settings
  });
  const url = new URL(await destination, base);
  const id = url.searchParams.get("id")!;
  const host = io(base + `/manage-${id}`, {
    autoConnect: false,
    forceNew: true,
    transports: ["websocket"],
    query: { runToken: url.searchParams.get("runToken")! }
  });
  sockets.push(host);
  const ready = event(host, "roomSettings");
  host.connect();
  await ready;
  return { host, id };
}
async function join(id: string, name = "Alice", playerId = "alice") {
  const player = await connect(`/room-${id}`);
  const joined = event(player, "joined");
  player.emit("join", name, playerId);
  await joined;
  return player;
}
async function start(host: Socket, player: Socket) {
  const begun = event(player, "gameStart");
  const firstQuestion = event(player, "newQuestion");
  host.emit("start");
  await begun;
  await firstQuestion;
}
async function change(host: Socket, value: Partial<RoomSettings>) {
  const updated = event<RoomSettings>(host, "roomSettings");
  host.emit("updateSettings", value);
  return await updated;
}

function trackAnswerFeedback(socket: Socket) {
  const feedback: (boolean | string)[] = [];
  socket.on("answerResult", (correct) => feedback.push(correct));
  socket.on("alert", (type, message) => {
    if (type === "success" || type === "error") feedback.push(message);
  });
  return feedback;
}

async function flushPlayerEvents(host: Socket, player: Socket) {
  // A host alert follows earlier player events on the same socket stream.
  const checkpoint = eventWhere<string>(player, "alert", (type) => type === "warning");
  host.emit("alertAll", "warning", "Feedback checkpoint");
  await checkpoint;
}

function call<T>(socket: Socket, name: string, ...args: unknown[]): Promise<T> {
  return new Promise((resolve, reject) => {
    socket.timeout(5000).emit(name, ...args, (error: Error | null, value: T) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
}

function failedMarker(code: string, pin = "0000"): Promise<Error> {
  return new Promise((resolve, reject) => {
    const marker = io(`${base}/physical-marker-${code}`, {
      autoConnect: false,
      forceNew: true,
      reconnection: false,
      transports: ["websocket"],
      auth: { code, pin }
    });
    sockets.push(marker);
    marker.on("connect_error", resolve);
    marker.on("connect", () => reject(new Error("A wrong PIN connected")));
    marker.connect();
  });
}

beforeAll(async () => {
  databasePath = joinPath(mkdtempSync(joinPath(tmpdir(), "maths-room-tests-")), "rooms.sqlite");
  process.env.MATHEX_DB_PATH = databasePath;
  server = createServer();
  realtime = createWSServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  for (const socket of sockets) socket.disconnect();
  realtime.dispose();
  realtime.flush();
  await new Promise<void>((resolve) => realtime.io.close(() => resolve()));
  if (previousDatabase === undefined) delete process.env.MATHEX_DB_PATH;
  else process.env.MATHEX_DB_PATH = previousDatabase;
});

describe("online rooms through real sockets", () => {
  test("late joining is denied but a saved player can reconnect", async () => {
    const { host, id } = await createRoom({ allowLateJoin: false });
    const alice = await join(id);
    await start(host, alice);
    alice.disconnect();
    const returning = await connect(`/room-${id}`);
    const resumed = event(returning, "gameStart");
    returning.emit("join", "Alice", "alice");
    await resumed;
    const late = await connect(`/room-${id}`);
    const denied = event<string>(late, "joinDenied");
    late.emit("join", "Bob", "bob");
    expect(await denied).toContain("Late joining");
  });
  test("denied and unjoined sockets receive neither room chat nor standings", async () => {
    const { host, id } = await createRoom({ allowLateJoin: false, allowChat: true });
    const alice = await join(id);
    await start(host, alice);
    const denied = await connect(`/room-${id}`);
    const rejected = event<string>(denied, "joinDenied");
    denied.emit("join", "Late player", "late-player");
    expect(await rejected).toContain("Late joining");
    let privateEvents = 0;
    denied.on("chatMessage", () => privateEvents++);
    denied.on("leaderboard", () => privateEvents++);
    const chat = event(alice, "chatMessage");
    alice.emit("sendChat", "members only");
    await chat;
    const snapshot = event(host, "roomSettings");
    host.emit("updateSettings", { showLeaderboard: true });
    await snapshot;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(privateEvents).toBe(0);
  });
  test("unjoined sockets do not receive room broadcasts", async () => {
    const { host, id } = await createRoom({ allowChat: true });
    const alice = await join(id);
    const outsider = await connect(`/room-${id}`);
    let privateEvents = 0;
    outsider.on("alert", () => privateEvents++);
    outsider.on("chatMessage", () => privateEvents++);
    outsider.on("chatHistory", () => privateEvents++);
    outsider.on("leaderboard", () => privateEvents++);
    const chat = event(alice, "chatMessage");
    alice.emit("sendChat", "only members");
    await chat;
    const snapshot = event(host, "roomSettings");
    host.emit("alertAll", "info", "member notice");
    host.emit("updateSettings", { showLeaderboard: true });
    await snapshot;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(privateEvents).toBe(0);
  });
  test("multiple tabs receive the same question and pending-answer transitions", async () => {
    const questions = [
      { ...question, contents: "Question one", solutions: [{ type: "number" as const, value: 1, group: 0 }] },
      { ...question, contents: "Question two", solutions: [{ type: "number" as const, value: 2, group: 0 }] },
      { ...question, contents: "Question three", solutions: [{ type: "number" as const, value: 3, group: 0 }] }
    ];
    const { host, id } = await createRoom({}, questions);
    const firstTab = await join(id);
    const secondTab = await join(id);
    const secondStarted = event(secondTab, "gameStart");
    const secondFirstQuestion = event<string>(secondTab, "newQuestion");
    await start(host, firstTab);
    await secondStarted;
    expect(await secondFirstQuestion).toBe("Question one");
    const nextQuestion = event<string>(secondTab, "newQuestion");
    firstTab.emit("skip");
    expect(await nextQuestion).toBe("Question two");
    const firstRunning = event(firstTab, "running");
    const secondRunning = event(secondTab, "running");
    const secondSettled = event(secondTab, "stopRunning");
    secondTab.emit("answer", 2);
    await Promise.all([firstRunning, secondRunning, secondSettled]);
    const stored = new RoomStore(databasePath).loadRooms().get(id)!;
    expect(stored.players.get("alice")).toMatchObject({ currentQuestion: 3, skips: 1, correctCount: 1 });
  }, 10000);
  test("host updates stay inside their room", async () => {
    const first = await createRoom();
    const second = await createRoom();
    let leaked = false;
    second.host.on("playerData", () => (leaked = true));
    await join(first.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(leaked).toBe(false);
  });
  test("stopping a round invalidates pending answers without awarding points", async () => {
    const { host, id } = await createRoom();
    const alice = await join(id);
    await start(host, alice);
    const running = event(alice, "running");
    alice.emit("answer", 4);
    await running;
    const finished = event(alice, "gameFinish");
    const standings = event<any[]>(host, "leaderboard");
    host.emit("finish");
    await finished;
    expect((await standings)[0]).toMatchObject({ correctCount: 0, questionsCompleted: 0 });
    await new Promise((resolve) => setTimeout(resolve, 2050));
    const stored = new RoomStore(databasePath).loadRooms().get(id)!;
    expect(stored.players.get("alice")!.correctCount).toBe(0);
    expect(stored.logs.some((log) => log.type === "correct")).toBe(false);
  });
  test.each(["deadline", "host finish"])(
    "%s during the answer settlement window cancels without feedback",
    async (end) => {
      const gameTimerMs = end === "deadline" ? 30_000 : null;
      const { host, id } = await createRoom({ gameTimerMs });
      const alice = await join(id);
      const feedback = trackAnswerFeedback(alice);
      mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      try {
        await start(host, alice);
        if (gameTimerMs !== null) mock.timers.tick(gameTimerMs - 1500);
        const running = event<number>(alice, "running");
        alice.emit("answer", 4);
        expect(await running).toBe(1900);
        // End the round after thinking time but before the 900 ms settlement timer elapses.
        mock.timers.tick(1000);
        mock.timers.tick(200);

        const finished = event(alice, "gameFinish");
        const standings = eventWhere<LeaderboardEntry[]>(alice, "leaderboard", (entries) =>
          entries.some((entry) => entry.totalMs !== null)
        );
        if (gameTimerMs !== null) mock.timers.tick(300);
        else host.emit("finish");
        await finished;
        expect((await standings)[0]).toMatchObject({ correctCount: 0, questionsCompleted: 0 });
        mock.timers.tick(900);
        await flushPlayerEvents(host, alice);

        expect(feedback).toEqual([]);
        const stored = new RoomStore(databasePath).loadRooms().get(id)!;
        expect(stored.state).toBe("finished");
        expect(stored.players.get("alice")).toMatchObject({ correctCount: 0, questionsCompleted: 0 });
        expect(stored.logs.map((log) => log.type)).toEqual(["submitted"]);
      } finally {
        mock.timers.reset();
      }
    }
  );
  test("correct feedback follows the saved score", async () => {
    const { host, id } = await createRoom();
    const alice = await join(id);
    const feedback = trackAnswerFeedback(alice);
    const store = new RoomStore(databasePath);
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    try {
      await start(host, alice);
      const running = event(alice, "running");
      alice.emit("answer", 4);
      await running;
      mock.timers.tick(1000);
      await flushPlayerEvents(host, alice);
      expect(feedback).toEqual([]);
      expect(store.loadRooms().get(id)!.players.get("alice")!.correctCount).toBe(0);

      const scoreAtResult = new Promise<number>((resolve) => {
        alice.once("answerResult", () => resolve(store.loadRooms().get(id)!.players.get("alice")!.correctCount));
      });
      const settled = event(alice, "stopRunning");
      mock.timers.tick(900);
      await settled;
      expect(feedback).toEqual([true, "Correct!"]);
      expect(await scoreAtResult).toBe(1);
      const stored = store.loadRooms().get(id)!;
      expect(stored.players.get("alice")).toMatchObject({ correctCount: 1, questionsCompleted: 1, currentQuestion: 2 });
      expect(stored.logs.map((log) => log.type)).toEqual(["submitted", "correct"]);
    } finally {
      mock.timers.reset();
    }
  });
  test.each([false, true])("the last verdict precedes finish with automatic finish %s", async (endOnPerfectScore) => {
    const { host, id } = await createRoom({ endOnPerfectScore, showLeaderboard: false }, [question]);
    const alice = await join(id);
    await start(host, alice);
    const feedback = trackAnswerFeedback(alice);
    const finished = event(alice, "gameFinish");
    const standings = event<LeaderboardEntry[]>(alice, "leaderboard");
    alice.emit("answer", 4);
    await finished;
    expect(feedback).toEqual([true]);
    expect((await standings)[0]).toMatchObject({ correctCount: 1, questionsCompleted: 1 });
    const stored = new RoomStore(databasePath).loadRooms().get(id)!;
    expect(stored.state).toBe(endOnPerfectScore ? "finished" : "started");
    expect(stored.players.get("alice")).toMatchObject({
      correctCount: 1,
      finishingTime: expect.any(Number),
      isRunning: false
    });
  });
  test("removal disconnects the identity and allows a fresh entry", async () => {
    const { host, id } = await createRoom();
    const alice = await join(id);
    await start(host, alice);
    const running = event(alice, "running");
    alice.emit("answer", 4);
    await running;
    const removed = event(alice, "kicked"),
      disconnected = event(alice, "disconnect");
    host.emit("kick", "alice");
    await removed;
    await disconnected;
    const rejoined = await join(id, "Alice", "new-alice");
    expect(rejoined.connected).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2050));
    const stored = new RoomStore(databasePath).loadRooms().get(id)!;
    expect(stored.players.has("alice")).toBe(false);
    expect(stored.players.get("new-alice")!.correctCount).toBe(0);
    expect(stored.logs.some((log) => log.type === "correct")).toBe(false);
  });
  test("a removed identity can rejoin only when late joining is open", async () => {
    const { host, id } = await createRoom({ allowLateJoin: false });
    const alice = await join(id);
    await start(host, alice);
    const removed = event(alice, "kicked");
    host.emit("kick", "alice");
    await removed;
    const deniedSocket = await connect(`/room-${id}`);
    const denied = event<string>(deniedSocket, "joinDenied");
    deniedSocket.emit("join", "Alice", "fresh-identity");
    expect(await denied).toContain("Late joining");
    const settings = event<RoomSettings>(host, "roomSettings");
    host.emit("updateSettings", { allowLateJoin: true });
    await settings;
    const resumed = await connect(`/room-${id}`);
    const started = event(resumed, "gameStart");
    resumed.emit("join", "Alice", "fresh-identity");
    await started;
    expect(resumed.connected).toBe(true);
  });
  test("the host can replace and remove a live deadline", async () => {
    const { host, id } = await createRoom({ gameTimerMs: 30000 });
    const alice = await join(id);
    const initialDeadline = event<number>(alice, "gameEndsAt");
    await start(host, alice);
    const initial = await initialDeadline;
    const replaced = eventWhere<number>(alice, "gameEndsAt", (value) => value !== initial);
    host.emit("setGameTimer", 0.5);
    const replacementDeadline = await replaced;
    expect(replacementDeadline).toBeGreaterThan(Date.now());
    const removed = eventWhere<null | number>(alice, "gameEndsAt", (value) => value === null);
    host.emit("setGameTimer", null);
    expect(await removed).toBe(null);
    expect(new RoomStore(databasePath).loadRooms().get(id)!.endsAt).toBe(null);
  });
  test("chat is rate-limited, deletable, and muteable", async () => {
    const { host, id } = await createRoom({ allowChat: true });
    const alice = await join(id);
    const message = event<any>(host, "chatMessage");
    alice.emit("sendChat", "hello");
    const sent = await message;
    const deleted = event<string>(alice, "chatDeleted");
    host.emit("deleteChat", sent.id);
    expect(await deleted).toBe(sent.id);
    const muted = event<boolean>(alice, "chatMuted");
    host.emit("muteChat", "alice", true);
    expect(await muted).toBe(true);
    alice.emit("sendChat", "blocked");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(new RoomStore(databasePath).loadRooms().get(id)!.chat).toHaveLength(0);
    const unmuted = event<boolean>(alice, "chatMuted");
    host.emit("muteChat", "alice", false);
    await unmuted;
    const warning = event<any>(alice, "alert");
    for (let i = 0; i < 5; i++) alice.emit("sendChat", String(i));
    await warning;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(new RoomStore(databasePath).loadRooms().get(id)!.chat).toHaveLength(4);
  });
  test("hidden live standings are not broadcast and enabling them sends a snapshot", async () => {
    const { host, id } = await createRoom({ showLeaderboard: false });
    const alice = await join(id);
    let received = 0;
    alice.on("leaderboard", () => received++);
    await start(host, alice);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toBe(0);
    const snapshot = event<any[]>(alice, "leaderboard");
    await change(host, { showLeaderboard: true });
    expect(await snapshot).toHaveLength(1);
  });
  test("completing all answers automatically ends the room", async () => {
    const { host, id } = await createRoom({ endOnPerfectScore: true });
    const alice = await join(id);
    await start(host, alice);
    const feedback = trackAnswerFeedback(alice);
    const wrong = event(alice, "stopRunning");
    alice.emit("answer", 5);
    await wrong;
    expect(feedback).toEqual([false, "Wrong!"]);
    for (let i = 0; i < 2; i++) {
      const next = event(alice, "newQuestion");
      const settled = event(alice, "stopRunning");
      alice.emit("answer", 4);
      await next;
      await settled;
    }
    const finished = event(alice, "gameFinish");
    const standings = event<any[]>(alice, "leaderboard");
    alice.emit("answer", 4);
    await finished;
    expect((await standings)[0]).toMatchObject({ correctCount: 3, questionsCompleted: 3 });
  }, 15000);
  test("skipping prevents a perfect-score finish", async () => {
    const { host, id } = await createRoom({ endOnPerfectScore: true });
    const alice = await join(id);
    await start(host, alice);
    const skipped = event(alice, "newQuestion");
    alice.emit("skip");
    await skipped;
    for (let i = 0; i < 2; i++) {
      const settled = event(alice, "stopRunning");
      alice.emit("answer", 4);
      await settled;
    }
    const stored = new RoomStore(databasePath).loadRooms().get(id)!;
    expect(stored.state).toBe("started");
    expect(stored.players.get("alice")).toMatchObject({ correctCount: 2, questionsCompleted: 3, skips: 1 });
  }, 10000);
  test("player-visible identities cannot be used to reconnect as another player", async () => {
    const { host, id } = await createRoom({ allowChat: true });
    const alice = await connect(`/room-${id}`);
    const identity = event<string>(alice, "playerIdentity");
    const snapshot = event<any[]>(alice, "leaderboard");
    alice.emit("join", "Alice", "private-alice");
    const publicId = await identity;
    expect(publicId).not.toBe("private-alice");
    expect((await snapshot)[0].playerId).toBe(publicId);
    const message = event<any>(alice, "chatMessage");
    alice.emit("sendChat", "hello");
    expect((await message).playerId).toBe(publicId);
    const impostor = await connect(`/room-${id}`);
    const denied = event<string>(impostor, "joinDenied");
    impostor.emit("join", "Alice", publicId);
    expect(await denied).toContain("not valid for a new player");
  });
  test("a public standings id cannot seed a fresh player entry", async () => {
    const { host, id } = await createRoom({ allowChat: true });
    const alice = await connect(`/room-${id}`);
    const identity = event<string>(alice, "playerIdentity");
    alice.emit("join", "Alice", "private-alice");
    const publicId = await identity;
    expect(publicId).toMatch(/^[0-9a-f]{64}$/);
    const impostor = await connect(`/room-${id}`);
    const denied = event<string>(impostor, "joinDenied");
    impostor.emit("join", "Eve", publicId);
    expect(await denied).toContain("not valid for a new player");
    expect(new RoomStore(databasePath).loadRooms().get(id)!.players.has(publicId)).toBe(false);
    void host;
  });
  test("missing acknowledgements do not stop the server", async () => {
    const roomsPeer = await connect("/rooms");
    roomsPeer.emit("checkRoom", "000000");
    roomsPeer.emit("checkRoom", "000000", {});
    const sharePeer = await connect("/set-share");
    sharePeer.emit("getShare", "not-a-token");
    sharePeer.emit("getShare", "not-a-token", {});
    const physicalPeer = await connect("/physical");
    physicalPeer.emit("checkCompetition", "000000");
    physicalPeer.emit("checkCompetition", "000000", {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(roomsPeer.connected).toBe(true);
    expect(sharePeer.connected).toBe(true);
    expect(physicalPeer.connected).toBe(true);
    const exists = await new Promise<boolean>((resolve) => roomsPeer.emit("checkRoom", "000000", resolve));
    expect(exists).toBe(false);
  });

  test("null legacy question data is rejected without stopping the server", async () => {
    const creator = await connect("/rooms");
    const invalid = event<string>(creator, "error");
    creator.emit("newRoom", "Null data", [{ type: "x", data: null }], 16000, false, DEFAULT_ROOM_SETTINGS);
    expect(await invalid).toContain("valid room name");
    const exists = await new Promise<boolean>((resolve) => creator.emit("checkRoom", "000000", resolve));
    expect(exists).toBe(false);
  });

  test("physical marker authentication stops after repeated failures", async () => {
    const creator = await connect("/physical");
    const created = await new Promise<any>((resolve) =>
      creator.emit(
        "createCompetition",
        {
          name: "Marker test",
          markerPin: "1234",
          questionCount: 3,
          teams: [{ name: "Team A" }]
        },
        resolve
      )
    );
    expect(created.ok).toBe(true);

    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await failedMarker(created.code)).message).toBe("Unauthorized");
    }
    expect((await failedMarker(created.code)).message).toBe("Too many attempts");
  }, 30000);

  test("concurrent marker attempts cannot exceed the failure limit", async () => {
    const creator = await connect("/physical");
    const created = await new Promise<any>((resolve) =>
      creator.emit(
        "createCompetition",
        {
          name: "Concurrent marker test",
          markerPin: "1234",
          questionCount: 3,
          teams: [{ name: "Team A" }]
        },
        resolve
      )
    );
    expect(created.ok).toBe(true);

    const attempts = await Promise.all(Array.from({ length: 20 }, () => failedMarker(created.code)));
    expect(attempts.filter((error) => error.message === "Unauthorized")).toHaveLength(10);
    expect(attempts.filter((error) => error.message === "Too many attempts")).toHaveLength(10);
  }, 30000);

  test("the most recently submitted marker PIN wins", async () => {
    const creator = await connect("/physical");
    const created = await call<any>(creator, "createCompetition", {
      name: "PIN rotation test",
      markerPin: "1111",
      questionCount: 3,
      teams: [{ name: "Team A" }]
    });
    expect(created.ok).toBe(true);

    const host = io(`${base}/physical-host-${created.code}`, {
      forceNew: true,
      transports: ["websocket"],
      auth: { token: created.hostToken }
    });
    sockets.push(host);
    await event(host, "snapshot");

    await Promise.all([
      call<any>(host, "configure", { markerPin: "2222" }),
      call<any>(host, "configure", { markerPin: "3333" })
    ]);

    const marker = io(`${base}/physical-marker-${created.code}`, {
      forceNew: true,
      transports: ["websocket"],
      auth: { code: created.code, pin: "3333" }
    });
    sockets.push(marker);
    await event(marker, "snapshot");
    marker.disconnect();

    expect((await failedMarker(created.code, "2222")).message).toBe("Unauthorized");
  }, 30000);

  test("physical creation still runs without an acknowledgement", async () => {
    const creator = await connect("/physical");
    const destination = event<string>(creator, "goto");
    creator.emit("createCompetition", {
      name: "No ack",
      markerPin: "ABCD1234",
      questionCount: 1,
      teams: [{ name: "Team A" }]
    });
    expect(await destination).toContain("/mathex/app/live/host?id=");
  }, 10000);

  test("stored deadlines survive reload and expired games finish on startup", async () => {
    const { host, id } = await createRoom({ gameTimerMs: 30000 });
    const alice = await join(id);
    await start(host, alice);
    const deadline = new RoomStore(databasePath).loadRooms().get(id)!.endsAt;
    expect(deadline).toBeGreaterThan(Date.now());
    const db = new Database(databasePath);
    const row = db.query<{ data: string }, [string]>("SELECT data FROM mathex_rooms WHERE id = ?").get(id)!;
    const stored = JSON.parse(row.data);
    stored.endsAt = Date.now() - 1;
    db.query("UPDATE mathex_rooms SET data = ? WHERE id = ?").run(JSON.stringify(stored), id);
    db.close();
    const secondServer = createServer();
    const restored = createWSServer(secondServer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(new RoomStore(databasePath).loadRooms().get(id)!.state).toBe("finished");
    restored.dispose();
    restored.flush();
    restored.io.close();
  });
});
