import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { mock } from "node:test";
import { Database } from "bun:sqlite";
import { io, type Socket } from "socket.io-client";
import { createWSServer } from "./index.server";
import {
  physicalRosterKey,
  type PhysicalCreateResult,
  type PhysicalMarkerActionType,
  type PhysicalOperationResult,
  type PhysicalScoreboardSnapshot,
  type PhysicalTeamSnapshot
} from "../lib/mathex/physical.schemas";
import { DEFAULT_ROOM_SETTINGS, type ChatMessage, type LogEntry, type RoomSettings } from "../lib/mathex/schemas";
import { buildLeaderboard, exportableResults } from "../lib/mathex/room-state";
import { RoomStore } from "../lib/mathex/rooms.server";
import type { LeaderboardEntry } from "../lib/mathex/schemas";

const question = {
  contents: "2 + 2",
  solutions: [{ type: "number" as const, value: 4, group: 0 }],
  allowEquivalent: true,
  answerComment: "",
  requireAllSolutionGroups: false,
  solutionOrderMatters: false,
  skippable: true
};
const legacyRoomId = "000001";
const legacyQuestion = {
  ...question,
  contents: "A question without an answer key",
  solutions: [],
  requireAllSolutionGroups: true,
  skippable: false
};
const partlyBlankQuestion = {
  ...legacyQuestion,
  contents: "A question with a blank required part",
  solutions: [...question.solutions, { type: "text" as const, value: "   ", group: 1 }]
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
async function createRoom(
  settings: Partial<RoomSettings> = {},
  questions = [question, question, question],
  runningTimeMs = 1000,
  visibilityTracking = false
) {
  const creator = await connect("/rooms");
  const destination = event<string>(creator, "goto");
  creator.emit("newRoom", "Test room", questions, runningTimeMs, visibilityTracking, {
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

async function connectPhysical(role: "host" | "marker" | "scoreboard", code: string, auth = {}) {
  const socket = io(`${base}/physical-${role}-${code}`, {
    autoConnect: false,
    forceNew: true,
    transports: ["websocket"],
    auth
  });
  sockets.push(socket);
  const ready = event<PhysicalScoreboardSnapshot>(socket, "snapshot");
  socket.connect();
  return { socket, snapshot: await ready };
}

async function createPhysicalRound(autoFinishWhenComplete: boolean) {
  const pin = "1234";
  const creator = await connect("/physical");
  const created = await call<PhysicalCreateResult>(creator, "createCompetition", {
    name: "Withdrawal test",
    markerPin: pin,
    questionCount: 1,
    autoFinishWhenComplete,
    teams: [{ name: "Atlas" }, { name: "Birch" }]
  });
  if (!created.ok) throw new Error(created.error);
  const { code, hostToken } = created;
  const [host, marker, scoreboard] = await Promise.all([
    connectPhysical("host", code, { token: hostToken }),
    connectPhysical("marker", code, { code, pin }),
    connectPhysical("scoreboard", code)
  ]);

  async function change(socket: Socket, name: string, ...args: unknown[]) {
    const snapshots = Promise.all(
      [host, marker, scoreboard].map(({ socket }) => event<PhysicalScoreboardSnapshot>(socket, "snapshot"))
    );
    const [result, [hostState, markerState, boardState]] = await Promise.all([
      call<PhysicalOperationResult>(socket, name, ...args),
      snapshots
    ]);
    expect(result).toEqual({ ok: true });
    expect(hostState).toEqual(boardState);
    expect(markerState).toEqual(boardState);
    return boardState;
  }

  return { code, host: host.socket, marker: marker.socket, initial: host.snapshot, change };
}

function markInput(team: PhysicalTeamSnapshot, action: PhysicalMarkerActionType) {
  return { teamId: team.id, action, expectedQuestion: team.currentQuestion, expectedLastActionId: team.lastActionId };
}

async function startRealtime() {
  server = createServer();
  realtime = createWSServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function stopRealtime() {
  for (const socket of sockets.splice(0)) socket.disconnect();
  realtime.dispose();
  realtime.flush();
  await new Promise<void>((resolve) => realtime.io.close(() => resolve()));
}

beforeAll(async () => {
  databasePath = joinPath(mkdtempSync(joinPath(tmpdir(), "maths-room-tests-")), "rooms.sqlite");
  process.env.MATHEX_DB_PATH = databasePath;
  new RoomStore(databasePath).save({
    id: legacyRoomId,
    name: "Legacy room",
    questions: [legacyQuestion, partlyBlankQuestion, question],
    runToken: "legacy-test-token",
    state: "started",
    runningTimeMs: 1000,
    visibilityTracking: false,
    players: new Map(),
    logs: [],
    settings: DEFAULT_ROOM_SETTINGS,
    endsAt: null,
    startedAt: Date.now(),
    chat: []
  });
  await startRealtime();
});
afterAll(async () => {
  await stopRealtime();
  if (previousDatabase === undefined) delete process.env.MATHEX_DB_PATH;
  else process.env.MATHEX_DB_PATH = previousDatabase;
});

describe("online rooms through real sockets", () => {
  test("cannot create a room with a question that has no solutions", async () => {
    const creator = await connect("/rooms");
    for (const requireAllSolutionGroups of [false, true]) {
      const invalid = event<string>(creator, "error");
      const questions = [question, { ...question, solutions: [], requireAllSolutionGroups }];
      creator.emit("newRoom", "Incomplete set", questions, 1000, false);
      expect(await invalid).toContain("Question 2 has no solutions");
    }

    const destination = event<string>(creator, "goto");
    creator.emit("newRoom", "Complete set", [question, question], 1000, false);
    expect(await destination).toContain("/mathex/app/manage?id=");
  });

  test("rejects blank answer keys but allows valid alternatives in each required part", async () => {
    const creator = await connect("/rooms");
    for (const invalidQuestion of [
      { ...question, solutions: [{ type: "expression", value: "   ", group: 0 }] },
      partlyBlankQuestion
    ]) {
      const rejected = event<string>(creator, "error");
      creator.emit("newRoom", "Incomplete set", [question, invalidQuestion], 1000, false);
      expect(await rejected).toContain("Question 2 needs a nonblank answer");
    }

    const destination = event<string>(creator, "goto");
    const completeQuestion = {
      ...partlyBlankQuestion,
      solutions: [...partlyBlankQuestion.solutions, { type: "text", value: "four", group: 1 }]
    };
    creator.emit("newRoom", "Complete set", [completeQuestion], 1000, false);
    expect(await destination).toContain("/mathex/app/manage?id=");
  });

  test("restored questions with missing or blank required answers can be skipped without points", async () => {
    const player = await connect(`/room-${legacyRoomId}`);
    const firstQuestion = event<string>(player, "newQuestion");
    player.emit("join", "Legacy player", "legacy-player");
    expect(await firstQuestion).toBe(legacyQuestion.contents);

    const result = event<boolean>(player, "answerResult");
    const settled = event(player, "stopRunning");
    player.emit("answer", []);
    expect(await result).toBe(false);
    await settled;

    const nextQuestion = event(player, "newQuestion");
    player.emit("skip", 1);
    expect(await nextQuestion).toBe(partlyBlankQuestion.contents);
    const playableQuestion = event(player, "newQuestion");
    player.emit("skip", 2);
    expect(await playableQuestion).toBe(question.contents);
    expect(new RoomStore(databasePath).loadRooms().get(legacyRoomId)!.players.get("legacy-player")).toMatchObject({
      currentQuestion: 3,
      questionsCompleted: 2,
      correctCount: 0,
      skips: 2
    });
  });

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
  test.each([[true], [false]])("a finished room preserves its results with allowLateJoin=%p", async (allowLateJoin) => {
    const { host, id } = await createRoom({ allowLateJoin });
    const zora = await join(id, "Zora", "zora");
    await start(host, zora);
    const nextQuestion = event(zora, "newQuestion");
    zora.emit("skip", 1);
    await nextQuestion;

    const finished = event(zora, "gameFinish");
    const hasFinishTime = (entries: LeaderboardEntry[]) => entries[0]?.totalMs != null;
    const hostStandings = eventWhere(host, "leaderboard", hasFinishTime);
    const playerStandings = eventWhere(zora, "leaderboard", hasFinishTime);
    host.emit("finish");
    const [, finalHostStandings, finalPlayerStandings] = await Promise.all([finished, hostStandings, playerStandings]);
    expect(finalHostStandings).toMatchObject([{ rank: 1, name: "Zora", correctCount: 0, skips: 1 }]);
    const store = new RoomStore(databasePath);
    const savedResults = store.loadRooms().get(id)!;
    expect(savedResults.state).toBe("finished");
    zora.disconnect();

    const late = await connect(`/room-${id}`);
    const denied = event<string>(late, "joinDenied");
    late.emit("join", "Ada", "ada");
    expect(await denied).toBe("This round has finished.");

    const returning = await connect(`/room-${id}`);
    const returned = event(returning, "gameFinish");
    const returnedStandings = event<LeaderboardEntry[]>(returning, "leaderboard");
    const currentHostStandings = event<LeaderboardEntry[]>(host, "leaderboard");
    returning.emit("join", "Zora", "zora");
    await returned;
    expect(await returnedStandings).toEqual(finalPlayerStandings);
    expect(exportableResults(await currentHostStandings)).toEqual(exportableResults(finalHostStandings));
    expect(store.loadRooms().get(id)).toEqual(savedResults);
  });
  test.each(["join", "timer edit"])(
    "an elapsed deadline closes the roster when %s reaches the server first",
    async (first) => {
      const { host, id } = await createRoom({ gameTimerMs: 30000 });
      const alice = await join(id);
      const deadline = eventWhere<number>(alice, "gameEndsAt", (value) => typeof value === "number");
      await start(host, alice);
      const endsAt = await deadline;
      const late = await connect(`/room-${id}`);

      const clock = spyOn(Date, "now").mockReturnValue(endsAt);
      try {
        const finished = event(alice, "gameFinish");
        const denied = event<string>(late, "joinDenied");
        if (first === "timer edit") {
          host.emit("setGameTimer", null);
          await finished;
        }
        late.emit("join", "Bob", "bob");
        const [reason] = await Promise.all([denied, finished]);
        expect(reason).toBe("This round has finished.");
      } finally {
        clock.mockRestore();
      }

      const stored = new RoomStore(databasePath).loadRooms().get(id)!;
      expect(stored.state).toBe("finished");
      expect([...stored.players.keys()]).toEqual(["alice"]);
    }
  );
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
  test("multiple tabs only skip the confirmed question and stay in sync when answering", async () => {
    const questions = [
      { ...question, contents: "Question one", solutions: [{ type: "number" as const, value: 1, group: 0 }] },
      { ...question, contents: "Question two", solutions: [{ type: "number" as const, value: 2, group: 0 }] },
      { ...question, contents: "Question three", skippable: false }
    ];
    const { host, id } = await createRoom({ allowChat: true }, questions);
    const firstTab = await join(id);
    const secondTab = await join(id);
    const secondStarted = event(secondTab, "gameStart");
    const secondFirstQuestion = event<string>(secondTab, "newQuestion");
    await start(host, firstTab);
    await secondStarted;
    expect(await secondFirstQuestion).toBe("Question one");

    const reloadWarning = eventWhere(firstTab, "alert", (type) => type === "warning");
    firstTab.emit("skip"); // Pages loaded before the update do not send the question number.
    await reloadWarning;

    const firstNextQuestion = event<string>(firstTab, "newQuestion");
    const secondNextQuestion = event<string>(secondTab, "newQuestion");
    firstTab.emit("skip", 1);
    secondTab.emit("skip", 1);
    expect(await Promise.all([firstNextQuestion, secondNextQuestion])).toEqual(["Question two", "Question two"]);

    // Chat reaches the host after the server has processed earlier packets from that tab.
    async function waitForSkip(tab: Socket, text: string) {
      const received = eventWhere<ChatMessage>(host, "chatMessage", (message) => message.text === text);
      tab.emit("sendChat", text);
      await received;
    }
    secondTab.emit("skip", 1); // A delayed Q1 confirmation while Q2 is already visible.
    await Promise.all([waitForSkip(firstTab, "First tab confirmed"), waitForSkip(secondTab, "Second tab confirmed")]);

    const store = new RoomStore(databasePath);
    const afterSkip = store.loadRooms().get(id)!;
    expect(afterSkip.players.get("alice")).toMatchObject({
      currentQuestion: 2,
      questionsCompleted: 1,
      skips: 1,
      correctCount: 0
    });
    expect(afterSkip.logs.filter((log) => log.type === "skipped").map((log) => log.questionNumber)).toEqual([1]);

    const firstRunning = event(firstTab, "running");
    const secondRunning = event(secondTab, "running");
    const secondSettled = event(secondTab, "stopRunning");
    secondTab.emit("answer", 2);
    await Promise.all([firstRunning, secondRunning, secondSettled]);

    firstTab.emit("skip", 3);
    await waitForSkip(firstTab, "Unskippable question requested");
    const stored = store.loadRooms().get(id)!;
    expect(stored.players.get("alice")).toMatchObject({
      currentQuestion: 3,
      questionsCompleted: 2,
      skips: 1,
      correctCount: 1,
      finishingTime: null
    });
    expect(stored.logs.filter((log) => log.type === "skipped").map((log) => log.questionNumber)).toEqual([1]);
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
  test("a skip is counted once and the next question waits through a server restart and rejoin", async () => {
    const runningTime = 1500;
    const { host, id } = await createRoom({}, [question, { ...question, contents: "Question two" }], runningTime);
    const alice = await join(id);
    const peer = await join(id);
    await start(host, alice);

    const events: string[] = [];
    alice.on("running", (duration, skippedQuestion) => events.push(`running:${duration}:${skippedQuestion}`));
    alice.on("newQuestion", (contents) => events.push(contents));
    const running = event(alice, "running");
    alice.emit("skip", 1);
    await running;
    const store = new RoomStore(databasePath);
    const pending = store.loadRooms().get(id)!.players.get("alice")!;
    expect(pending).toMatchObject({ currentQuestion: 1, skips: 1, questionsCompleted: 1, correctCount: 0 });
    expect(pending.skipRunningUntil).toBeGreaterThan(Date.now());

    // Rejoining on this socket is an ordered round trip after both attempts.
    const peerResumed = event(peer, "gameStart");
    peer.emit("skip", 1);
    peer.emit("answer", 4);
    peer.emit("join", "Alice", "alice");
    await peerResumed;
    expect(events).toEqual([`running:${runningTime}:1`]);
    await stopRealtime();
    await startRealtime();

    const returning = await connect(`/room-${id}`);
    const resumedEvents: string[] = [];
    returning.on("newQuestion", (contents) => resumedEvents.push(contents));
    returning.on("running", (_, skippedQuestion) => resumedEvents.push(`running:${skippedQuestion}`));
    const remaining = event<number>(returning, "running");
    const delivered = event<string>(returning, "newQuestion");
    returning.emit("join", "Alice", "alice");
    const remainingMs = await remaining;
    expect(remainingMs).toBeGreaterThan(0);
    expect(remainingMs).toBeLessThan(runningTime);
    expect(resumedEvents).toEqual(["running:1"]);
    expect(await delivered).toBe("Question two");
    expect(Date.now()).toBeGreaterThanOrEqual(pending.skipRunningUntil!);
    expect(resumedEvents).toEqual(["running:1", "Question two"]);

    const stored = store.loadRooms().get(id)!;
    expect(stored.players.get("alice")).toMatchObject({ currentQuestion: 2, skipRunningUntil: null });
    expect(stored.logs).toEqual([expect.objectContaining({ type: "skipped", questionNumber: 1 })]);
    returning.disconnect();
    const reopened = await connect(`/room-${id}`);
    const afterTrip = event<string>(reopened, "newQuestion");
    reopened.emit("join", "Alice", "alice");
    expect(await afterTrip).toBe("Question two");
    const finished = event(reopened, "gameFinish");
    reopened.on("running", () => resumedEvents.push("final running"));
    reopened.emit("skip", 2);
    await finished;
    expect(resumedEvents).toEqual(["running:1", "Question two"]);
    expect(store.loadRooms().get(id)!.players.get("alice")).toMatchObject({
      currentQuestion: 2,
      skipRunningUntil: null,
      finishingTime: expect.any(Number),
      skips: 2,
      questionsCompleted: 2,
      correctCount: 0
    });
  });

  test.each(["finish", "kick"] as const)("host %s cancels a pending skip trip", async (action) => {
    const { host, id } = await createRoom();
    const alice = await join(id);
    await start(host, alice);
    const questions: string[] = [];
    alice.on("newQuestion", (contents) => questions.push(contents));
    const running = event(alice, "running");
    alice.emit("skip", 1);
    await running;
    const done = event(alice, action === "finish" ? "gameFinish" : "kicked");
    host.emit(action, ...(action === "kick" ? ["alice"] : []));
    await done;
    await Bun.sleep(1050);
    expect(questions).toEqual([]);
    const stored = new RoomStore(databasePath).loadRooms().get(id)!;
    expect(stored.logs.filter((entry) => entry.type === "skipped")).toHaveLength(1);
    if (action === "finish") {
      expect(stored.players.get("alice")).toMatchObject({
        currentQuestion: 1,
        skipRunningUntil: null,
        skips: 1,
        questionsCompleted: 1,
        correctCount: 0
      });
    } else {
      expect(stored.players.has("alice")).toBe(false);
    }
  });
  test.each(["upcoming", "elapsed"] as const)("an %s room deadline cancels a restored skip trip", async (deadline) => {
    const { host, id } = await createRoom({ gameTimerMs: 30000 });
    const alice = await join(id);
    await start(host, alice);
    const running = event(alice, "running");
    alice.emit("skip", 1);
    await running;
    await stopRealtime();

    const store = new RoomStore(databasePath);
    const pending = store.loadRooms().get(id)!;
    pending.endsAt = Date.now() + (deadline === "upcoming" ? 250 : -1);
    expect(pending.endsAt).toBeLessThan(pending.players.get("alice")!.skipRunningUntil!);
    store.save(pending);
    await startRealtime();

    const returning = await connect(`/room-${id}`);
    const questions: string[] = [];
    returning.on("newQuestion", (contents) => questions.push(contents));
    const finished = event(returning, "gameFinish");
    returning.emit("join", "Alice", "alice");
    await finished;
    await Bun.sleep(1050);
    expect(questions).toEqual([]);
    const stored = store.loadRooms().get(id)!;
    expect(stored.state).toBe("finished");
    expect(stored.players.get("alice")).toMatchObject({
      currentQuestion: 1,
      skipRunningUntil: null,
      skips: 1,
      questionsCompleted: 1,
      correctCount: 0
    });
  });
  test.each(["answer", "skip"] as const)("fair play tracking stops after a final %s", async (action) => {
    const { host, id } = await createRoom({}, [question], 1000, true);
    const alice = await join(id);
    const bob = await join(id, "Bob", "bob");
    const bobStarted = event(bob, "gameStart");
    await start(host, alice);
    await bobStarted;

    const aliceLeft = event<LogEntry>(host, "log");
    alice.emit("visibilityChange", true);
    const departure = await aliceLeft;
    expect(departure).toMatchObject({ playerId: "alice", type: "visibility", detail: "left the game tab" });

    const aliceFinished = event(alice, "gameFinish");
    if (action === "answer") alice.emit("answer", 4);
    else alice.emit("skip", 1);
    await aliceFinished;

    // The rejoin response confirms the server has processed Alice's earlier packets on this socket.
    const aliceRejoined = event(alice, "gameFinish");
    alice.emit("visibilityChange", false);
    alice.emit("visibilityChange", true);
    alice.emit("visibilityChange", false);
    alice.emit("join", "Alice", "alice");
    await aliceRejoined;

    const live = new RoomStore(databasePath).loadRooms().get(id)!;
    const aliceState = live.players.get("alice")!;
    const aliceVisibility = live.logs.filter((log) => log.playerId === "alice" && log.type === "visibility");
    const secondsAway = Math.ceil((aliceState.finishingTime! - departure.timestamp) / 1000);
    expect(live.state).toBe("started");
    expect(aliceState).toMatchObject({ visibilityFlags: 1, awaySince: null });
    expect(aliceVisibility).toEqual([
      departure,
      expect.objectContaining({ timestamp: aliceState.finishingTime, detail: `finished after ${secondsAway}s away` })
    ]);

    const bobLeft = event<LogEntry>(host, "log");
    bob.emit("visibilityChange", true);
    expect(await bobLeft).toMatchObject({ playerId: "bob", detail: "left the game tab" });
    const bobReturned = event<LogEntry>(host, "log");
    bob.emit("visibilityChange", false);
    expect(await bobReturned).toMatchObject({ playerId: "bob", detail: expect.stringMatching(/^returned after /) });

    const bobLeftAgain = event<LogEntry>(host, "log");
    bob.emit("visibilityChange", true);
    const bobDeparture = await bobLeftAgain;
    const bobAwayClosed = event<LogEntry>(host, "log");
    const bobFinished = event(bob, "gameFinish");
    host.emit("finish");
    await bobFinished;
    const roomClosure = await bobAwayClosed;

    const bobRejoined = event(bob, "gameFinish");
    bob.emit("visibilityChange", false);
    bob.emit("visibilityChange", true);
    bob.emit("join", "Bob", "bob");
    await bobRejoined;

    const finished = new RoomStore(databasePath).loadRooms().get(id)!;
    const bobState = finished.players.get("bob")!;
    expect(finished.state).toBe("finished");
    expect(finished.players.get("alice")?.finishingTime).toBe(aliceState.finishingTime);
    expect(bobState).toMatchObject({ visibilityFlags: 2, awaySince: null });
    expect(finished.logs.filter((log) => log.type === "visibility")).toHaveLength(6);
    expect(finished.logs.at(-1)).toEqual(roomClosure);
    expect(roomClosure).toMatchObject({
      playerId: "bob",
      timestamp: bobState.finishingTime,
      detail: `finished after ${Math.ceil((bobState.finishingTime! - bobDeparture.timestamp) / 1000)}s away`
    });
    expect(buildLeaderboard(finished)).toMatchObject([
      {
        rank: 1,
        name: "Alice",
        correctCount: action === "answer" ? 1 : 0,
        skips: action === "skip" ? 1 : 0,
        visibilityFlags: 1
      },
      { rank: 2, name: "Bob", correctCount: 0, visibilityFlags: 2 }
    ]);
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
  test("a finisher sees an active opponent until the host ends the round", async () => {
    const { host, id } = await createRoom({}, [question, question]);
    const alice = await join(id);
    const lobbyStandings = eventWhere<LeaderboardEntry[]>(alice, "leaderboard", (entries) => entries.length === 2);
    const bob = await join(id, "Bob", "private-bob");
    const bobEntry = (entries: LeaderboardEntry[]) => entries.find((entry) => entry.name === "Bob");
    expect(bobEntry(await lobbyStandings)).toMatchObject({ hasStarted: false, correctCount: 0, totalMs: null });

    const startedStandings = event<LeaderboardEntry[]>(alice, "leaderboard");
    await start(host, alice);
    expect(bobEntry(await startedStandings)).toMatchObject({ hasStarted: true, correctCount: 0, totalMs: null });

    const aliceReady = event(alice, "stopRunning");
    const bobReady = event(bob, "stopRunning");
    alice.emit("answer", 4);
    bob.emit("answer", 4);
    await Promise.all([aliceReady, bobReady]);

    const aliceFinished = event(alice, "gameFinish");
    const partialStandings = eventWhere<LeaderboardEntry[]>(alice, "leaderboard", (entries) =>
      entries.some((entry) => entry.name === "Alice" && entry.totalMs !== null)
    );
    alice.emit("answer", 4);
    await aliceFinished;
    const partial = await partialStandings;
    const aliceTime = partial.find((entry) => entry.name === "Alice")?.totalMs;
    expect(aliceTime).toEqual(expect.any(Number));
    const activeBob = bobEntry(partial);
    expect(activeBob).toMatchObject({
      playerId: expect.stringMatching(/^[0-9a-f]{64}$/),
      hasStarted: true,
      totalMs: null,
      correctCount: 1
    });
    expect(activeBob).not.toHaveProperty("startingTime");
    expect(activeBob).not.toHaveProperty("finishingTime");

    const finalStandings = eventWhere<LeaderboardEntry[]>(alice, "leaderboard", (entries) =>
      entries.some((entry) => entry.name === "Bob" && entry.totalMs !== null)
    );
    host.emit("finish");
    const final = await finalStandings;
    expect(bobEntry(final)).toMatchObject({ hasStarted: true, correctCount: 1, totalMs: expect.any(Number) });
    expect(final.find((entry) => entry.name === "Alice")?.totalMs).toBe(aliceTime);
  }, 10000);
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
    alice.emit("skip", 1);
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

  test("expired games finish at their saved deadline on startup", async () => {
    const { host, id } = await createRoom({ gameTimerMs: 30000 }, [question, question]);
    const alice = await join(id);
    await join(id, "Zoe", "zoe");
    await start(host, alice);
    const store = new RoomStore(databasePath);
    const room = store.loadRooms().get(id)!;
    expect(room.endsAt).toBeGreaterThan(Date.now());

    // Model a 30-second timer that was reset 15 seconds into a past round.
    const deadline = Date.now() - 10_000;
    const startedAt = deadline - 45_000;
    const earlyFinish = startedAt + 4_000;
    room.startedAt = startedAt;
    room.endsAt = deadline;
    Object.assign(room.players.get("alice")!, {
      startingTime: startedAt,
      finishingTime: earlyFinish,
      currentQuestion: 2,
      correctCount: 1,
      correctReachedAtMs: startedAt + 2_000,
      questionsCompleted: 2,
      skips: 1
    });
    Object.assign(room.players.get("zoe")!, {
      startingTime: startedAt,
      currentQuestion: 2,
      correctCount: 1,
      correctReachedAtMs: startedAt + 1_000,
      questionsCompleted: 1
    });
    store.save(room);

    const restored = createWSServer(createServer());
    const db = new Database(databasePath, { readonly: true });
    try {
      // Read SQLite directly so this assertion cannot trigger recovery itself.
      const row = db.query<{ data: string }, [string]>("SELECT data FROM mathex_rooms WHERE id = ?").get(id)!;
      const stored = JSON.parse(row.data);
      expect(stored).toMatchObject({ state: "finished", endsAt: null });
      expect(stored.players).toContainEqual(["alice", expect.objectContaining({ finishingTime: earlyFinish })]);
      expect(stored.players).toContainEqual(["zoe", expect.objectContaining({ finishingTime: deadline })]);

      const leaderboard = buildLeaderboard(store.loadRooms().get(id)!);
      const json = JSON.stringify(exportableResults(leaderboard));
      expect(JSON.parse(json)).toEqual([
        expect.objectContaining({ rank: 1, name: "Zoe", correctCount: 1, totalMs: 45_000 }),
        expect.objectContaining({ rank: 2, name: "Alice", correctCount: 1, totalMs: 4_000 })
      ]);
    } finally {
      db.close();
      restored.dispose();
      restored.flush();
      await restored.io.close();
    }
  });

  test("an overdue room closes saved away time at the deadline", async () => {
    const { host, id } = await createRoom({ gameTimerMs: 30000 }, [question], 1000, true);
    const alice = await join(id);
    await start(host, alice);
    const aliceLeft = event<LogEntry>(host, "log");
    alice.emit("visibilityChange", true);
    const departure = await aliceLeft;
    const deadline = new RoomStore(databasePath).loadRooms().get(id)!.endsAt;
    expect(deadline).toBeGreaterThan(Date.now());
    const db = new Database(databasePath);
    const row = db.query<{ data: string }, [string]>("SELECT data FROM mathex_rooms WHERE id = ?").get(id)!;
    const stored = JSON.parse(row.data);
    const cutoff = departure.timestamp + 1500;
    stored.endsAt = cutoff;
    db.query("UPDATE mathex_rooms SET data = ? WHERE id = ?").run(JSON.stringify(stored), id);
    db.close();
    const secondServer = createServer();
    const clock = spyOn(Date, "now").mockReturnValue(cutoff + 30000);
    const restored = createWSServer(secondServer);
    clock.mockRestore();
    const finished = new RoomStore(databasePath).loadRooms().get(id)!;
    restored.dispose();
    restored.flush();
    restored.io.close();
    const finishedPlayer = finished.players.get("alice")!;
    expect(finished.state).toBe("finished");
    expect(finishedPlayer).toMatchObject({ visibilityFlags: 1, awaySince: null, finishingTime: cutoff });
    expect(finished.logs.filter((log) => log.type === "visibility")).toEqual([
      departure,
      expect.objectContaining({ playerId: "alice", timestamp: cutoff, detail: "finished after 2s away" })
    ]);
  });
});

describe("physical auto-finish through real sockets", () => {
  test.each([
    ["running", "updateTeams"],
    ["paused", "updateTeams"],
    ["running", "removeTeam"]
  ] as const)("last unfinished team withdrawn while %s via %s", async (state, operation) => {
    const { code, host, marker, initial, change } = await createPhysicalRound(true);
    const [atlas, birch] = initial.teams;
    await change(host, "start");
    const marked = await change(marker, "mark", markInput(atlas, "correct"));
    expect(marked.state).toBe("running");
    const [completed] = marked.teams;
    expect(completed).toMatchObject({ id: atlas.id, correct: 1, currentQuestion: 2, rank: 1 });

    const roster = { expectedRoster: physicalRosterKey(initial.teams), teams: [atlas] };
    let paused: PhysicalScoreboardSnapshot | undefined;
    if (state === "paused") {
      await change(marker, "mark", markInput(birch, "wrong"));
      paused = await change(host, "pause");
      expect(
        await call<PhysicalOperationResult>(host, "updateTeams", { ...roster, confirmedRemovals: [] })
      ).toMatchObject({ ok: false, error: expect.stringContaining("has marks") });
    } else {
      await Bun.sleep(10);
    }

    const confirmedRemovals = paused ? [birch.id] : [];
    const input = operation === "updateTeams" ? { ...roster, confirmedRemovals } : birch.id;
    const finished = await change(host, operation, input);
    expect(finished.state).toBe("finished");
    expect(finished.teams).toEqual([completed]);
    if (paused) expect(finished.elapsedMs).toBe(paused.elapsedMs);
    else expect(finished.elapsedMs).toBeGreaterThan(marked.elapsedMs);

    const database = new Database(databasePath, { readonly: true });
    try {
      const row = database
        .query<{ data: string }, [string]>("SELECT data FROM mathex_physical_competitions WHERE code = ?")
        .get(code)!;
      const persisted = JSON.parse(row.data);
      expect(persisted).toMatchObject({
        state: "finished",
        elapsedBeforeRunMs: finished.elapsedMs,
        runningSince: null,
        actions: [{ id: completed.lastActionId, teamId: atlas.id }]
      });
      expect(persisted.teams.map(([id]: [string, unknown]) => id)).toEqual([atlas.id]);
    } finally {
      database.close();
    }
    expect(
      await call<PhysicalOperationResult>(marker, "undo", { teamId: atlas.id, actionId: completed.lastActionId })
    ).toEqual({ ok: false, error: "Competition is not active" });
    expect(await call<PhysicalOperationResult>(marker, "mark", markInput(atlas, "correct"))).toEqual({
      ok: false,
      error: "Competition is not running"
    });

    await Bun.sleep(10);
    const { snapshot: reloaded } = await connectPhysical("scoreboard", code);
    expect(reloaded).toMatchObject({ state: "finished", elapsedMs: finished.elapsedMs, teams: [completed] });
    expect(reloaded.serverNow).toBeGreaterThan(finished.serverNow);
  });

  test("with auto-finish disabled, the host still finishes the round manually", async () => {
    const { host, marker, initial, change } = await createPhysicalRound(false);
    const [atlas] = initial.teams;
    await change(host, "start");
    await change(marker, "mark", markInput(atlas, "correct"));
    const saved = await change(host, "updateTeams", {
      expectedRoster: physicalRosterKey(initial.teams),
      teams: [atlas],
      confirmedRemovals: []
    });
    expect(saved).toMatchObject({ state: "running", teams: [{ id: atlas.id, currentQuestion: 2, correct: 1 }] });
    expect((await change(host, "finish")).state).toBe("finished");
  });

  test("an unfinished team keeps the round open until its final mark", async () => {
    const { host, marker, initial, change } = await createPhysicalRound(true);
    const [atlas, birch] = initial.teams;
    const lobby = await change(host, "updateTeams", {
      expectedRoster: physicalRosterKey(initial.teams),
      teams: [atlas, birch, { id: "new-team", name: "Cedar", group: "Year 9" }],
      confirmedRemovals: []
    });
    expect(lobby.state).toBe("lobby");
    const cedar = lobby.teams.find((team) => team.name === "Cedar")!;
    await change(host, "start");
    await change(marker, "mark", markInput(atlas, "correct"));
    const saved = await change(host, "removeTeam", birch.id);
    expect(saved).toMatchObject({ state: "running", teams: [{ id: atlas.id }, { id: cedar.id, currentQuestion: 1 }] });
    expect(
      await call<PhysicalOperationResult>(host, "updateTeams", {
        expectedRoster: physicalRosterKey(saved.teams),
        teams: [],
        confirmedRemovals: [atlas.id, cedar.id]
      })
    ).toMatchObject({ ok: false });
    const finished = await change(marker, "mark", markInput(cedar, "skip"));
    expect(finished).toMatchObject({
      state: "finished",
      teams: [
        { id: atlas.id, correct: 1, rank: 1 },
        { id: cedar.id, group: "Year 9", skipped: 1, rank: 1 }
      ]
    });
  });
});
