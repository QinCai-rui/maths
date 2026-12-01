<script lang="ts">
  import { beforeNavigate, goto } from "$app/navigation";
  import { page } from "$app/state";
  import { DropdownMenu } from "bits-ui";
  import { toggleMode } from "mode-watcher";
  import { renderToString } from "katex";
  import type { Socket } from "socket.io-client";
  import { io } from "#lib/mathex/connection.js";
  import { onMount, tick, untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import { copyText } from "#lib/utils.js";
  import { missingRoomSolutionError, QuestionSet } from "#lib/mathex/schemas.js";
  import { downloadSetJson, MATHEX_DRAFT_KEY } from "#lib/mathex/set-draft.js";
  import { pdfOptionIssues, questionIssues } from "#lib/mathex/set-issues.js";
  import type {
    CollaborativeQuestionValue,
    CollaborativeSetClientToServerEvents,
    CollaborativeSetServerToClientEvents,
    CollaborativeSetSnapshot,
    AgentTokenInfo,
    ApplyClientHistoryTarget,
    CollaboratorPresence,
    DraftQuestionValue,
    QuestionLock
  } from "#lib/mathex/collaborative-set.schemas.js";
  import type { SetShareClientToServerEvents, SetShareServerToClientEvents } from "#lib/mathex/set-share.schemas.js";
  import { escapeMathForHtml, parseStoredMath, storedMathMatches, stripTags } from "#lib/mathex/content.js";
  import QuestionSheet from "./QuestionSheet.svelte";
  import RichText from "./RichText.svelte";
  import ProofSlip from "./ProofSlip.svelte";
  import Modal from "./Modal.svelte";
  import { flip } from "svelte/animate";
  import { fade, slide } from "svelte/transition";
  import { EASE, ms, pop, sheetIn } from "./motion.js";
  import { SvelteMap } from "svelte/reactivity";
  import { CollaborativeSetDraft, DraftPdfOptions, DraftQuestion } from "#lib/mathex/collaborative-set.schemas.js";
  import { readLiveDrafts, writeLiveDrafts, type CoverDetails, type LiveDraft } from "./live-edit-recovery.js";
  import {
    ArrowDown,
    ArrowUp,
    ChevronLeft,
    ChevronRight,
    CircleAlert,
    CircleCheck,
    Copy,
    Eye,
    FileJson,
    FilePlus2,
    FolderOpen,
    GripVertical,
    Link2,
    LockKeyhole,
    Moon,
    PanelLeft,
    Plus,
    Radio,
    Redo2,
    ScrollText,
    Send,
    Sun,
    Trash2,
    TriangleAlert,
    Bot,
    Undo2,
    Upload,
    UsersRound,
    WifiOff,
    X
  } from "@lucide/svelte/icons";

  interface Props {
    sessionToken?: string;
  }

  type HistoryEntry = {
    before: CollaborativeSetSnapshot;
    after: CollaborativeSetSnapshot;
    target: ApplyClientHistoryTarget;
    summary: string;
    status: "applied" | "undone";
  };

  const ROOM_SET_KEY = "mathex-room-set";
  const MAX_QUESTIONS = 100;
  const QUESTION_SEND_DELAY_MS = 300;
  const SETTINGS_SEND_DELAY_MS = 600;
  const CoverDraft = CollaborativeSetDraft.omit({ questions: true });
  const emptyQuestion = (): DraftQuestionValue => ({
    contents: "",
    solutions: [],
    allowEquivalent: true,
    answerComment: "",
    requireAllSolutionGroups: false,
    solutionOrderMatters: false,
    skippable: true
  });
  const defaultPdfOptions = () => QuestionSet.shape.pdfOptions.parse(undefined);
  const shareExpiries = [
    { value: 3_600_000, label: "1 hour" },
    { value: 21_600_000, label: "6 hours" },
    { value: 43_200_000, label: "12 hours" },
    { value: 86_400_000, label: "24 hours" }
  ] as const;
  const shareTabs = [
    { id: "live", icon: Radio },
    { id: "copy", icon: Send, label: "Send a copy" },
    { id: "agent", icon: Bot, label: "Agent access" }
  ] as const;
  type ShareTab = (typeof shareTabs)[number]["id"];
  const shareId = $props.id();

  let { sessionToken }: Props = $props();

  // ── Document state ────────────────────────────────────────────────────────
  let socket = $state.raw<Socket<CollaborativeSetServerToClientEvents, CollaborativeSetClientToServerEvents> | null>(
    null
  );
  let questions = $state<CollaborativeQuestionValue[]>([]);
  let setName = $state("");
  let instructions = $state("");
  let pdfOptions = $state(defaultPdfOptions());
  let currentQuestionId = $state<string | null>(null);
  let coverOpen = $state(false);
  let currentQuestion = $derived(coverOpen ? null : questions.find(({ id }) => id === currentQuestionId) || null);
  let currentQuestionIndex = $derived(questions.findIndex(({ id }) => id === currentQuestionId));
  let loadedQuestionIds = $state<Record<string, boolean>>({});
  let questionHash = $state(typeof window === "undefined" ? "" : window.location.hash.slice(1));
  let currentQuestionLoaded = $derived(!!currentQuestion && (!sessionToken || loadedQuestionIds[currentQuestion.id]));
  // The cover counts as position -1, so moving from it to any question slides forward.
  let sheetPosition = $derived(coverOpen ? -1 : currentQuestionIndex);
  let sheetDirection = $state(1);
  let lastSheetPosition = -1;
  $effect.pre(() => {
    const position = sheetPosition;
    if (position !== lastSheetPosition) sheetDirection = position > lastSheetPosition ? 1 : -1;
    lastSheetPosition = position;
  });

  // ── Live collaboration state ──────────────────────────────────────────────
  let collaborators = $state<CollaboratorPresence[]>([]);
  let locks = $state<QuestionLock[]>([]);
  let ownedLocks = $state<Record<string, boolean>>({});
  let acquiringQuestionId = $state<string | null>(null);
  let joined = $state(false);
  let joining = $state(false);
  let connected = $state(false);
  let hostSession = $state(false);
  let deleted = $state(false);
  let sessionStatus = $state<"active" | "ended">("active");
  let displayName = $state("");
  let ready = $state(false);
  let localDraftProblem = $state<"conflict" | "failed" | null>(null);
  let draftLoadFailed = $state(false);
  let lastStoredDraft: string | null = null;
  let lastSavedContent = $state("");
  let localDraft = $derived(JSON.stringify(plainSet()));
  let localSaved = $derived(!ready || draftLoadFailed || localDraft === lastSavedContent);
  let lastServerMetadata = "";
  const questionLoads = new Map<string, Promise<boolean>>();
  let allQuestionsLoad: Promise<boolean> | null = null;
  let localTimer: ReturnType<typeof setTimeout> | null = null;
  let lockHeartbeat: ReturnType<typeof setInterval> | null = null;
  let activeQuestionCard = $state.raw<HTMLElement | null>(null);
  let closingSocket = false;

  // ── Live draft recovery ───────────────────────────────────────────────────
  let liveReady = $state(false);
  let liveDrafts = $state.raw<LiveDraft[]>([]);
  let recoveryOpen = $state(false);
  let restoring = $state(false);
  let recoveryStorageFailed = $state(false);
  const serverQuestions = new SvelteMap<string, string>();
  const sentDrafts = new Map<string, LiveDraft>();
  const liveEditTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const releasedEdits = new SvelteMap<
    string,
    {
      transaction: NonNullable<typeof liveTransaction>;
      acceptedQuestion: string | undefined;
      done: Promise<void>;
      resolve: () => void;
    }
  >();
  let reviewableDrafts = $derived(liveDrafts.filter((draft) => draft.recoverable || recoveryStorageFailed));

  // ── UI state ──────────────────────────────────────────────────────────────
  let root = $state<HTMLElement | null>(null);
  let contentsOpen = $state(false);
  let shareOpen = $state(false);
  let shareTab = $state<ShareTab>("live");
  // ── Agent tokens ──────────────────────────────────────────────────────────
  const agentExpiries = [
    { label: "15 min", value: 15 * 60_000 },
    { label: "1 hour", value: 60 * 60_000 },
    { label: "8 hours", value: 8 * 60 * 60_000 },
    { label: "24 hours", value: 24 * 60 * 60_000 }
  ];
  let agentTokens = $state<AgentTokenInfo[]>([]);
  let agentLabel = $state("");
  let agentLevel = $state<"editor" | "host">("editor");
  let agentExpiryMs = $state(60 * 60_000);
  let agentSecret = $state("");
  let agentBusy = $state(false);
  const apiDocsUrl = typeof window === "undefined" ? "" : `${window.location.origin}/mathex/app/api/llms.txt`;
  /** Identifies this browser as the minter, so editors can manage only their own tokens. */
  function agentMinterKey() {
    let key = localStorage.getItem("mathex-agent-minter");
    if (!key) {
      key = crypto.randomUUID().replaceAll("-", "");
      localStorage.setItem("mathex-agent-minter", key);
    }
    return key;
  }
  function refreshAgentTokens() {
    socket?.emit("listAgentTokens", { minterKey: agentMinterKey() }, (result) => {
      if (result.ok) agentTokens = result.tokens;
    });
  }
  function prepareAgentTab() {
    agentSecret = "";
    agentLabel ||= `${displayName || "My"}'s agent`.slice(0, 32);
    if (!isHost) agentLevel = "editor";
    refreshAgentTokens();
  }
  function createAgentToken() {
    agentBusy = true;
    socket?.emit(
      "createAgentToken",
      { label: agentLabel, level: agentLevel, expiresInMs: agentExpiryMs, minterKey: agentMinterKey() },
      (result) => {
        agentBusy = false;
        if (!result.ok) return toast.error(result.error);
        agentSecret = result.token;
        refreshAgentTokens();
      }
    );
  }
  function revokeAgentToken(id: string) {
    socket?.emit("revokeAgentToken", { id, minterKey: agentMinterKey() }, (result) => {
      if (result && !result.ok) return toast.error(result.error);
      refreshAgentTokens();
    });
  }
  let agentPrompt = $derived(
    agentSecret ? `Use the Mathex API to edit my question set. Read ${apiDocsUrl} first. Token: ${agentSecret}` : ""
  );
  // ── Owner PIN ─────────────────────────────────────────────────────────────
  let hasOwnerPin = $state(false);
  let goLivePin = $state("");
  let ownerPinInput = $state("");
  let ownerPinBusy = $state(false);
  const validPin = (pin: string) => /^\d{6,12}$/.test(pin);
  function hostTokenKey() {
    return `mathex-collab-host:${sessionToken}`;
  }
  function setOwnerPin() {
    if (!validPin(ownerPinInput)) return toast.error("The owner PIN must be 6 to 12 digits");
    ownerPinBusy = true;
    socket?.emit("setOwnerPin", { pin: ownerPinInput }, (result) => {
      ownerPinBusy = false;
      if (!result.ok) return toast.error(result.error);
      ownerPinInput = "";
      hasOwnerPin = true;
      toast.success("Owner PIN saved");
    });
  }
  function claimHost() {
    if (!validPin(ownerPinInput)) return toast.error("The owner PIN must be 6 to 12 digits");
    ownerPinBusy = true;
    socket?.emit("claimHost", { pin: ownerPinInput }, (result) => {
      ownerPinBusy = false;
      if (!result.ok) return toast.error(result.error);
      ownerPinInput = "";
      localStorage.setItem(hostTokenKey(), result.hostToken);
      hostSession = true;
      shareOpen = false;
      toast.success("You are the host again. Other browsers lost host access.");
    });
  }
  let goLiveName = $state("");
  let creating = $state(false);
  let shareExpiryMs = $state<(typeof shareExpiries)[number]["value"]>(86_400_000);
  let shareUrl = $state("");
  let shareExpiresAt = $state<number | null>(null);
  let shareCopyOptions = $state<HTMLDivElement | null>(null);
  let shareLinkInput = $state<HTMLInputElement | null>(null);
  let sharing = $state(false);
  let checksOpen = $state(false);
  let unloadedCount = $state(0);
  let pendingDeleteQuestion = $state<CollaborativeQuestionValue | null>(null);
  let confirmNewSet = $state(false);
  let pendingImport = $state.raw<{ filename: string; source: { questions: unknown[] } } | null>(null);
  let confirmEndSession = $state(false);
  let dragId = $state<string | null>(null);
  let dropIndex = $state<number | null>(null);

  // ── History ───────────────────────────────────────────────────────────────
  let undoHistory = $state<HistoryEntry[]>([]);
  let historyBusy = $state(false);
  let historyTimer: ReturnType<typeof setTimeout> | null = null;
  let localBaseline: CollaborativeSetSnapshot | null = null;
  let liveTransaction: { before: CollaborativeSetSnapshot; target: ApplyClientHistoryTarget; summary: string } | null =
    null;
  let applyingLocalHistory = false;

  let isHost = $derived(hostSession);
  let canEditSet = $derived(!sessionToken || (liveReady && isHost && sessionStatus === "active"));
  let lastUndo = $derived([...undoHistory].reverse().find((entry) => entry.status === "applied"));
  let nextRedo = $derived(undoHistory.find((entry) => entry.status === "undone"));
  let canUndo = $derived(!!lastUndo && historyAvailable(lastUndo));
  let canRedo = $derived(!!nextRedo && historyAvailable(nextRedo));
  let sessionUrl = $derived(
    sessionToken && typeof window !== "undefined"
      ? `${window.location.origin}/mathex/app/create/editor/${sessionToken}`
      : ""
  );

  function withId(question: DraftQuestionValue): CollaborativeQuestionValue {
    return { id: crypto.randomUUID(), ...question };
  }

  function plainQuestion(question: CollaborativeQuestionValue): DraftQuestionValue {
    return {
      contents: question.contents,
      solutions: question.solutions,
      allowEquivalent: question.allowEquivalent,
      answerComment: question.answerComment,
      requireAllSolutionGroups: question.requireAllSolutionGroups,
      solutionOrderMatters: question.solutionOrderMatters,
      skippable: question.skippable
    };
  }

  function plainSet() {
    return { name: setName, instructions, questions: questions.map(plainQuestion), pdfOptions };
  }

  // Svelte state proxies are not always structured-cloneable; documents are JSON by design.
  function cloneDocument<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  function editorSnapshot(): CollaborativeSetSnapshot {
    return cloneDocument({
      ...plainSet(),
      sessionToken: sessionToken || "___________________________________________",
      status: sessionStatus,
      questions,
      updatedAt: 0
    });
  }

  function sameValue(left: unknown, right: unknown) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  function historyAvailable(entry: HistoryEntry) {
    if (!sessionToken) return true;
    if (!liveReady || historyBusy) return false;
    const cover = pendingDraft("details");
    if (!cover) return true;
    // Invalid print settings stay editable without blocking history for another section.
    return entry.target.type !== "details" && !cover.sent?.length && !DraftPdfOptions.safeParse(pdfOptions).success;
  }

  function localChange(before: CollaborativeSetSnapshot, after: CollaborativeSetSnapshot) {
    const beforeIds = before.questions.map(({ id }) => id);
    const afterIds = after.questions.map(({ id }) => id);
    const added = after.questions.find(({ id }) => !beforeIds.includes(id));
    if (added) {
      const index = after.questions.findIndex(({ id }) => id === added.id);
      return {
        target: { type: "structure", action: "add", questionId: added.id } as ApplyClientHistoryTarget,
        summary: `add question ${index + 1}`
      };
    }
    const removed = before.questions.find(({ id }) => !afterIds.includes(id));
    if (removed) {
      const index = before.questions.findIndex(({ id }) => id === removed.id);
      return {
        target: { type: "structure", action: "delete", questionId: removed.id } as ApplyClientHistoryTarget,
        summary: `delete question ${index + 1}`
      };
    }
    if (!sameValue(beforeIds, afterIds)) {
      const questionId = afterIds.find((id, index) => beforeIds[index] !== id) || afterIds[0];
      return {
        target: { type: "structure", action: "move", questionId } as ApplyClientHistoryTarget,
        summary: "reorder questions"
      };
    }
    const changed = after.questions.find((question, index) => !sameValue(question, before.questions[index]));
    if (changed) {
      const index = after.questions.findIndex(({ id }) => id === changed.id);
      return {
        target: { type: "question", questionId: changed.id } as ApplyClientHistoryTarget,
        summary: `edit question ${index + 1}`
      };
    }
    return { target: { type: "details" } as ApplyClientHistoryTarget, summary: "edit cover and settings" };
  }

  function flushHistory() {
    if (sessionToken) return;
    const baseline = localBaseline;
    if (applyingLocalHistory || !baseline) return;
    if (historyTimer) clearTimeout(historyTimer);
    historyTimer = null;
    const after = editorSnapshot();
    if (sameValue(baseline, after)) return;
    const change = localChange(baseline, after);
    undoHistory = [
      ...undoHistory.filter((entry) => entry.status !== "undone"),
      { summary: change.summary, before: baseline, after, target: change.target, status: "applied" as const }
    ].slice(-100);
    localBaseline = cloneDocument(after);
  }

  function scheduleHistory() {
    if (sessionToken || applyingLocalHistory || !localBaseline) return;
    if (historyTimer) clearTimeout(historyTimer);
    historyTimer = setTimeout(flushHistory, 1_000);
  }

  function beginLiveTransaction(target: ApplyClientHistoryTarget, summary: string) {
    if (!sessionToken || liveTransaction) return;
    liveTransaction = { before: editorSnapshot(), target, summary };
  }

  function commitLiveTransaction(acceptedQuestion?: string) {
    const transaction = liveTransaction;
    if (!transaction) return;
    liveTransaction = null;
    recordLiveTransaction(transaction, acceptedQuestion);
  }

  function recordLiveTransaction(transaction: NonNullable<typeof liveTransaction>, acceptedQuestion?: string) {
    const after = editorSnapshot();
    if (transaction.target.type === "question") {
      if (acceptedQuestion === undefined) return;
      const { questionId } = transaction.target;
      const index = after.questions.findIndex(({ id }) => id === questionId);
      if (index < 0) return;
      const before = transaction.before.questions.find(({ id }) => id === questionId);
      if (!before || JSON.stringify(plainQuestion(before)) === acceptedQuestion) return;
      after.questions[index] = { id: questionId, ...JSON.parse(acceptedQuestion) };
    }
    if (!sameValue(transaction.before, after)) {
      undoHistory = [
        ...undoHistory.filter((entry) => entry.status !== "undone"),
        { ...transaction, after, status: "applied" as const }
      ].slice(-100);
    }
  }

  function applySnapshot(snapshot: CollaborativeSetSnapshot) {
    applyingLocalHistory = true;
    setName = snapshot.name;
    instructions = snapshot.instructions;
    questions = cloneDocument(snapshot.questions);
    pdfOptions = cloneDocument(snapshot.pdfOptions);
    if (!currentQuestionId || !questions.some(({ id }) => id === currentQuestionId)) {
      currentQuestionId = questions[0]?.id || null;
    }
    if (!sessionToken) {
      localBaseline = editorSnapshot();
      scheduleLocalSave();
    }
    queueMicrotask(() => (applyingLocalHistory = false));
  }

  function normalizeQuestion(value: any): DraftQuestionValue {
    const source = value?.type && value?.data ? value.data : value?.data || value || {};
    return {
      contents: typeof source.contents === "string" ? source.contents : "",
      solutions: Array.isArray(source.solutions)
        ? source.solutions.map((solution: any) => {
            if (solution && typeof solution === "object" && "type" in solution && "value" in solution)
              return { group: 0, ...solution };
            return typeof solution === "number"
              ? { type: "number", value: solution, group: 0 }
              : { type: "text", value: String(solution), group: 0 };
          })
        : [],
      allowEquivalent: source.allowEquivalent ?? true,
      answerComment: typeof source.answerComment === "string" ? source.answerComment : "",
      requireAllSolutionGroups: source.requireAllSolutionGroups ?? false,
      solutionOrderMatters: source.solutionOrderMatters ?? false,
      skippable: source.skippable ?? true
    };
  }

  function loadSource(source: any) {
    setName = typeof source.name === "string" ? source.name.slice(0, 120) : "";
    instructions = typeof source.instructions === "string" ? source.instructions : "";
    questions = Array.isArray(source.questions)
      ? source.questions.slice(0, MAX_QUESTIONS).map((question: any) => withId(normalizeQuestion(question)))
      : [];
    pdfOptions = { ...defaultPdfOptions(), ...(source.pdfOptions || {}) };
    currentQuestionId = questions[0]?.id || null;
    coverOpen = questions.length === 0;
  }

  function loadLocalDraft() {
    try {
      lastStoredDraft = localStorage.getItem(MATHEX_DRAFT_KEY);
      const parsed = JSON.parse(lastStoredDraft || "null");
      if (parsed !== null && typeof parsed !== "object") throw new Error("Invalid draft");
      loadSource(Array.isArray(parsed) ? { questions: parsed } : parsed || {});
    } catch {
      draftLoadFailed = true;
      toast.error("The local draft could not be loaded");
    }
  }

  function scheduleLocalSave() {
    if (localTimer) clearTimeout(localTimer);
    localTimer = localSaved ? null : setTimeout(saveLocalDraft, 500);
  }

  async function saveLocalDraft() {
    localTimer = null;
    const save = () => {
      if (localSaved) return;
      const next = localDraft;
      const current = localStorage.getItem(MATHEX_DRAFT_KEY);
      // A queued autosave must not overwrite a shared replacement or another tab's save.
      if (current !== lastStoredDraft && current !== next) {
        localDraftProblem = "conflict";
        return;
      }
      if (current !== next) localStorage.setItem(MATHEX_DRAFT_KEY, next);
      lastStoredDraft = next;
      lastSavedContent = next;
      localDraftProblem = null;
    };
    try {
      const locks = navigator.locks;
      if (locks) await locks.request(MATHEX_DRAFT_KEY, save);
      else save();
    } catch {
      localDraftProblem = "failed";
    }
  }

  beforeNavigate(({ cancel, shallow, willUnload }) => {
    if (sessionToken || localSaved || shallow || willUnload) return;
    if (!window.confirm("This tab has unsaved edits. Leave the editor anyway?")) cancel();
  });

  function applyServerState(state: CollaborativeSetSnapshot) {
    const localQuestions = new Map(questions.map((question) => [question.id, question]));
    const details = { name: state.name, instructions: state.instructions, pdfOptions: state.pdfOptions };
    if (state.status === "ended") {
      captureCoverEdit();
      parkLiveDrafts("details");
    }
    receiveLiveValue("details", JSON.stringify(details));
    if (!pendingDraft("details")) showServerDetails();
    // Removed IDs must stop being "loaded". Undo may restore the same ID later, at which
    // point a peer must fetch its contents rather than trust an empty structure summary.
    const presentIds = new Set(state.questions.map(({ id }) => id));
    loadedQuestionIds = Object.fromEntries(Object.entries(loadedQuestionIds).filter(([id]) => presentIds.has(id)));
    for (const id of serverQuestions.keys()) {
      if (!presentIds.has(id)) {
        parkLiveDrafts(id);
        serverQuestions.delete(id);
      }
    }
    questions = state.questions.map((question) => {
      if (ownedLocks[question.id] || loadedQuestionIds[question.id]) return localQuestions.get(question.id) || question;
      return question;
    });
    sessionStatus = state.status;
    let selectId: string | null = null;
    // Cover writes also send a state event to this editor. Commit only a structure change here.
    if (
      liveTransaction?.target.type === "structure" &&
      !sameValue(
        liveTransaction.before.questions.map(({ id }) => id),
        state.questions.map(({ id }) => id)
      )
    ) {
      if (liveTransaction.target.action === "add" || liveTransaction.target.action === "duplicate") {
        const before = liveTransaction.before.questions;
        const added = questions.find(({ id }) => !before.some((question) => question.id === id));
        if (added) {
          liveTransaction.target.questionId = added.id;
          selectId = added.id;
        }
      }
      if (selectId) void loadQuestion(selectId).then(() => commitLiveTransaction());
      else commitLiveTransaction();
    }
    currentQuestionId = questionIdFromUrl();
    // Join loads the set in one request. Later structure events only need newly added questions.
    if (liveReady) {
      for (const question of questions) if (!loadedQuestionIds[question.id]) void loadQuestion(question.id);
    }
    if (selectId) selectQuestion(selectId);
  }

  function applyServerQuestion(question: CollaborativeQuestionValue) {
    const index = questions.findIndex(({ id }) => id === question.id);
    if (index < 0) return false;
    questions[index] = question;
    loadedQuestionIds = { ...loadedQuestionIds, [question.id]: true };
    receiveLiveValue(question.id, JSON.stringify(plainQuestion(question)));
    return true;
  }

  function loadQuestion(questionId: string): Promise<boolean> {
    const client = socket;
    if (!questionId || !client?.connected) return Promise.resolve(false);
    if (loadedQuestionIds[questionId]) return Promise.resolve(true);
    const existing = questionLoads.get(questionId);
    if (existing) return existing;
    const load = new Promise<boolean>((resolve) => {
      client.timeout(8_000).emit("getQuestion", { questionId }, (error, result) => {
        questionLoads.delete(questionId);
        resolve(!error && !!result?.ok && !ownedLocks[questionId] && applyServerQuestion(result.question));
      });
    });
    questionLoads.set(questionId, load);
    return load;
  }

  /** Loads every question in one round trip. Structural edits and exports need full content. */
  function loadAllQuestions(): Promise<boolean> {
    if (!sessionToken) return Promise.resolve(true);
    if (questions.every(({ id }) => loadedQuestionIds[id])) return Promise.resolve(true);
    if (allQuestionsLoad) return allQuestionsLoad;
    allQuestionsLoad = new Promise<boolean>((resolve) => {
      if (!socket) return resolve(false);
      socket.timeout(8_000).emit("getQuestions", (error, result) => {
        allQuestionsLoad = null;
        if (error) {
          toast.error("The live set could not be loaded. Check your connection and try again.");
          resolve(false);
          return;
        }
        if (!result.ok) {
          toast.error(result.error);
          resolve(false);
          return;
        }
        const fetched = new Map(result.questions.map((question) => [question.id, question]));
        questions = questions.map((question) =>
          ownedLocks[question.id] ? question : fetched.get(question.id) || question
        );
        const loaded = { ...loadedQuestionIds };
        for (const question of result.questions) {
          loaded[question.id] = true;
          if (!ownedLocks[question.id] && questions.some(({ id }) => id === question.id)) {
            receiveLiveValue(question.id, JSON.stringify(plainQuestion(question)));
          }
        }
        loadedQuestionIds = loaded;
        resolve(questions.every(({ id }) => loaded[id]));
      });
    });
    return allQuestionsLoad;
  }

  function questionIdFromUrl(): string | null {
    const questionId = sessionToken ? questionHash : null;
    if (questionId && questions.some(({ id }) => id === questionId)) return questionId;
    if (currentQuestionId && questions.some(({ id }) => id === currentQuestionId)) return currentQuestionId;
    return questions[0]?.id || null;
  }

  function updateQuestionUrl(questionId: string) {
    if (!sessionToken || questionHash === questionId) return;
    const url = new URL(window.location.href);
    url.hash = questionId;
    goto(url, { shallow: true, state: page.state });
    questionHash = questionId;
  }

  function joinSession(reconnecting = false) {
    const client = socket;
    if (!client?.connected || joining) return;
    const name = displayName.trim();
    if (!sessionToken || !socket || name.length < 1 || name.length > 20) {
      toast.error("Enter a name between 1 and 20 characters");
      return;
    }
    joining = true;
    const connectionId = client.id;
    client.timeout(8_000).emit(
      "joinSession",
      {
        sessionToken,
        displayName: name,
        hostToken: localStorage.getItem(`mathex-collab-host:${sessionToken}`) || undefined
      },
      (error, result) => {
        if (client.id !== connectionId || !client.connected) return;
        joining = false;
        if (error) {
          toast.error("Could not join the live editor. Try again.");
          return;
        }
        if (!result.ok) {
          toast.error(result.error);
          return;
        }
        displayName = name;
        localStorage.setItem(`mathex-collab-name:${sessionToken}`, name);
        collaborators = result.state.collaborators;
        locks = result.state.locks;
        hostSession = result.state.collaborators.some(
          (collaborator) => collaborator.connectionId === socket?.id && collaborator.isHost
        );
        hasOwnerPin = result.hasOwnerPin;
        if (reconnecting) {
          loadedQuestionIds = {};
          serverQuestions.clear();
        }
        applyServerState(result.state.set);
        if (!reconnecting || !questions.length) coverOpen = questions.length === 0;
        void loadAllQuestions();
        joined = true;
        liveReady = true;
        ready = true;
        if (reconnecting) toast.success("Reconnected to the live editor");
      }
    );
  }

  onMount(() => {
    const syncQuestionHash = () => (questionHash = window.location.hash.slice(1));
    syncQuestionHash();
    window.addEventListener("hashchange", syncQuestionHash);
    window.addEventListener("popstate", syncQuestionHash);

    if (sessionToken) {
      try {
        liveDrafts = readLiveDrafts(sessionStorage, sessionToken);
      } catch {
        recoveryStorageFailed = true;
      }
      const savedName = localStorage.getItem(`mathex-collab-name:${sessionToken}`) || "";
      displayName = savedName;
      socket = io("/set-collaboration", {
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1_000,
        reconnectionDelayMax: 10_000
      });
      socket.on("connect", () => {
        connected = true;
        // Saved-name joins must also wait for the initial connection.
        if ((joined || savedName) && displayName && !deleted) joinSession(joined);
      });
      socket.on("disconnect", () => {
        captureLiveEdits();
        parkLiveDrafts();
        sentDrafts.clear();
        for (const id of releasedEdits.keys()) finishReleasedEdit(id);
        if (liveTransaction?.target.type === "question") {
          commitLiveTransaction(serverQuestions.get(liveTransaction.target.questionId));
        }
        liveTransaction = null;
        liveReady = false;
        joining = false;
        historyBusy = false;
        connected = false;
        ownedLocks = {};
        locks = [];
        collaborators = [];
        acquiringQuestionId = null;
        if (joined && !deleted && !closingSocket) toast.warning("Disconnected from the live editor. Reconnecting…");
      });
      socket.on("state", applyServerState);
      socket.on("presence", (next) => (collaborators = next));
      socket.on("lockChanged", (questionId, lock, reason) => {
        const stillMine = !!lock && lock.connectionId === socket?.id;
        const lostLock = ownedLocks[questionId] && !stillMine;
        if (lostLock) {
          captureQuestionEdit(questionId);
          parkLiveDrafts(questionId);
          if (liveTransaction?.target.type === "question" && liveTransaction.target.questionId === questionId) {
            commitLiveTransaction(serverQuestions.get(questionId));
          }
        }
        locks = lock
          ? [...locks.filter((item) => item.questionId !== questionId), lock]
          : locks.filter((item) => item.questionId !== questionId);
        if (!stillMine) ownedLocks = { ...ownedLocks, [questionId]: false };
        if (lostLock) {
          // Show what the server kept, in case a last edit arrived after the lock ended.
          loadedQuestionIds = { ...loadedQuestionIds, [questionId]: false };
          void loadQuestion(questionId);
          if (reason) {
            toast.info(
              reason === "idle"
                ? "Stopped editing because nothing changed for a while. Click to edit again."
                : "Lost the edit lock. Click to edit again."
            );
          }
        }
      });
      socket.on("questionUpdated", applyServerQuestion);
      socket.on("hostRevoked", () => {
        captureCoverEdit();
        parkLiveDrafts("details");
        showServerDetails();
        hostSession = false;
        localStorage.removeItem(hostTokenKey());
        toast.warning("Someone used the owner PIN, so this browser is no longer the host");
      });
      socket.on("sessionDeleted", () => {
        captureLiveEdits();
        parkLiveDrafts();
        liveReady = false;
        deleted = true;
        joined = false;
      });
    } else {
      loadLocalDraft();
      // Keep the original storage bytes until the editor content actually changes.
      if (!draftLoadFailed) lastSavedContent = localDraft;
      localBaseline = editorSnapshot();
      ready = true;
    }

    const isOutsideEditorControl = (target: EventTarget | null) =>
      target instanceof Element &&
      !!target.closest(
        ".ML__keyboard, .ML__virtual-keyboard-toggle, .ML__menu, [data-dialog-content], [data-menu-content]"
      );
    const releaseOnOutsidePointer = (event: PointerEvent) => {
      if (!currentQuestionId || !activeQuestionCard || !ownedLocks[currentQuestionId]) return;
      if (isOutsideEditorControl(event.target)) return;
      if (activeQuestionCard.contains(event.target as Node)) return;
      releaseQuestion(currentQuestionId);
    };
    window.addEventListener("pointerdown", releaseOnOutsidePointer, true);

    // The server ends a lock 15 seconds after the last keepalive, so this leaves room for two misses.
    lockHeartbeat = setInterval(() => {
      for (const [questionId, owned] of Object.entries(ownedLocks)) {
        if (owned) socket?.emit("refreshLock", { questionId });
      }
    }, 5_000);

    return () => {
      closingSocket = true;
      if (lockHeartbeat) clearInterval(lockHeartbeat);
      if (historyTimer) clearTimeout(historyTimer);
      for (const timer of liveEditTimers.values()) clearTimeout(timer);
      if (localTimer) {
        clearTimeout(localTimer);
        if (!sessionToken && !localSaved) saveLocalDraft();
      }
      window.removeEventListener("hashchange", syncQuestionHash);
      window.removeEventListener("popstate", syncQuestionHash);
      window.removeEventListener("pointerdown", releaseOnOutsidePointer, true);
      captureLiveEdits();
      parkLiveDrafts();
      socket?.disconnect();
    };
  });

  $effect(() => {
    if (sessionToken || !ready || draftLoadFailed) return;
    // Track changes to the saved document even when it is already dirty.
    localDraft;
    if (applyingLocalHistory) return;
    untrack(scheduleLocalSave);
    scheduleHistory();
  });

  function pendingDraft(section: string) {
    return liveDrafts.find((draft) => draft.section === section && !draft.recoverable);
  }

  function setLiveDrafts(drafts: LiveDraft[]) {
    liveDrafts = drafts;
    if (!sessionToken) return;
    try {
      writeLiveDrafts(sessionStorage, sessionToken, drafts);
      recoveryStorageFailed = false;
    } catch {
      recoveryStorageFailed = true;
    }
  }

  function removeLiveDraft(id: string) {
    setLiveDrafts(liveDrafts.filter((draft) => draft.id !== id));
  }

  function coverDraftValue() {
    return JSON.stringify({ name: setName, instructions, pdfOptions });
  }

  function receiveLiveValue(section: string, value: string) {
    if (section === "details") lastServerMetadata = value;
    else serverQuestions.set(section, value);
    let changed = false;
    const remaining = liveDrafts.flatMap((draft) => {
      if (!draft.recoverable || draft.section !== section) return [draft];
      if (draft.after === value) {
        changed = true;
        return [];
      }
      // A reported value may be one of our edits whose acknowledgement never arrived.
      if (!draft.sent?.some((edit) => edit.value === value)) return [draft];
      changed = true;
      return [{ ...draft, before: value, sent: undefined }];
    });
    if (changed) setLiveDrafts(remaining);
  }

  function showServerDetails() {
    if (!lastServerMetadata) return;
    const details: CoverDetails = JSON.parse(lastServerMetadata);
    setName = details.name;
    instructions = details.instructions;
    pdfOptions = details.pdfOptions;
  }

  function clearLiveEditTimer(section: string) {
    clearTimeout(liveEditTimers.get(section));
    liveEditTimers.delete(section);
  }

  function parkLiveDrafts(section?: string) {
    const pending = liveDrafts.filter((draft) => !draft.recoverable && (!section || draft.section === section));
    for (const draft of pending) clearLiveEditTimer(draft.section);
    if (pending.length) {
      setLiveDrafts(
        liveDrafts.flatMap((draft) => {
          if (!pending.includes(draft)) return [draft];
          const serverValue = draft.section === "details" ? lastServerMetadata : serverQuestions.get(draft.section);
          return !draft.sent?.length && serverValue === draft.after ? [] : [{ ...draft, recoverable: true }];
        })
      );
    }
  }

  function trackLiveEdit(section: string, after: string) {
    untrack(() => {
      const serverValue = section === "details" ? lastServerMetadata : serverQuestions.get(section);
      const draft = pendingDraft(section);
      if (!serverValue || after === (draft?.after ?? serverValue)) return;
      clearLiveEditTimer(section);
      if (after === serverValue && !draft?.sent?.length) {
        if (draft) removeLiveDraft(draft.id);
        return;
      }
      const next = draft
        ? { ...draft, after }
        : { id: crypto.randomUUID(), section, before: serverValue, after, recoverable: false };
      setLiveDrafts(draft ? liveDrafts.map((item) => (item === draft ? next : item)) : [...liveDrafts, next]);
      liveEditTimers.set(
        section,
        setTimeout(() => sendLiveEdit(section), section === "details" ? SETTINGS_SEND_DELAY_MS : QUESTION_SEND_DELAY_MS)
      );
    });
  }

  function captureCoverEdit() {
    if (liveReady && isHost && sessionStatus === "active" && !applyingLocalHistory) {
      trackLiveEdit("details", coverDraftValue());
    }
  }

  function captureQuestionEdit(questionId: string) {
    if (!liveReady || !ownedLocks[questionId] || applyingLocalHistory) return;
    const question = questions.find(({ id }) => id === questionId);
    if (question) trackLiveEdit(questionId, JSON.stringify(plainQuestion(question)));
  }

  function captureLiveEdits() {
    captureCoverEdit();
    if (currentQuestionId) captureQuestionEdit(currentQuestionId);
  }

  function draftHistory(draft: LiveDraft) {
    const target: ApplyClientHistoryTarget =
      draft.section === "details" ? { type: "details" } : { type: "question", questionId: draft.section };
    const snapshot = (value: string): CollaborativeSetSnapshot => {
      const base: CollaborativeSetSnapshot = {
        sessionToken: sessionToken!,
        status: "active",
        updatedAt: 0,
        name: "",
        instructions: "",
        pdfOptions: defaultPdfOptions(),
        questions: []
      };
      const parsed: unknown = JSON.parse(value);
      if (target.type === "details") return { ...base, ...CoverDraft.parse(parsed) };
      return { ...base, questions: [{ id: target.questionId, ...DraftQuestion.parse(parsed) }] };
    };
    try {
      return { target, expected: snapshot(draft.before), desired: snapshot(draft.after) };
    } catch {
      return null;
    }
  }

  function rememberDraftHistory(
    { target, expected, desired }: NonNullable<ReturnType<typeof draftHistory>>,
    summary: string
  ) {
    undoHistory = [
      ...undoHistory.filter(({ status }) => status !== "undone"),
      { target, before: expected, after: desired, summary, status: "applied" as const }
    ].slice(-100);
  }

  function sendLiveEdit(section: string) {
    clearLiveEditTimer(section);
    const client = socket;
    const draft = pendingDraft(section);
    if (!liveReady || !client?.connected || !draft) return;
    const sent = sentDrafts.get(section);
    const details = section === "details";
    // Cover changes compare against the last accepted version. Wait for that result
    // before sending more cover edits. Question packets are ordered under the same lock.
    if (details ? !canEditSet || !!sent : !ownedLocks[section] || sent?.after === draft.after) return;
    const history = details ? draftHistory(draft) : null;
    if (details && !history) return;
    const edit = { id: crypto.randomUUID(), value: draft.after };
    const dispatched = { ...draft, sent: [...(draft.sent ?? []), edit] };
    sentDrafts.set(section, dispatched);
    setLiveDrafts(liveDrafts.map((item) => (item === draft ? dispatched : item)));
    const connectionId = client.id;
    const acknowledge = (error: Error | null, result?: { ok: true } | { ok: false; error: string }) => {
      if (client.id !== connectionId || !client.connected || !liveReady) return;
      const latest = sentDrafts.get(section) === dispatched;
      if (latest) sentDrafts.delete(section);
      if (error || !result?.ok) {
        if (result?.ok === false) {
          // A rejected send cannot explain the server value, even if a peer saved identical text.
          setLiveDrafts(
            liveDrafts.map((item) =>
              item.id === draft.id ? { ...item, sent: item.sent?.filter(({ id }) => id !== edit.id) } : item
            )
          );
        }
        if (!latest) return;
        parkLiveDrafts(section);
        finishReleasedEdit(section);
        if (details) {
          if (!result && lastServerMetadata) receiveLiveValue(section, lastServerMetadata);
          showServerDetails();
        } else {
          if (liveTransaction?.target.type === "question" && liveTransaction.target.questionId === section) {
            commitLiveTransaction(serverQuestions.get(section));
          }
          if (ownedLocks[section]) client.emit("releaseLock", { questionId: section });
          ownedLocks = { ...ownedLocks, [section]: false };
          loadedQuestionIds = { ...loadedQuestionIds, [section]: false };
          void loadQuestion(section);
        }
        toast.error(result && !result.ok ? result.error : "The live edit was not confirmed. Review your draft.");
        return;
      }
      if (!details) {
        serverQuestions.set(section, draft.after);
        const released = releasedEdits.get(section);
        if (released) released.acceptedQuestion = draft.after;
      }
      const current = liveDrafts.find(({ id }) => id === draft.id);
      if (current) {
        if (latest && current.after === draft.after) removeLiveDraft(draft.id);
        else {
          const remaining = current.sent?.slice(current.sent.findIndex(({ id }) => id === edit.id) + 1);
          setLiveDrafts(
            liveDrafts.map((item) => (item === current ? { ...item, before: draft.after, sent: remaining } : item))
          );
        }
      }
      if (latest) finishReleasedEdit(section);
      if (history) {
        rememberDraftHistory(history, "edit cover and settings");
        if (!liveEditTimers.has(section)) sendLiveEdit(section);
      }
    };
    // Process acknowledgements in packet order, before a later peer update can change the baseline.
    if (history) client.timeout(8_000).emit("applyClientHistory", history, acknowledge);
    else
      client
        .timeout(8_000)
        .emit("updateQuestion", { questionId: section, question: JSON.parse(draft.after) }, acknowledge);
  }

  function canRestoreDraft(draft: LiveDraft) {
    if (
      !draft.recoverable ||
      !liveReady ||
      restoring ||
      acquiringQuestionId ||
      historyBusy ||
      sessionStatus !== "active"
    )
      return false;
    if (pendingDraft(draft.section)) return false;
    if (draft.section === "details") return isHost && coverDraftValue() === draft.before && !!draftHistory(draft);
    return (
      serverQuestions.get(draft.section) === draft.before &&
      !lockedByOther(draft.section) &&
      !releasedEdits.has(draft.section) &&
      !!draftHistory(draft)
    );
  }

  function draftConflicts(draft: LiveDraft) {
    if (!liveReady || pendingDraft(draft.section)) return false;
    const current = draft.section === "details" ? coverDraftValue() : serverQuestions.get(draft.section);
    return current !== undefined && current !== draft.before;
  }

  async function restoreDraft(draft: LiveDraft) {
    const client = socket;
    if (!client || !canRestoreDraft(draft)) return;
    const history = draftHistory(draft);
    if (!history) return;
    const connectionId = client.id;
    const questionId = draft.section === "details" ? null : draft.section;
    let acquired = false;
    restoring = true;
    try {
      finishLiveEdit();
      if (questionId) {
        const result = await client.timeout(8_000).emitWithAck("acquireLock", { questionId });
        if (!result.ok) return toast.error(result.error);
        acquired = true;
      }
      if (client.id !== connectionId || !liveReady) return;
      // The server checks the original version again, including changes after the dialog opened.
      const result = await client.timeout(8_000).emitWithAck("applyClientHistory", history);
      if (!result.ok) return toast.error(result.error);
      removeLiveDraft(draft.id);
      rememberDraftHistory(history, `restore ${draftLabel(draft).toLowerCase()} draft`);
      toast.success("Draft restored to the live set");
    } catch {
      toast.error("The restore was not confirmed. Check the live set before trying again.");
    } finally {
      if (acquired && client.id === connectionId) client.emit("releaseLock", { questionId });
      restoring = false;
    }
  }

  function draftLabel(draft: LiveDraft) {
    if (draft.section === "details") return "Cover and print settings";
    const index = questions.findIndex(({ id }) => draft.section === id);
    return index < 0 ? "Question draft" : `Question ${index + 1}`;
  }

  function draftSource(draft: LiveDraft) {
    try {
      return JSON.stringify(JSON.parse(draft.after), null, 2);
    } catch {
      return draft.after;
    }
  }

  function finishLiveEdit() {
    if (currentQuestionId && ownedLocks[currentQuestionId]) releaseQuestion(currentQuestionId);
    captureCoverEdit();
    sendLiveEdit("details");
  }

  $effect(() => {
    if (!sessionToken || !joined) return;
    const questionId = questionHash && questions.some(({ id }) => id === questionHash) ? questionHash : null;
    if (questionId && questionId !== currentQuestionId) selectQuestion(questionId, false);
  });

  $effect.pre(() => {
    if (!sessionToken) return;
    captureLiveEdits();
  });

  function releaseQuestion(questionId: string) {
    if (!ownedLocks[questionId]) return;
    captureQuestionEdit(questionId);
    sendLiveEdit(questionId);
    if (liveTransaction?.target.type === "question" && liveTransaction.target.questionId === questionId) {
      if (sentDrafts.has(questionId)) {
        const { promise, resolve } = Promise.withResolvers<void>();
        releasedEdits.set(questionId, {
          transaction: liveTransaction,
          acceptedQuestion: serverQuestions.get(questionId),
          done: promise,
          resolve
        });
        liveTransaction = null;
      } else commitLiveTransaction(serverQuestions.get(questionId));
    }
    socket?.emit("releaseLock", { questionId });
    ownedLocks = { ...ownedLocks, [questionId]: false };
  }

  function finishReleasedEdit(questionId: string) {
    const released = releasedEdits.get(questionId);
    if (!released) return;
    releasedEdits.delete(questionId);
    recordLiveTransaction(released.transaction, released.acceptedQuestion);
    released.resolve();
  }

  function handleOperation(result: { ok: true } | { ok: false; error: string }) {
    if (!result.ok) toast.error(result.error);
  }

  function handleStructuralOperation(result: { ok: true } | { ok: false; error: string }) {
    if (!result.ok) liveTransaction = null;
    handleOperation(result);
  }

  function lockFor(questionId: string) {
    return locks.find((lock) => lock.questionId === questionId) || null;
  }

  function lockedByOther(questionId: string) {
    const lock = lockFor(questionId);
    return !!lock && lock.connectionId !== socket?.id;
  }

  async function focusQuestion(questionId: string) {
    const client = socket;
    if (
      !client?.connected ||
      !liveReady ||
      sessionStatus !== "active" ||
      lockedByOther(questionId) ||
      ownedLocks[questionId] ||
      !loadedQuestionIds[questionId] ||
      acquiringQuestionId ||
      releasedEdits.has(questionId) ||
      restoring
    )
      return;
    const connectionId = client.id;
    acquiringQuestionId = questionId;
    let keepLock = false;
    try {
      const result = await client.timeout(8_000).emitWithAck("acquireLock", { questionId });
      if (client.id !== connectionId || !liveReady) return;
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      // Read after the lock is granted so an old local value cannot seed a new edit.
      const current = await client.timeout(8_000).emitWithAck("getQuestion", { questionId });
      if (
        client.id !== connectionId ||
        !liveReady ||
        coverOpen ||
        questionId !== currentQuestionId ||
        lockFor(questionId)?.connectionId !== connectionId
      )
        return;
      if (!current.ok) return toast.error(current.error);
      if (!applyServerQuestion(current.question)) return;
      ownedLocks = { ...ownedLocks, [questionId]: true };
      keepLock = true;
      const index = questions.findIndex(({ id }) => id === questionId);
      beginLiveTransaction({ type: "question", questionId }, `edit question ${index + 1}`);
    } catch {
      if (liveReady) toast.error("Could not reserve the question. Try again.");
    } finally {
      if (client.id === connectionId) {
        if (!keepLock && lockFor(questionId)?.connectionId === connectionId) client.emit("releaseLock", { questionId });
        if (acquiringQuestionId === questionId) acquiringQuestionId = null;
      }
    }
  }

  function selectQuestion(questionId: string, updateUrl = true) {
    if (currentQuestionId && currentQuestionId !== questionId && ownedLocks[currentQuestionId]) {
      releaseQuestion(currentQuestionId);
    }
    coverOpen = false;
    currentQuestionId = questionId;
    if (updateUrl) updateQuestionUrl(questionId);
    void loadQuestion(questionId);
    contentsOpen = false;
  }

  function openCover() {
    if (currentQuestionId && ownedLocks[currentQuestionId]) releaseQuestion(currentQuestionId);
    coverOpen = true;
    contentsOpen = false;
  }

  async function addQuestion() {
    if (questions.length >= MAX_QUESTIONS) return toast.error(`A set can contain at most ${MAX_QUESTIONS} questions`);
    const after = coverOpen ? (questions.at(-1)?.id ?? null) : currentQuestionId;
    if (sessionToken) {
      finishLiveEdit();
      if (!(await loadAllQuestions())) return;
      beginLiveTransaction(
        { type: "structure", action: "add", questionId: after || "00000000-0000-4000-8000-000000000000" },
        "add question"
      );
      socket?.emit("addQuestion", { afterQuestionId: after }, handleStructuralOperation);
      return;
    }
    const question = withId(emptyQuestion());
    const index = after ? questions.findIndex(({ id }) => id === after) + 1 : questions.length;
    questions.splice(index, 0, question);
    selectQuestion(question.id);
  }

  async function duplicateQuestion(question: CollaborativeQuestionValue) {
    if (questions.length >= MAX_QUESTIONS) return toast.error(`A set can contain at most ${MAX_QUESTIONS} questions`);
    if (sessionToken) {
      finishLiveEdit();
      if (!(await loadAllQuestions())) return;
      beginLiveTransaction({ type: "structure", action: "duplicate", questionId: question.id }, "duplicate question");
      socket?.emit("duplicateQuestion", { questionId: question.id }, handleStructuralOperation);
      return;
    }
    const copy = { ...cloneDocument(question), id: crypto.randomUUID() };
    questions.splice(questions.findIndex(({ id }) => id === question.id) + 1, 0, copy);
    selectQuestion(copy.id);
  }

  async function moveQuestionTo(question: CollaborativeQuestionValue, toIndex: number) {
    const index = questions.findIndex(({ id }) => id === question.id);
    if (index < 0 || toIndex < 0 || toIndex >= questions.length || toIndex === index) return;
    if (sessionToken) {
      finishLiveEdit();
      if (!(await loadAllQuestions())) return;
      beginLiveTransaction({ type: "structure", action: "move", questionId: question.id }, "move question");
      socket?.emit("moveQuestion", { questionId: question.id, toIndex }, handleStructuralOperation);
      return;
    }
    const [moved] = questions.splice(index, 1);
    questions.splice(toIndex, 0, moved);
  }

  async function confirmDeleteQuestion() {
    const question = pendingDeleteQuestion;
    if (!question) return;
    pendingDeleteQuestion = null;
    if (sessionToken) {
      finishLiveEdit();
      if (!(await loadAllQuestions())) return;
      beginLiveTransaction({ type: "structure", action: "delete", questionId: question.id }, "delete question");
      socket?.emit("deleteQuestion", { questionId: question.id }, handleStructuralOperation);
      return;
    }
    const index = questions.findIndex(({ id }) => id === question.id);
    questions.splice(index, 1);
    if (currentQuestionId === question.id) {
      currentQuestionId = questions[Math.min(index, questions.length - 1)]?.id || null;
      if (!currentQuestionId) coverOpen = true;
    }
    toast.success(`Question ${index + 1} deleted`, {
      action: { label: "Undo", onClick: () => undo() }
    });
  }

  function step(entry: HistoryEntry, direction: "undo" | "redo") {
    const from = direction === "undo" ? entry.after : entry.before;
    const to = direction === "undo" ? entry.before : entry.after;
    const done = direction === "undo" ? ("undone" as const) : ("applied" as const);
    const mark = () => {
      undoHistory = undoHistory.map((candidate) => (candidate === entry ? { ...candidate, status: done } : candidate));
    };
    if (!sessionToken) {
      applySnapshot(to);
      mark();
      return;
    }
    const client = socket;
    if (!liveReady || !client?.connected || historyBusy) return;
    historyBusy = true;
    const connectionId = client.id;
    // Use the server broadcasts to update the editor. A rejected undo must leave peer edits intact.
    client.timeout(8_000).emit(
      "applyClientHistory",
      {
        target: entry.target,
        expected: historyTargetSnapshot(from, entry.target),
        desired: historyTargetSnapshot(to, entry.target)
      },
      (error, result) => {
        if (client.id !== connectionId) return;
        historyBusy = false;
        if (error || !result?.ok) {
          toast.error(result && !result.ok ? result.error : "The history change was not confirmed.");
          return;
        }
        mark();
      }
    );
  }

  function historyTargetSnapshot(snapshot: CollaborativeSetSnapshot, target: ApplyClientHistoryTarget) {
    // The server compares only the history target. Keep other questions as ID-only summaries
    // so undo never uploads every image in the set twice to a small-board server.
    return {
      ...snapshot,
      name: target.type === "details" ? snapshot.name : "",
      instructions: target.type === "details" ? snapshot.instructions : "",
      pdfOptions: target.type === "details" ? snapshot.pdfOptions : defaultPdfOptions(),
      questions:
        target.type === "details"
          ? []
          : target.type === "question"
            ? snapshot.questions.filter(({ id }) => id === target.questionId)
            : snapshot.questions.map((question) =>
                question.id === target.questionId ? question : { id: question.id, ...emptyQuestion() }
              )
    };
  }

  function undo() {
    void stepLatest("undo");
  }

  function redo() {
    void stepLatest("redo");
  }

  async function stepLatest(direction: "undo" | "redo") {
    flushHistory();
    if (sessionToken) {
      finishLiveEdit();
      if (releasedEdits.size) await Promise.all([...releasedEdits.values()].map(({ done }) => done));
    }
    const entry =
      direction === "undo"
        ? [...undoHistory].reverse().find((candidate) => candidate.status === "applied")
        : undoHistory.find((candidate) => candidate.status === "undone");
    if (entry && historyAvailable(entry)) step(entry, direction);
  }

  // ── Sharing ───────────────────────────────────────────────────────────────
  function openShare(tab: "live" | "copy" = "live") {
    shareTab = tab;
    shareUrl = "";
    shareExpiresAt = null;
    shareOpen = true;
  }

  function selectShareTab(tab: ShareTab, focus = false) {
    shareTab = tab;
    if (tab === "copy") shareUrl = "";
    if (tab === "agent") prepareAgentTab();
    if (focus) document.getElementById(`${shareId}-tab-${tab}`)?.focus();
  }

  function handleShareTabKeys(event: KeyboardEvent, index: number) {
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!delta) return;
    event.preventDefault();
    const next = shareTabs[(index + delta + shareTabs.length) % shareTabs.length];
    selectShareTab(next.id, true);
  }

  function createSession() {
    const name = goLiveName.trim();
    if (name.length < 1 || name.length > 20) return toast.error("Enter a name between 1 and 20 characters");
    if (!validPin(goLivePin)) return toast.error("The owner PIN must be 6 to 12 digits");
    creating = true;
    const collab: Socket<CollaborativeSetServerToClientEvents, CollaborativeSetClientToServerEvents> =
      io("/set-collaboration");
    collab.once("connect_error", () => {
      collab.disconnect();
      creating = false;
      toast.error("Could not connect. Reload the page before trying again.");
    });
    collab.once("connect", () =>
      collab.emit("createSession", { set: plainSet(), ownerPin: goLivePin }, (result) => {
        collab.disconnect();
        creating = false;
        if (!result.ok) return toast.error(result.error);
        goLivePin = "";
        localStorage.setItem(`mathex-collab-host:${result.sessionToken}`, result.hostToken);
        localStorage.setItem(`mathex-collab-name:${result.sessionToken}`, name);
        shareOpen = false;
        goto(`/mathex/app/create/editor/${result.sessionToken}`);
      })
    );
  }

  async function createShareLink() {
    // Keep the pending button focusable so focus can move from the form to the result.
    if (sharing) return;
    sharing = true;
    const set = await validatedSet("share");
    if (!set || set.questions.length === 0) {
      sharing = false;
      if (set) toast.error("Add at least one question before sharing");
      return;
    }
    const shareSocket: Socket<SetShareServerToClientEvents, SetShareClientToServerEvents> = io("/set-share");
    shareSocket.once("connect_error", () => {
      shareSocket.disconnect();
      sharing = false;
      toast.error("Could not connect. Reload the page before trying again.");
    });
    shareSocket.once("connect", () =>
      shareSocket.emit("createShare", { set, expiresInMs: shareExpiryMs }, async (result) => {
        shareSocket.disconnect();
        sharing = false;
        if (!result.ok) return toast.error(result.error);
        const restoreFocus = shareCopyOptions?.contains(document.activeElement);
        shareExpiresAt = result.expiresAt;
        shareUrl = `${window.location.origin}/mathex/app/create/editor/share/${result.token}`;
        if (restoreFocus) {
          await tick();
          if (shareOpen && shareTab === "copy") shareLinkInput?.focus();
        }
      })
    );
  }

  async function copy(text: string, what: string) {
    try {
      await copyText(text);
      toast.success(`${what} copied`);
    } catch {
      toast.error(`Could not copy the ${what.toLowerCase()}`);
    }
  }

  // ── Import / export ───────────────────────────────────────────────────────
  function importFile() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const parsed: unknown = JSON.parse(await file.text());
        const source = Array.isArray(parsed) ? { questions: parsed } : parsed;
        if (!source || typeof source !== "object" || !("questions" in source) || !Array.isArray(source.questions)) {
          throw new Error();
        }
        if (source.questions.length > MAX_QUESTIONS) {
          toast.error(`A Mathex set can contain at most ${MAX_QUESTIONS} questions`);
          return;
        }
        // Accept older files that wrap each question in a data field, as well as unfinished drafts.
        for (const question of source.questions) {
          const value = question?.data ?? question;
          if (typeof value?.contents !== "string") throw new Error();
        }
        pendingImport = { filename: file.name, source: { ...source, questions: source.questions } };
      } catch {
        toast.error("This file is not a Mathex set");
      }
    };
    input.click();
  }

  function confirmImport() {
    if (!pendingImport) return;
    flushHistory();
    loadSource(pendingImport.source);
    pendingImport = null;
    draftLoadFailed = false;
    const count = questions.length;
    toast.success(`Imported ${count} ${count === 1 ? "question" : "questions"}`, {
      action: { label: "Undo", onClick: () => undo() }
    });
  }

  function newBlankSet() {
    flushHistory();
    loadSource({});
    draftLoadFailed = false;
    confirmNewSet = false;
    toast.success("Started a new set", { action: { label: "Undo", onClick: () => undo() } });
  }

  function fileBase() {
    return (
      setName
        .trim()
        .replace(/[^a-z0-9]+/gi, "-")
        .replace(/^-|-$/g, "") || "mathex-set"
    );
  }

  async function downloadJson() {
    if (!(await loadAllQuestions())) return;
    const contents = draftLoadFailed
      ? localStorage.getItem(MATHEX_DRAFT_KEY) || ""
      : JSON.stringify(plainSet(), null, 2);
    downloadSetJson(contents, draftLoadFailed ? "mathex-draft-recovery.json" : `${fileBase()}.json`);
  }

  async function validatedSet(action = "export") {
    if (!(await loadAllQuestions())) {
      toast.error("Some questions could not be loaded. Try again in a moment.");
      return null;
    }
    const result = QuestionSet.safeParse(plainSet());
    if (!result.success) {
      const issue = result.error.issues[0];
      const where = issue?.path[0] === "questions" ? ` in question ${Number(issue.path[1]) + 1}` : "";
      toast.error(`Fix this before you ${action}: ${issue?.message || "invalid content"}${where}`, {
        action: { label: "Open checks", onClick: () => openChecks() }
      });
      return null;
    }
    return result.data;
  }

  async function exportPdf(answers: boolean) {
    const set = await validatedSet();
    if (!set) return;
    const id = toast.loading(`Typesetting the ${answers ? "answer key" : "question slips"}…`);
    try {
      const print = await import("#lib/mathex/print.js");
      await (answers ? print.downloadAnswerSet(set) : print.downloadQuestionSet(set));
      toast.success("PDF downloaded", { id });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not create the PDF", { id });
    }
  }

  async function previewPdf(answers: boolean) {
    const set = await validatedSet("preview");
    if (!set) return;
    const print = await import("#lib/mathex/print.js");
    if (!(answers ? print.previewAnswerSet(set) : print.previewQuestionSet(set)))
      toast.error("Allow pop-ups to open the print preview");
  }

  async function useInRoom() {
    const set = await validatedSet("use it in a room");
    if (!set) return;
    const error = missingRoomSolutionError(set.questions);
    if (error) {
      toast.error(error, { action: { label: "Open checks", onClick: () => openChecks() } });
      return;
    }
    localStorage.setItem(ROOM_SET_KEY, JSON.stringify(set));
    const opened = window.open("/mathex/app/create", "_blank");
    if (opened) opened.opener = null;
    if (!opened) toast.error("Allow pop-ups to open the room creator, or open /mathex/app/create yourself");
  }

  function endSession() {
    confirmEndSession = false;
    socket?.emit("deleteSession", (result) => {
      if (!result.ok) return toast.error(result.error);
      localStorage.removeItem(`mathex-collab-host:${sessionToken}`);
      toast.success("Live session ended and its server copy deleted");
      goto("/mathex/app/create/editor");
    });
  }

  // ── Derived views ─────────────────────────────────────────────────────────
  function escapeHtml(text: string) {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  /** One-line preview of a question with its maths typeset, for the contents list. */
  function previewHtml(contents: string) {
    const flattened = escapeMathForHtml(contents)
      .replace(/<\/(p|div|li|h[1-6]|blockquote)>/gi, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<img\b[^>]*>/gi, " [image] ");
    const text = stripTags(flattened).replace(/\s+/g, " ").trim().slice(0, 240);
    if (!text) return "";
    let html = "";
    let offset = 0;
    for (const match of storedMathMatches(text)) {
      html += escapeHtml(text.slice(offset, match.index));
      html += renderToString(parseStoredMath(match[1]).latex, { throwOnError: false, output: "mathml" });
      offset = match.index + match[0].length;
    }
    return html + escapeHtml(text.slice(offset));
  }

  let issuesById = $derived.by(() => {
    const result = new Map<string, { errors: string[]; warnings: string[]; all: string[] }>();
    for (const question of questions) {
      if (sessionToken && !loadedQuestionIds[question.id]) continue;
      const { errors, warnings } = questionIssues(question);
      if (errors.length || warnings.length)
        result.set(question.id, { errors, warnings, all: [...errors, ...warnings] });
    }
    return result;
  });
  let allIssues = $derived(
    questions.flatMap((question, index) => {
      const found = issuesById.get(question.id);
      return found ? [{ id: question.id, number: index + 1, ...found }] : [];
    })
  );
  let printIssues = $derived(pdfOptionIssues(pdfOptions));
  let errorTotal = $derived(allIssues.filter((entry) => entry.errors.length).length + (printIssues.length ? 1 : 0));
  let issueTotal = $derived(allIssues.length + (printIssues.length ? 1 : 0));
  let currentIssues = $derived(currentQuestion ? issuesById.get(currentQuestion.id) : undefined);
  let othersHere = $derived(collaborators.filter((collaborator) => collaborator.connectionId !== socket?.id));

  async function openChecks() {
    const complete = await loadAllQuestions();
    unloadedCount = complete ? 0 : questions.filter(({ id }) => !!sessionToken && !loadedQuestionIds[id]).length;
    checksOpen = true;
  }

  function jumpToQuestion(questionId: string) {
    checksOpen = false;
    selectQuestion(questionId);
  }

  function initials(name: string) {
    return name.trim().slice(0, 1).toUpperCase() || "?";
  }

  // Stable, distinct colours for collaborator markers. They must read on light and dark surfaces.
  const personColours = ["#1f6b57", "#b0472e", "#8b5f04", "#3d5a80", "#6b4c8a", "#2f7a7a"];
  function colourFor(connectionId: string) {
    let hash = 0;
    for (const character of connectionId) hash = (hash * 31 + character.charCodeAt(0)) | 0;
    return personColours[Math.abs(hash) % personColours.length];
  }

  // ── Keyboard ──────────────────────────────────────────────────────────────
  function anyModalOpen() {
    return (
      recoveryOpen ||
      checksOpen ||
      shareOpen ||
      !!pendingDeleteQuestion ||
      !!pendingImport ||
      confirmNewSet ||
      confirmEndSession
    );
  }

  function onShortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || anyModalOpen()) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (event.altKey && !mod && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const offset = event.key === "ArrowDown" ? 1 : -1;
      event.preventDefault();
      if (coverOpen) {
        if (offset > 0 && questions[0]) selectQuestion(questions[0].id);
      } else if (currentQuestionIndex + offset < 0) openCover();
      else if (questions[currentQuestionIndex + offset]) selectQuestion(questions[currentQuestionIndex + offset].id);
      return;
    }
    if (event.altKey && !mod && key === "n" && canEditSet) {
      event.preventDefault();
      void addQuestion();
      return;
    }
    const inControl = event
      .composedPath()
      .some(
        (node) =>
          node instanceof HTMLElement &&
          (node.isContentEditable ||
            /^(INPUT|TEXTAREA|SELECT|MATH-FIELD)$/.test(node.tagName) ||
            node.getAttribute("role") === "combobox" ||
            node.getAttribute("role") === "listbox")
      );
    if (inControl) return;
    if (mod && !event.altKey && (key === "z" || key === "y")) {
      event.preventDefault();
      if (key === "y" || event.shiftKey) {
        if (canRedo) redo();
      } else if (canUndo) undo();
    }
  }

  // ── Contents drag and drop ────────────────────────────────────────────────
  function onDragStart(event: DragEvent, question: CollaborativeQuestionValue) {
    if (!canEditSet || lockedByOther(question.id)) return event.preventDefault();
    dragId = question.id;
    event.dataTransfer?.setData("text/plain", question.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  }

  function onDragOver(event: DragEvent, index: number) {
    if (!dragId) return;
    event.preventDefault();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    dropIndex = event.clientY < rect.top + rect.height / 2 ? index : index + 1;
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    const question = questions.find(({ id }) => id === dragId);
    const from = questions.findIndex(({ id }) => id === dragId);
    if (question && dropIndex !== null) {
      const to = dropIndex > from ? dropIndex - 1 : dropIndex;
      void moveQuestionTo(question, to);
    }
    dragId = null;
    dropIndex = null;
  }

  let isDesktop = $state(true);
  $effect(() => {
    const query = matchMedia("(min-width: 1024px)");
    const update = () => (isDesktop = query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  });

  let mainScroller = $state<HTMLElement | null>(null);
  $effect(() => {
    coverOpen;
    currentQuestionId;
    tick().then(() => mainScroller?.scrollTo({ top: 0 }));
  });
</script>

<svelte:window
  onbeforeunload={(event) => {
    if (sessionToken) {
      captureLiveEdits();
      if (recoveryStorageFailed && liveDrafts.length) event.preventDefault();
    }
    if (!sessionToken && !localSaved) event.preventDefault();
  }}
  onkeydown={onShortcut}
/>

{#snippet themeButton()}
  <button
    type="button"
    class="mx-icon"
    onclick={toggleMode}
    title="Toggle light or dark"
    aria-label="Toggle light or dark"
  >
    <Sun class="block dark:hidden" /><Moon class="hidden dark:block" />
  </button>
{/snippet}

{#if sessionToken && !joined}
  <div class="mathex-editor mx-gate" bind:this={root}>
    <div class="mx-gate-card">
      <a class="mx-brand" href="/mathex/app/create/editor"><span class="mark">∑</span> Mathex</a>
      {#if deleted}
        <h1>This live set has ended</h1>
        <p class="lede">The host deleted the server copy. Drafts saved in your browser are unchanged.</p>
        <a class="mx-btn primary" href="/mathex/app/create/editor">Open your own editor</a>
      {:else}
        <h1>Join live set</h1>
        <p class="lede">Others see your name on the question you are editing.</p>
        <form onsubmit={(event) => (event.preventDefault(), joinSession())}>
          <label class="mx-field">
            <span>Your name</span>
            <!-- svelte-ignore a11y_autofocus -->
            <input
              bind:value={displayName}
              maxlength="20"
              placeholder="e.g. Ms Rangi"
              autofocus
              autocomplete="nickname"
            />
          </label>
          <button class="mx-btn primary wide" type="submit" disabled={!connected || joining || !displayName.trim()}>
            {joining ? "Joining…" : "Join"}
          </button>
        </form>
      {/if}
      {#if liveDrafts.length}
        <button type="button" class="mx-btn" onclick={() => (recoveryOpen = true)}>Review unsynced drafts</button>
      {/if}
    </div>
    <div class="mx-gate-theme">{@render themeButton()}</div>
  </div>
{:else}
  <div class="mathex-editor mx-shell" bind:this={root}>
    <!-- Masthead -->
    <header class="mx-masthead">
      <button
        type="button"
        class="mx-icon narrow-only"
        onclick={() => (contentsOpen = !contentsOpen)}
        aria-label="Contents"
        aria-expanded={contentsOpen}><PanelLeft /></button
      >
      <a class="mx-brand" href="/mathex/app/create" title="Back to Mathex"
        ><span class="mark">∑</span><span class="hidden sm:inline">Mathex</span></a
      >
      <span class="mx-rule" aria-hidden="true"></span>
      <div class="mx-title">
        {#if !coverOpen}
          <input
            bind:value={setName}
            maxlength="120"
            placeholder="Untitled set"
            disabled={!canEditSet}
            aria-label="Set title"
          />
        {/if}
        <div class="mx-status">
          {#if sessionToken}
            {#if liveReady}
              <span class="live"><i></i>Live</span>
              <span>{isHost ? "Host" : "Co-author"}</span>
              {#if sessionStatus === "ended"}<span class="warn">Read only</span>{/if}
            {:else}
              <span class="warn"><WifiOff class="size-3" /> Reconnecting…</span>
              {#if connected && !joining}
                <button type="button" class="mx-btn" onclick={() => joinSession(true)}>Retry connection</button>
              {/if}
            {/if}
            {#if liveDrafts.length}<span class="warn" role="status">Unsynced changes</span>{/if}
          {:else}
            <span title={localSaved ? "Saved in this browser" : "Draft not saved in this tab"}
              >{localSaved ? "Saved" : localDraftProblem ? "Not saved" : "Saving…"}</span
            >
          {/if}
        </div>
      </div>

      <div class="mx-actions">
        <div class="mx-history">
          <button
            type="button"
            class="mx-icon"
            onclick={undo}
            disabled={!canUndo}
            title={lastUndo ? `Undo ${lastUndo.summary} (Ctrl+Z)` : "Nothing to undo"}
            aria-label="Undo"><Undo2 /></button
          >
          <button
            type="button"
            class="mx-icon"
            onclick={redo}
            disabled={!canRedo}
            title={nextRedo ? `Redo ${nextRedo.summary} (Ctrl+Shift+Z)` : "Nothing to redo"}
            aria-label="Redo"><Redo2 /></button
          >
        </div>

        <button
          type="button"
          class="mx-check"
          class:bad={errorTotal > 0}
          class:warn={errorTotal === 0 && issueTotal > 0}
          onclick={openChecks}
          title="Check the set for problems"
        >
          {#if issueTotal === 0}<CircleCheck />{:else if errorTotal}<CircleAlert />{:else}<TriangleAlert />{/if}
          <span class="hidden md:inline">{issueTotal === 0 ? "No issues" : `${issueTotal} to review`}</span>
          {#if issueTotal}<span class="md:hidden">{issueTotal}</span>{/if}
        </button>

        {#if sessionToken && othersHere.length}
          <div class="mx-faces" aria-label="{othersHere.length} other people here">
            {#each othersHere.slice(0, 4) as person (person.connectionId)}
              <span
                in:pop={{ y: 4 }}
                style:background={colourFor(person.connectionId)}
                title={person.displayName + (person.isHost ? " · host" : "")}>{initials(person.displayName)}</span
              >
            {/each}
            {#if othersHere.length > 4}<span class="more">+{othersHere.length - 4}</span>{/if}
          </div>
        {/if}

        <DropdownMenu.Root>
          <DropdownMenu.Trigger class="mx-btn">
            <FolderOpen class="hidden size-4 sm:block" />Files
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal to={root || "body"}>
            <DropdownMenu.Content class="mx-menu" align="end" sideOffset={6}>
              <DropdownMenu.Group>
                {#if !sessionToken}
                  <DropdownMenu.Item class="mx-menu-item" disabled={!ready} onSelect={importFile}
                    ><Upload /> Import set…</DropdownMenu.Item
                  >
                {/if}
                <DropdownMenu.Item class="mx-menu-item" onSelect={downloadJson}
                  ><FileJson /> Download as JSON</DropdownMenu.Item
                >
                {#if !sessionToken}
                  <DropdownMenu.Item class="mx-menu-item" onSelect={() => (confirmNewSet = true)}
                    ><FilePlus2 /> New blank set…</DropdownMenu.Item
                  >
                {/if}
              </DropdownMenu.Group>
              <DropdownMenu.Separator class="mx-menu-sep" />
              <DropdownMenu.Group>
                <DropdownMenu.GroupHeading class="mx-menu-heading">Print</DropdownMenu.GroupHeading>
                <DropdownMenu.Item class="mx-menu-item" onSelect={() => previewPdf(false)}
                  ><Eye /> Preview question slips</DropdownMenu.Item
                >
                <DropdownMenu.Item class="mx-menu-item" onSelect={() => previewPdf(true)}
                  ><Eye /> Preview answer key</DropdownMenu.Item
                >
                <DropdownMenu.Item class="mx-menu-item" onSelect={() => exportPdf(false)}
                  ><ScrollText /> Question slips PDF</DropdownMenu.Item
                >
                <DropdownMenu.Item class="mx-menu-item" onSelect={() => exportPdf(true)}
                  ><ScrollText /> Answer key PDF</DropdownMenu.Item
                >
              </DropdownMenu.Group>
              <DropdownMenu.Separator class="mx-menu-sep" />
              <DropdownMenu.Item class="mx-menu-item" onSelect={useInRoom}
                ><UsersRound /> Use in a room</DropdownMenu.Item
              >
              {#if sessionToken && isHost}
                <DropdownMenu.Separator class="mx-menu-sep" />
                <DropdownMenu.Item class="mx-menu-item danger" onSelect={() => (confirmEndSession = true)}
                  ><Trash2 /> End live session…</DropdownMenu.Item
                >
              {/if}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        <button
          type="button"
          class="mx-btn primary"
          aria-label={sessionToken ? "Invite" : "Share"}
          onclick={() => openShare("live")}
        >
          {#if sessionToken}<Link2 class="size-4" /><span class="hidden sm:inline">Invite</span>{:else}<Send
              class="size-4"
            /><span class="hidden sm:inline">Share</span>{/if}
        </button>
        <span class="mx-theme-slot">{@render themeButton()}</span>
      </div>
    </header>

    <div class="mx-body">
      <!-- Contents -->
      <aside class="mx-contents" class:open={contentsOpen} inert={!isDesktop && !contentsOpen} aria-label="Contents">
        <div class="mx-contents-head">
          <span>Questions</span>
          <span class="count" title="{questions.length} of {MAX_QUESTIONS} allowed">{questions.length}</span>
          <button
            type="button"
            class="mx-icon narrow-only"
            onclick={() => (contentsOpen = false)}
            aria-label="Close contents"><X /></button
          >
        </div>
        <nav class="mx-toc">
          <button
            type="button"
            class="mx-toc-cover"
            class:current={coverOpen}
            onclick={openCover}
            aria-current={coverOpen ? "page" : undefined}
          >
            <span class="num"><ScrollText /></span>
            <span class="text"><strong>Cover &amp; print</strong></span>
            {#if printIssues.length}<i class="dot bad" title="Print settings need attention"></i>{/if}
          </button>
          <ol ondragleave={() => (dropIndex = null)}>
            {#each questions as question, index (question.id)}
              {@const lock = lockFor(question.id)}
              {@const issues = issuesById.get(question.id)}
              {@const current = !coverOpen && currentQuestionId === question.id}
              {@const preview = sessionToken && !loadedQuestionIds[question.id] ? null : previewHtml(question.contents)}
              <li
                animate:flip={{ duration: ms(200), easing: EASE }}
                in:slide={{ duration: ms(180), easing: EASE }}
                out:slide={{ duration: ms(150), easing: EASE }}
                class:current
                class:dragging={dragId === question.id}
                class:drop-before={dropIndex === index && dragId !== question.id}
                class:drop-after={dropIndex === index + 1 && index === questions.length - 1}
                draggable={canEditSet}
                ondragstart={(event) => onDragStart(event, question)}
                ondragover={(event) => onDragOver(event, index)}
                ondrop={onDrop}
                ondragend={() => ((dragId = null), (dropIndex = null))}
              >
                <button
                  type="button"
                  class="entry"
                  onclick={() => selectQuestion(question.id)}
                  aria-current={current ? "page" : undefined}
                >
                  <span class="num">{index + 1}</span>
                  <span class="text">
                    {#if preview === null}
                      <small class="muted">Loading…</small>
                    {:else if preview}
                      <span class="preview">{@html preview}</span>
                    {:else}
                      <span class="preview empty">Empty</span>
                    {/if}
                    {#if lock}
                      <small class="lock" style:--who={colourFor(lock.connectionId)}>
                        <LockKeyhole class="size-3" />{lock.connectionId === socket?.id ? "You" : lock.displayName}
                      </small>
                    {/if}
                  </span>
                  {#if issues}<i class="dot" class:bad={issues.errors.length} title={issues.all.join(" · ")}></i>{/if}
                </button>
                {#if canEditSet && current}
                  <div class="tools" transition:slide={{ duration: ms(150), easing: EASE }}>
                    <span class="grip" title="Drag to reorder" aria-hidden="true"><GripVertical /></span>
                    <button
                      type="button"
                      onclick={() => moveQuestionTo(question, index - 1)}
                      disabled={index === 0 || lockedByOther(question.id)}
                      aria-label="Move up"
                      title="Move up"><ArrowUp /></button
                    >
                    <button
                      type="button"
                      onclick={() => moveQuestionTo(question, index + 1)}
                      disabled={index === questions.length - 1 || lockedByOther(question.id)}
                      aria-label="Move down"
                      title="Move down"><ArrowDown /></button
                    >
                    <button
                      type="button"
                      onclick={() => duplicateQuestion(question)}
                      disabled={questions.length >= MAX_QUESTIONS || lockedByOther(question.id)}
                      aria-label="Duplicate"
                      title="Duplicate"><Copy /></button
                    >
                    <button
                      type="button"
                      class="danger"
                      onclick={() => (pendingDeleteQuestion = question)}
                      disabled={lockedByOther(question.id)}
                      aria-label="Delete"
                      title="Delete"><Trash2 /></button
                    >
                  </div>
                {/if}
              </li>
            {/each}
          </ol>
          {#if canEditSet}
            <button type="button" class="mx-toc-add" onclick={addQuestion} disabled={questions.length >= MAX_QUESTIONS}>
              <Plus /> Add question <kbd>Alt N</kbd>
            </button>
          {/if}
          <div class="mx-mobile-tools">
            {@render themeButton()}
            <span>Theme</span>
            <button type="button" class="mx-icon" onclick={undo} disabled={!canUndo} title="Undo" aria-label="Undo"
              ><Undo2 /></button
            >
            <button type="button" class="mx-icon" onclick={redo} disabled={!canRedo} title="Redo" aria-label="Redo"
              ><Redo2 /></button
            >
          </div>
        </nav>
      </aside>
      {#if contentsOpen}<button
          transition:fade={{ duration: ms(180) }}
          type="button"
          class="mx-scrim lg:hidden"
          onclick={() => (contentsOpen = false)}
          aria-label="Close contents"
        ></button>{/if}

      <!-- Manuscript -->
      <main class="mx-desk" bind:this={mainScroller}>
        {#if reviewableDrafts.length || recoveryStorageFailed}
          <div class="mx-banner warn">
            {#if recoveryStorageFailed}<p>This browser could not save or read the recovery drafts.</p>{/if}
            {#if reviewableDrafts.length}
              <button type="button" class="underline" onclick={() => (recoveryOpen = true)}
                >Review unsynced drafts</button
              >
            {/if}
          </div>
        {/if}
        {#if draftLoadFailed}
          <div class="mx-banner warn" transition:slide={{ duration: ms(200), easing: EASE }}>
            Your saved draft could not be read. It has not been overwritten. Choose Files → Import set to open a backup,
            or
            <button type="button" class="underline" onclick={() => (confirmNewSet = true)}>start a blank set</button>.
          </div>
        {/if}
        {#if !localSaved && localDraftProblem}
          <div class="mx-banner warn" role="status">
            {localDraftProblem === "conflict"
              ? "The saved draft changed in another tab."
              : "This browser could not save your draft."}
            To keep your edits, choose Files → Download as JSON before leaving this editor.
          </div>
        {/if}
        {#if sessionStatus === "ended"}
          <div class="mx-banner warn" transition:slide={{ duration: ms(200), easing: EASE }}>
            This live session has ended. The set is read only.
          </div>
        {/if}

        {#if coverOpen}
          <article class="mx-sheet" in:sheetIn|global={{ direction: sheetDirection }}>
            <div class="mx-sheet-inner">
              <label class="mx-cover-title">
                <span class="mx-label">Title</span>
                <input bind:value={setName} maxlength="120" placeholder="Untitled set" disabled={!canEditSet} />
              </label>
              <section class="mx-cover-section">
                <h2 class="mx-section-head">Instructions</h2>
                <RichText
                  bind:html={instructions}
                  disabled={!canEditSet}
                  label="Cover instructions"
                  placeholder="e.g. Answer every question. Calculators are not allowed."
                />
              </section>
              <section class="mx-cover-section">
                <h2 class="mx-section-head">Print layout</h2>
                <div class="mx-print-grid">
                  <label class="mx-num"
                    ><span>Question text</span>
                    <div>
                      <input
                        type="number"
                        min="6"
                        max="18"
                        step="0.5"
                        bind:value={pdfOptions.questionTextSize}
                        disabled={!canEditSet}
                      /><em>pt</em>
                    </div></label
                  >
                  <label class="mx-num"
                    ><span>Answer key text</span>
                    <div>
                      <input
                        type="number"
                        min="6"
                        max="16"
                        step="0.5"
                        bind:value={pdfOptions.answerTextSize}
                        disabled={!canEditSet}
                      /><em>pt</em>
                    </div></label
                  >
                  <label class="mx-num"
                    ><span>Slip height</span>
                    <div>
                      <input
                        type="number"
                        min="1"
                        max="297"
                        step="0.5"
                        bind:value={pdfOptions.slipHeight}
                        disabled={!canEditSet}
                      /><em>mm</em>
                    </div></label
                  >
                  <label class="mx-num"
                    ><span>Largest image</span>
                    <div>
                      <input
                        type="number"
                        min="5"
                        max="35"
                        bind:value={pdfOptions.imageHeight}
                        disabled={!canEditSet}
                      /><em>mm</em>
                    </div></label
                  >
                  <label class="mx-num" title="Strip on the right of each slip that is trimmed away"
                    ><span>Cut-off strip</span>
                    <div>
                      <input
                        type="number"
                        min="0"
                        max="80"
                        bind:value={pdfOptions.cutMargin}
                        disabled={!canEditSet}
                      /><em>mm</em>
                    </div></label
                  >
                  <p class="mx-print-note">
                    {Math.max(1, Math.floor(297 / (pdfOptions.slipHeight || 297)))} slips per A4 page
                  </p>
                </div>
                {#if printIssues.length}<p class="mx-inline-error">{printIssues.join(" · ")}</p>{/if}
              </section>
            </div>
          </article>
          <div class="mx-pager">
            <span></span>
            {#if questions[0]}
              <button type="button" class="mx-btn" onclick={() => selectQuestion(questions[0].id)}
                >Question 1 <ChevronRight class="size-4" /></button
              >
            {:else if canEditSet}
              <button type="button" class="mx-btn primary" onclick={addQuestion}
                ><Plus class="size-4" /> Add the first question</button
              >
            {/if}
          </div>
        {:else if currentQuestion}
          {@const currentLock = lockFor(currentQuestion.id)}
          {@const hasOwnLock = !sessionToken || ownedLocks[currentQuestion.id]}
          {@const readOnly = sessionStatus !== "active" || !hasOwnLock}
          {#key currentQuestion.id}
            <article
              class="mx-sheet"
              class:locked={lockedByOther(currentQuestion.id)}
              style:--who={currentLock ? colourFor(currentLock.connectionId) : undefined}
              bind:this={activeQuestionCard}
              onfocusin={() => focusQuestion(currentQuestion!.id)}
              in:sheetIn|global={{ direction: sheetDirection }}
            >
              <div class="mx-runninghead">
                <span class="mx-qno">Question {currentQuestionIndex + 1}<small>/ {questions.length}</small></span>
                {#if currentLock}
                  <span class="who" transition:fade={{ duration: ms(150) }}
                    ><LockKeyhole class="size-3" />{currentLock.connectionId === socket?.id
                      ? "You are editing"
                      : `${currentLock.displayName} is editing`}</span
                  >
                {/if}
              </div>
              <div class="mx-sheet-inner">
                {#if currentQuestionLoaded}
                  <div in:fade={{ duration: ms(150) }}>
                    <QuestionSheet
                      bind:question={
                        () => questions[currentQuestionIndex],
                        (value) => {
                          const question = questions[currentQuestionIndex];
                          if (question) questions[currentQuestionIndex] = { ...value, id: question.id };
                        }
                      }
                      disabled={readOnly}
                    />
                  </div>
                {:else}
                  <div class="mx-loading">Loading question…</div>
                {/if}
              </div>
              {#if sessionToken && liveReady && sessionStatus === "active" && (!currentLock || acquiringQuestionId === currentQuestion.id) && !hasOwnLock && currentQuestionLoaded}
                <button
                  type="button"
                  class="mx-claim"
                  onclick={() => focusQuestion(currentQuestion!.id)}
                  disabled={acquiringQuestionId === currentQuestion.id || releasedEdits.has(currentQuestion.id)}
                  transition:fade={{ duration: ms(150) }}
                >
                  <span in:pop={{ y: -6 }}
                    >{releasedEdits.has(currentQuestion.id)
                      ? "Saving…"
                      : acquiringQuestionId === currentQuestion.id
                        ? "Reserving…"
                        : "Click to edit"}</span
                  >
                </button>
              {/if}
            </article>
          {/key}
          <div class="mx-pager">
            <button
              type="button"
              class="mx-btn"
              onclick={() =>
                currentQuestionIndex > 0 ? selectQuestion(questions[currentQuestionIndex - 1].id) : openCover()}
            >
              <ChevronLeft class="size-4" />
              {currentQuestionIndex > 0 ? `Question ${currentQuestionIndex}` : "Cover"}
            </button>
            {#if currentQuestionIndex < questions.length - 1}
              <button
                type="button"
                class="mx-btn"
                onclick={() => selectQuestion(questions[currentQuestionIndex + 1].id)}
                >Question {currentQuestionIndex + 2} <ChevronRight class="size-4" /></button
              >
            {:else if canEditSet}
              <button type="button" class="mx-btn" onclick={addQuestion} disabled={questions.length >= MAX_QUESTIONS}
                ><Plus class="size-4" /> New question</button
              >
            {:else}
              <span></span>
            {/if}
          </div>
        {/if}

        <!-- Galley proof at true print size, so authors see line breaks and overflow as printed. -->
        <details class="mx-proof-inline">
          <summary>Print proof</summary>
          {#if coverOpen}
            <ProofSlip
              html={instructions}
              label="Cover · {questions.length} question{questions.length === 1 ? '' : 's'}"
              title={setName}
              {pdfOptions}
            />
          {:else if currentQuestion}
            <ProofSlip html={currentQuestion.contents} label="Question {currentQuestionIndex + 1}" {pdfOptions} />
          {/if}
        </details>
      </main>

      <!-- Margin rail -->
      {#if sessionToken || currentIssues || (coverOpen && issueTotal > 0)}
        <aside class="mx-rail" aria-label="People and checks">
          {#if currentIssues || (coverOpen && issueTotal > 0)}
            <section>
              <h2 class="mx-rail-head">Checks</h2>
              {#if coverOpen}
                <button type="button" class="mx-rail-link" onclick={openChecks}
                  >{issueTotal} item{issueTotal === 1 ? "" : "s"} to review <ChevronRight class="size-3.5" /></button
                >
              {:else if currentIssues}
                <ul class="mx-issues">
                  {#each currentIssues.errors as message}
                    <li class="bad" transition:slide={{ duration: ms(150), easing: EASE }}>
                      <CircleAlert class="size-3.5" />{message}
                    </li>
                  {/each}
                  {#each currentIssues.warnings as message}
                    <li transition:slide={{ duration: ms(150), easing: EASE }}>
                      <TriangleAlert class="size-3.5" />{message}
                    </li>
                  {/each}
                </ul>
              {/if}
            </section>
          {/if}

          {#if sessionToken}
            <section>
              <h2 class="mx-rail-head">People <span>{collaborators.length}</span></h2>
              <ul class="mx-people">
                {#each collaborators as person (person.connectionId)}
                  {@const holding = locks.find((lock) => lock.connectionId === person.connectionId)}
                  {@const holdingIndex = holding ? questions.findIndex(({ id }) => id === holding.questionId) : -1}
                  <li
                    animate:flip={{ duration: ms(200), easing: EASE }}
                    transition:slide={{ duration: ms(180), easing: EASE }}
                  >
                    <span class="face" style:background={colourFor(person.connectionId)}
                      >{#if person.isAgent}<Bot class="size-3.5" />{:else}{initials(person.displayName)}{/if}</span
                    >
                    <span class="who">
                      <strong>{person.displayName}{person.connectionId === socket?.id ? " (you)" : ""}</strong>
                      {#if holding && holdingIndex >= 0}
                        <button type="button" onclick={() => selectQuestion(holding.questionId)}
                          >Editing Q{holdingIndex + 1}</button
                        >
                      {:else}
                        <small>{person.isAgent ? "Agent" : person.isHost ? "Host" : "Reading"}</small>
                      {/if}
                    </span>
                  </li>
                {/each}
              </ul>
            </section>
          {/if}
        </aside>
      {/if}
    </div>
  </div>
{/if}

{#if sessionToken}
  <Modal
    bind:open={recoveryOpen}
    portal={root}
    title="Unsynced live drafts"
    description="When browser storage is available, drafts stay in this tab across reloads. Restore a draft if its section is unchanged, or copy the draft JSON to keep your edits."
  >
    {#each reviewableDrafts as draft (draft.id)}
      <section class="grid gap-2 border-b py-3 last:border-b-0">
        <h3 class="font-semibold">{draftLabel(draft)}</h3>
        {#if draftConflicts(draft)}
          <p>The live version has changed. Copy this draft to keep your edits.</p>
        {/if}
        <details>
          <summary>Show draft</summary>
          <textarea
            class="mt-2 w-full rounded border p-2"
            rows="4"
            aria-label="Draft source"
            readonly
            value={draftSource(draft)}></textarea>
        </details>
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="mx-btn primary"
            disabled={!canRestoreDraft(draft)}
            onclick={() => restoreDraft(draft)}
          >
            Restore draft
          </button>
          <button type="button" class="mx-btn" onclick={() => copy(draftSource(draft), "Draft")}> Copy draft </button>
          <button
            type="button"
            class="mx-btn"
            disabled={restoring || !draft.recoverable}
            onclick={() => removeLiveDraft(draft.id)}
          >
            Discard draft
          </button>
        </div>
      </section>
    {:else}
      <p class="py-3">No drafts to recover.</p>
    {/each}
  </Modal>
{/if}

<!-- Share -->
<Modal bind:open={shareOpen} portal={root} title={sessionToken ? "Invite co-authors" : "Share this set"} wide>
  <div class="mx-tabs" role="tablist" aria-label="Sharing options">
    {#each shareTabs as tab, index (tab.id)}
      <button
        type="button"
        role="tab"
        id={`${shareId}-tab-${tab.id}`}
        aria-controls={`${shareId}-panel-${tab.id}`}
        aria-selected={shareTab === tab.id}
        tabindex={shareTab === tab.id ? 0 : -1}
        class:on={shareTab === tab.id}
        onclick={() => selectShareTab(tab.id)}
        onkeydown={(event) => handleShareTabKeys(event, index)}
      >
        <tab.icon class="size-4" />
        {tab.id === "live" ? (sessionToken ? "Live link" : "Write together") : tab.label}
      </button>
    {/each}
  </div>
  {#each shareTabs as { id } (id)}
    <div
      role="tabpanel"
      id={`${shareId}-panel-${id}`}
      aria-labelledby={`${shareId}-tab-${id}`}
      hidden={shareTab !== id}
    >
      {#if shareTab === id}
        {@render sharePanel(id)}
      {/if}
    </div>
  {/each}
</Modal>

{#snippet sharePanel(tab: ShareTab)}
  {#if tab === "agent"}
    {#if !sessionToken}
      <p class="mx-modal-text">Go live to give an agent access. Agents can only work on live sets.</p>
      <button type="button" class="mx-btn primary wide" onclick={() => selectShareTab("live", true)}
        ><Radio class="size-4" /> Go live</button
      >
    {:else if agentSecret}
      <p class="mx-modal-text">
        Give this to your agent. It is shown only once. The agent can do what a {agentLevel} can, until the token expires
        or you revoke it.
      </p>
      <div class="mx-copy-row">
        <input
          readonly
          value={agentPrompt}
          aria-label="Agent prompt"
          onfocus={(event) => event.currentTarget.select()}
        />
        <button type="button" class="mx-btn primary" onclick={() => copy(agentPrompt, "Prompt")}
          ><Copy class="size-4" /> Copy</button
        >
      </div>
      <button type="button" class="mx-btn wide" onclick={() => (agentSecret = "")}>Done</button>
    {:else}
      <p class="mx-modal-text">
        Let an AI agent edit this set over the <a href={apiDocsUrl} target="_blank" rel="noreferrer">Mathex API</a>. It
        shows up in People while it works.
      </p>
      <form onsubmit={(event) => (event.preventDefault(), createAgentToken())}>
        <label class="mx-field">
          <span>Name shown to others</span>
          <input bind:value={agentLabel} maxlength="32" placeholder="e.g. Claude" />
        </label>
        {#if isHost}
          <div class="mx-expiry mx-agent-level" role="radiogroup" aria-label="Permissions">
            <label>
              <input
                class="sr-only"
                type="radio"
                name={`${shareId}-agent-level`}
                value="editor"
                bind:group={agentLevel}
              />
              <span>Edit questions</span>
            </label>
            <label>
              <input
                class="sr-only"
                type="radio"
                name={`${shareId}-agent-level`}
                value="host"
                bind:group={agentLevel}
              />
              <span>Full host access</span>
            </label>
          </div>
        {/if}
        <div class="mx-expiry" role="radiogroup" aria-label="Token expires after">
          {#each agentExpiries as option}
            <label>
              <input
                class="sr-only"
                type="radio"
                name={`${shareId}-agent-expiry`}
                value={option.value}
                bind:group={agentExpiryMs}
              />
              <span>{option.label}</span>
            </label>
          {/each}
        </div>
        <button type="submit" class="mx-btn primary wide" disabled={agentBusy || !agentLabel.trim()}>
          <Bot class="size-4" />
          {agentBusy ? "Creating…" : "Create agent token"}
        </button>
      </form>
      {#if agentTokens.length}
        <ul class="mx-agent-tokens">
          {#each agentTokens as token (token.id)}
            <li>
              <span>
                <strong>{token.label}</strong>
                <small
                  >{token.level === "host" ? "Host" : "Editor"} · expires {new Date(token.expiresAt).toLocaleTimeString(
                    [],
                    { hour: "numeric", minute: "2-digit" }
                  )}{token.mine ? "" : " · someone else's"}</small
                >
              </span>
              <button type="button" class="mx-btn danger" onclick={() => revokeAgentToken(token.id)}>Revoke</button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  {:else if tab === "live"}
    {#if sessionToken}
      <p class="mx-modal-text">Anyone with this link can join. Only the host can add, move or delete questions.</p>
      <div class="mx-copy-row">
        <input
          readonly
          value={sessionUrl}
          aria-label="Live editor link"
          onfocus={(event) => event.currentTarget.select()}
        />
        <button type="button" class="mx-btn primary" onclick={() => copy(sessionUrl, "Link")}
          ><Copy class="size-4" /> Copy</button
        >
      </div>
      {#if isHost || hasOwnerPin}
        <form class="mx-owner-pin" onsubmit={(event) => (event.preventDefault(), isHost ? setOwnerPin() : claimHost())}>
          <label class="mx-field">
            <span>{isHost ? (hasOwnerPin ? "Change owner PIN" : "Set an owner PIN") : "Are you the owner?"}</span>
            <input
              bind:value={ownerPinInput}
              type="password"
              inputmode="numeric"
              pattern="[0-9]*"
              maxlength="12"
              autocomplete={isHost ? "new-password" : "current-password"}
              placeholder={isHost ? "6 to 12 digits" : "Owner PIN"}
              aria-label="Owner PIN"
            />
          </label>
          <p class="mx-field-hint">
            {#if isHost}
              The PIN gets host access back on another browser or after clearing site data. Using it takes host access
              away from every other browser.
            {:else}
              Enter the owner PIN to become the host. The current host loses host access.
            {/if}
          </p>
          <button type="submit" class="mx-btn wide" disabled={ownerPinBusy || !validPin(ownerPinInput)}>
            {isHost ? "Save PIN" : "Become host"}
          </button>
        </form>
      {/if}
    {:else}
      <p class="mx-modal-text">
        Edit with others in real time. A copy of this set is stored on the server and you become the host. Your browser
        draft is unchanged.
      </p>
      <form onsubmit={(event) => (event.preventDefault(), createSession())}>
        <label class="mx-field">
          <span>Your name</span>
          <input bind:value={goLiveName} maxlength="20" placeholder="e.g. Mr Chen" autocomplete="nickname" />
        </label>
        <label class="mx-field">
          <span>Owner PIN</span>
          <input
            bind:value={goLivePin}
            type="password"
            inputmode="numeric"
            pattern="[0-9]*"
            maxlength="12"
            autocomplete="new-password"
            placeholder="6 to 12 digits"
          />
        </label>
        <p class="mx-field-hint">
          Write it down. If this browser forgets you are the host, the PIN gets you back in. Nobody can recover it.
        </p>
        <button
          type="submit"
          class="mx-btn primary wide"
          disabled={creating || !goLiveName.trim() || !validPin(goLivePin)}
        >
          <Radio class="size-4" />
          {creating ? "Starting…" : "Start live session"}
        </button>
      </form>
    {/if}
  {:else}
    <p class="mx-modal-text">A snapshot link. Whoever opens it gets their own copy; later edits are not included.</p>
    {#if shareUrl}
      <div class="mx-copy-row">
        <input
          bind:this={shareLinkInput}
          readonly
          value={shareUrl}
          aria-label="Copy link"
          onfocus={(event) => event.currentTarget.select()}
        />
        <button type="button" class="mx-btn primary" onclick={() => copy(shareUrl, "Link")}
          ><Copy class="size-4" /> Copy</button
        >
      </div>
      <p class="mx-modal-small">Expires {shareExpiresAt ? new Date(shareExpiresAt).toLocaleString() : "soon"}.</p>
    {:else}
      <div bind:this={shareCopyOptions}>
        <div class="mx-expiry" role="radiogroup" aria-label="Link expires after">
          {#each shareExpiries as option}
            <label>
              <input
                class="sr-only"
                type="radio"
                name={`${shareId}-copy-expiry`}
                value={option.value}
                bind:group={shareExpiryMs}
              />
              <span>{option.label}</span>
            </label>
          {/each}
        </div>
        <button
          type="button"
          class="mx-btn primary wide mx-copy-create"
          onclick={createShareLink}
          aria-disabled={sharing}
        >
          <Link2 class="size-4" />
          {sharing ? "Creating link…" : "Create copy link"}
        </button>
      </div>
    {/if}
  {/if}
{/snippet}

<!-- Checks -->
<Modal
  bind:open={checksOpen}
  portal={root}
  title={issueTotal ? `${issueTotal} item${issueTotal === 1 ? "" : "s"} to review` : "Ready to print"}
  wide
>
  {#if unloadedCount > 0}
    <p class="mx-callout warn">{unloadedCount} questions could not be loaded, so they were not checked.</p>
  {/if}
  {#if printIssues.length}
    <button type="button" class="mx-check-item bad" onclick={() => ((checksOpen = false), openCover())}>
      <strong>Print layout</strong>
      <span>{printIssues.join(" · ")}</span>
    </button>
  {/if}
  {#if issueTotal === 0 && unloadedCount === 0}
    <p class="mx-modal-text">All {questions.length} questions have text and valid answers.</p>
  {:else if allIssues.length}
    <p class="mx-modal-text">
      Red items block export. Amber items are warnings. Questions with no solutions also block online room creation.
    </p>
    <div class="mx-check-list">
      {#each allIssues as entry (entry.id)}
        <button
          type="button"
          class="mx-check-item"
          class:bad={entry.errors.length}
          onclick={() => jumpToQuestion(entry.id)}
        >
          <strong>Question {entry.number}</strong>
          <span>
            {#each entry.errors as message}<em class="bad">{message}</em>{/each}
            {#each entry.warnings as message}<em>{message}</em>{/each}
          </span>
        </button>
      {/each}
    </div>
  {/if}
</Modal>

<!-- Confirmations -->
<Modal
  open={!!pendingDeleteQuestion}
  onClose={() => (pendingDeleteQuestion = null)}
  portal={root}
  title="Delete question {questions.findIndex(({ id }) => id === pendingDeleteQuestion?.id) + 1}?"
  description="The question and its answers are removed from the set. You can undo this."
>
  {#snippet children()}{/snippet}
  {#snippet footer()}
    <button type="button" class="mx-btn" onclick={() => (pendingDeleteQuestion = null)}>Cancel</button>
    <button type="button" class="mx-btn danger" onclick={confirmDeleteQuestion}><Trash2 class="size-4" /> Delete</button
    >
  {/snippet}
</Modal>

<Modal
  open={!!pendingImport}
  onClose={() => (pendingImport = null)}
  portal={root}
  title="Import a Mathex set?"
  description="This replaces the draft saved in this browser. You can undo this while the page is open."
>
  <p class="mx-modal-text break-all">{pendingImport?.filename}</p>
  {#snippet footer()}
    <button type="button" class="mx-btn" onclick={() => (pendingImport = null)}>Cancel</button>
    <button type="button" class="mx-btn" onclick={downloadJson}><FileJson class="size-4" /> Back up draft</button>
    <button type="button" class="mx-btn primary" onclick={confirmImport}>Import set</button>
  {/snippet}
</Modal>

<Modal
  bind:open={confirmNewSet}
  portal={root}
  title="Start a blank set?"
  description="This replaces the draft saved in this browser. Download it as JSON first if you want to keep a copy. You can undo this while the page is open."
>
  {#snippet children()}{/snippet}
  {#snippet footer()}
    <button type="button" class="mx-btn" onclick={downloadJson}><FileJson class="size-4" /> Download JSON</button>
    <button type="button" class="mx-btn danger" onclick={newBlankSet}>Start blank set</button>
  {/snippet}
</Modal>

<Modal
  bind:open={confirmEndSession}
  portal={root}
  title="End the session for everyone?"
  description="Everyone is disconnected and the server copy is deleted permanently. Download a JSON copy first if you want to keep this version."
>
  {#snippet children()}{/snippet}
  {#snippet footer()}
    <button type="button" class="mx-btn" onclick={downloadJson}><FileJson class="size-4" /> Download JSON</button>
    <button type="button" class="mx-btn danger" onclick={endSession}><Trash2 class="size-4" /> End and delete</button>
  {/snippet}
</Modal>

<style>
  /* ── Shell ─────────────────────────────────────────────────────────── */
  .mx-shell {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    overflow: hidden;
    background: var(--mx-bg);
    color: var(--mx-text);
  }
  .mx-masthead {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    height: 3.25rem;
    padding: 0 0.75rem;
    border-bottom: 1px solid var(--mx-line);
    background: var(--mx-surface);
    flex: none;
  }
  .mx-brand {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    color: var(--mx-text);
    font-size: 0.92rem;
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
  }
  .mx-brand .mark {
    display: inline-grid;
    place-items: center;
    width: 1.6rem;
    height: 1.6rem;
    border-radius: 5px;
    background: var(--mx-text);
    color: var(--mx-surface);
    font-size: 0.95rem;
    line-height: 1;
  }
  .mx-rule {
    width: 1px;
    height: 1.4rem;
    background: var(--mx-line);
  }
  .mx-title {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-width: 0;
    flex: 1;
  }
  .mx-title input {
    min-width: 0;
    width: 100%;
    max-width: 28rem;
    height: 2rem;
    padding: 0 0.45rem;
    margin-left: -0.15rem;
    border: 1px solid transparent;
    border-radius: var(--mx-radius);
    background: transparent;
    font-size: 0.95rem;
    font-weight: 600;
    text-overflow: ellipsis;
  }
  .mx-title input:hover:not(:disabled) {
    border-color: var(--mx-line);
  }
  .mx-title input:focus {
    outline: none;
    border-color: var(--mx-accent);
    background: var(--mx-surface);
  }
  .mx-status {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0 0.5rem;
    min-width: min-content;
    color: var(--mx-muted);
    font-size: 0.75rem;
    white-space: nowrap;
  }
  .mx-status .live {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    color: var(--mx-accent);
    font-weight: 600;
  }
  .mx-status .live i {
    width: 0.45rem;
    height: 0.45rem;
    border-radius: 999px;
    background: currentColor;
    animation: mx-pulse 2.4s ease-in-out infinite;
  }
  .mx-status .warn {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    color: var(--mx-warn);
  }
  @keyframes mx-pulse {
    50% {
      opacity: 0.35;
    }
  }
  .mx-actions {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }
  .mx-history {
    display: flex;
    padding-right: 0.35rem;
    margin-right: 0.1rem;
    border-right: 1px solid var(--mx-line);
  }
  :global(.mx-icon) {
    display: inline-grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    flex: none;
    border-radius: var(--mx-radius);
    color: var(--mx-text-soft);
  }
  :global(.mx-icon svg) {
    width: 1rem;
    height: 1rem;
  }
  :global(.mx-icon:hover:not(:disabled)) {
    background: var(--mx-subtle);
    color: var(--mx-text);
  }
  :global(.mx-icon:disabled) {
    opacity: 0.35;
    cursor: not-allowed;
  }
  :global(.mx-btn) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    height: 2rem;
    padding: 0 0.75rem;
    border: 1px solid var(--mx-line-strong);
    border-radius: var(--mx-radius);
    background: var(--mx-surface);
    color: var(--mx-text);
    font-size: 0.82rem;
    font-weight: 500;
    white-space: nowrap;
    text-decoration: none;
    cursor: pointer;
    box-shadow: var(--mx-shadow);
  }
  :global(.mx-btn:hover:not(:disabled)) {
    background: var(--mx-subtle);
  }
  :global(.mx-btn.primary) {
    border-color: var(--mx-accent);
    background: var(--mx-accent);
    color: var(--mx-accent-fg);
  }
  :global(.mx-btn.primary:hover:not(:disabled)) {
    border-color: var(--mx-accent-hover);
    background: var(--mx-accent-hover);
  }
  :global(.mx-btn.danger) {
    border-color: var(--mx-danger);
    background: var(--mx-danger);
    color: var(--mx-danger-fg);
  }
  :global(.mx-btn.danger:hover:not(:disabled)) {
    background: color-mix(in srgb, var(--mx-danger) 88%, black);
  }
  :global(.mx-btn.wide) {
    width: 100%;
    height: 2.4rem;
    margin-top: 0.9rem;
  }
  :global(.mx-btn:disabled) {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .mx-check {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    height: 2rem;
    padding: 0 0.6rem;
    border-radius: var(--mx-radius);
    color: var(--mx-muted);
    font-size: 0.8rem;
    font-weight: 500;
  }
  .mx-check :global(svg) {
    width: 0.95rem;
    height: 0.95rem;
  }
  .mx-check:hover {
    background: var(--mx-subtle);
  }
  .mx-check.warn {
    background: var(--mx-warn-soft);
    color: var(--mx-warn);
  }
  .mx-check.bad {
    background: color-mix(in srgb, var(--mx-danger) 10%, transparent);
    color: var(--mx-danger);
  }
  .mx-faces {
    display: flex;
    padding: 0 0.2rem 0 0.4rem;
  }
  .mx-faces span {
    display: grid;
    place-items: center;
    width: 1.65rem;
    height: 1.65rem;
    margin-left: -0.35rem;
    border: 2px solid var(--mx-surface);
    border-radius: 999px;
    color: #fff;
    font-size: 0.68rem;
    font-weight: 600;
  }
  .mx-faces .more {
    background: var(--mx-subtle);
    color: var(--mx-text);
  }

  /* ── Body grid ─────────────────────────────────────────────────────── */
  .mx-body {
    position: relative;
    display: flex;
    min-height: 0;
    flex: 1;
  }
  .mx-contents {
    display: flex;
    flex-direction: column;
    width: 16rem;
    flex: none;
    border-right: 1px solid var(--mx-line);
    background: var(--mx-surface);
  }
  .mx-contents-head {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    height: 2.5rem;
    padding: 0 0.5rem 0 0.9rem;
    color: var(--mx-muted);
    font-size: 0.75rem;
    font-weight: 600;
  }
  .mx-contents-head .count {
    margin-right: auto;
    padding: 0 0.4rem;
    border-radius: 999px;
    background: var(--mx-subtle);
    font-size: 0.7rem;
    font-variant-numeric: tabular-nums;
  }
  .mx-toc {
    min-height: 0;
    flex: 1;
    overflow-y: auto;
    padding: 0 0.5rem 1.25rem;
    scrollbar-width: thin;
  }
  .mx-toc ol {
    display: grid;
    gap: 1px;
    margin: 0.35rem 0 0;
    padding: 0.35rem 0 0;
    border-top: 1px solid var(--mx-line);
    list-style: none;
  }
  .mx-toc li {
    position: relative;
    border-radius: var(--mx-radius);
  }
  .mx-toc li.dragging {
    opacity: 0.4;
  }
  .mx-toc li.drop-before::before,
  .mx-toc li.drop-after::after {
    content: "";
    position: absolute;
    left: 0.3rem;
    right: 0.3rem;
    height: 2px;
    border-radius: 2px;
    background: var(--mx-accent);
  }
  .mx-toc li.drop-before::before {
    top: -1px;
  }
  .mx-toc li.drop-after::after {
    bottom: -1px;
  }
  .entry,
  .mx-toc-cover {
    display: grid;
    grid-template-columns: 1.5rem minmax(0, 1fr) auto;
    align-items: start;
    gap: 0.4rem;
    width: 100%;
    padding: 0.45rem 0.5rem;
    border-radius: var(--mx-radius);
    text-align: left;
  }
  .mx-toc-cover {
    align-items: center;
  }
  .entry:hover,
  .mx-toc-cover:hover {
    background: var(--mx-subtle);
  }
  .mx-toc li.current,
  .mx-toc-cover.current {
    background: var(--mx-accent-soft);
  }
  .mx-toc li.current .entry:hover {
    background: transparent;
  }
  .num {
    display: inline-flex;
    justify-content: flex-end;
    padding-top: 0.08rem;
    color: var(--mx-muted);
    font-size: 0.75rem;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }
  .num :global(svg) {
    width: 0.9rem;
    height: 0.9rem;
  }
  .current .num {
    color: var(--mx-accent-text);
    font-weight: 600;
  }
  .text {
    display: grid;
    gap: 0.15rem;
    min-width: 0;
  }
  .text strong {
    font-size: 0.82rem;
    font-weight: 500;
  }
  .current .text strong {
    color: var(--mx-accent-text);
    font-weight: 600;
  }
  .text small {
    overflow: hidden;
    color: var(--mx-muted);
    font-size: 0.72rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .preview {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    color: var(--mx-text-soft);
    font-size: 0.8rem;
    line-height: 1.4;
  }
  .current .preview {
    color: var(--mx-text);
  }
  .preview :global(math) {
    font-size: 1em;
  }
  .preview.empty,
  .muted {
    color: var(--mx-muted);
    font-style: italic;
  }
  .lock {
    display: inline-flex !important;
    align-items: center;
    gap: 0.25rem;
    color: var(--who) !important;
    font-weight: 600;
  }
  .dot {
    width: 0.45rem;
    height: 0.45rem;
    margin-top: 0.35rem;
    border-radius: 999px;
    background: var(--mx-warn);
  }
  .dot.bad {
    background: var(--mx-danger);
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 1px;
    padding: 0 0.35rem 0.35rem 1.95rem;
  }
  .tools button,
  .tools .grip {
    display: grid;
    place-items: center;
    width: 1.65rem;
    height: 1.55rem;
    border-radius: 4px;
    color: var(--mx-muted);
  }
  .tools .grip {
    cursor: grab;
    margin-right: auto;
  }
  .tools :global(svg) {
    width: 0.85rem;
    height: 0.85rem;
  }
  .tools button:hover:not(:disabled) {
    background: var(--mx-surface);
    color: var(--mx-text);
  }
  .tools button.danger:hover:not(:disabled) {
    background: color-mix(in srgb, var(--mx-danger) 12%, transparent);
    color: var(--mx-danger);
  }
  .tools button:disabled {
    opacity: 0.3;
    cursor: not-allowed;
  }
  .mx-toc-add {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    width: 100%;
    margin-top: 0.4rem;
    padding: 0.5rem 0.6rem;
    border-radius: var(--mx-radius);
    color: var(--mx-accent-text);
    font-size: 0.8rem;
    font-weight: 600;
  }
  .mx-toc-add :global(svg) {
    width: 0.95rem;
    height: 0.95rem;
  }
  .mx-toc-add:hover:not(:disabled) {
    background: var(--mx-accent-soft);
  }
  .mx-toc-add:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .mx-toc-add kbd {
    margin-left: auto;
    padding: 0.05rem 0.3rem;
    border: 1px solid var(--mx-line);
    border-radius: 4px;
    color: var(--mx-muted);
    font-family: inherit;
    font-size: 0.66rem;
    font-weight: 500;
  }

  /* ── Desk and sheet ────────────────────────────────────────────────── */
  .mx-desk {
    min-width: 0;
    flex: 1;
    overflow-y: auto;
    padding: 1.25rem clamp(0.75rem, 3vw, 2rem) 3rem;
    scroll-padding-top: 1rem;
  }
  .mx-sheet {
    position: relative;
    max-width: 48rem;
    margin: 0 auto;
    border: 1px solid var(--mx-line);
    border-radius: 10px;
    background: var(--mx-surface);
    box-shadow: var(--mx-shadow);
  }
  .mx-sheet.locked {
    border-color: var(--who);
    box-shadow: 0 0 0 1px var(--who);
  }
  .mx-runninghead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.85rem 1.5rem 0;
    color: var(--mx-muted);
    font-size: 0.75rem;
  }
  .mx-qno {
    display: inline-flex;
    align-items: baseline;
    gap: 0.35rem;
    color: var(--mx-text);
    font-size: 0.95rem;
    font-weight: 600;
  }
  .mx-qno small {
    color: var(--mx-muted);
    font-size: 0.78rem;
    font-weight: 400;
    font-variant-numeric: tabular-nums;
  }
  .mx-runninghead .who {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    overflow: hidden;
    padding: 0.15rem 0.5rem;
    border-radius: 999px;
    background: color-mix(in srgb, var(--who, var(--mx-accent)) 12%, transparent);
    color: var(--who, var(--mx-accent));
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mx-sheet-inner {
    padding: 1rem 1.5rem 1.5rem;
  }
  .mx-loading {
    display: grid;
    place-items: center;
    min-height: 16rem;
    color: var(--mx-muted);
    font-size: 0.85rem;
  }
  .mx-claim {
    position: absolute;
    inset: 2.75rem 0 0;
    z-index: 6;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding-top: 1rem;
    border-radius: 0 0 10px 10px;
    background: color-mix(in srgb, var(--mx-surface) 40%, transparent);
    cursor: text;
  }
  .mx-claim span {
    padding: 0.4rem 0.85rem;
    border: 1px solid var(--mx-line-strong);
    border-radius: 999px;
    background: var(--mx-surface);
    font-size: 0.78rem;
    font-weight: 600;
    box-shadow: var(--mx-shadow-pop);
  }
  .mx-claim:hover span {
    border-color: var(--mx-accent);
    color: var(--mx-accent-text);
  }
  .mx-pager {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    max-width: 48rem;
    margin: 0.75rem auto 0;
  }
  .mx-banner {
    max-width: 48rem;
    margin: 0 auto 0.75rem;
    padding: 0.6rem 0.85rem;
    border: 1px solid color-mix(in srgb, var(--mx-warn) 35%, transparent);
    border-radius: var(--mx-radius);
    background: var(--mx-warn-soft);
    color: var(--mx-warn);
    font-size: 0.82rem;
  }

  /* Cover */
  .mx-label {
    color: var(--mx-muted);
    font-size: 0.75rem;
    font-weight: 600;
  }
  .mx-cover-title {
    display: grid;
    gap: 0.3rem;
    margin-bottom: 1.5rem;
  }
  .mx-cover-title input {
    width: 100%;
    height: 2.75rem;
    padding: 0 0.7rem;
    border: 1px solid var(--mx-line-strong);
    border-radius: var(--mx-radius);
    background: var(--mx-surface);
    font-size: 1.35rem;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .mx-cover-title input:focus {
    outline: none;
    border-color: var(--mx-accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--mx-accent) 18%, transparent);
  }
  .mx-cover-title input:disabled {
    border-color: transparent;
    padding-inline: 0;
  }
  .mx-cover-section + .mx-cover-section {
    margin-top: 1.5rem;
  }
  .mx-section-head {
    margin-bottom: 0.5rem;
    color: var(--mx-text);
    font-size: 0.82rem;
    font-weight: 600;
  }
  .mx-print-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr));
    gap: 0.75rem;
  }
  .mx-num {
    display: grid;
    gap: 0.3rem;
    color: var(--mx-text-soft);
    font-size: 0.75rem;
    font-weight: 500;
  }
  .mx-num div {
    display: flex;
    align-items: center;
    border: 1px solid var(--mx-line-strong);
    border-radius: var(--mx-radius);
    background: var(--mx-surface);
  }
  .mx-num div:focus-within {
    border-color: var(--mx-accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--mx-accent) 18%, transparent);
  }
  .mx-num input {
    width: 100%;
    min-width: 0;
    height: 2.1rem;
    padding: 0 0.6rem;
    border: 0;
    background: transparent;
    font-size: 0.88rem;
    font-variant-numeric: tabular-nums;
    outline: none;
  }
  .mx-num input:disabled {
    color: var(--mx-muted);
  }
  .mx-num em {
    padding: 0 0.6rem;
    color: var(--mx-muted);
    font-size: 0.72rem;
    font-style: normal;
  }
  .mx-print-note {
    grid-column: 1 / -1;
    color: var(--mx-muted);
    font-size: 0.75rem;
  }
  .mx-inline-error {
    margin-top: 0.6rem;
    color: var(--mx-danger);
    font-size: 0.8rem;
  }

  /* ── Rail ──────────────────────────────────────────────────────────── */
  .mx-rail {
    display: none;
    width: 15rem;
    flex: none;
    overflow-y: auto;
    padding: 1rem 0.9rem 2rem;
    border-left: 1px solid var(--mx-line);
    background: var(--mx-surface);
  }
  .mx-rail section + section {
    margin-top: 1.4rem;
  }
  .mx-theme-slot {
    display: contents;
  }
  .mx-mobile-tools {
    display: none;
  }
  :global(.mx-rail-head) {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 0.55rem;
    color: var(--mx-muted);
    font-size: 0.75rem;
    font-weight: 600;
  }
  :global(.mx-rail-head span) {
    padding: 0 0.4rem;
    border-radius: 999px;
    background: var(--mx-subtle);
    font-size: 0.7rem;
    font-variant-numeric: tabular-nums;
  }
  .mx-proof-inline {
    max-width: 48rem;
    margin: 1.25rem auto 0;
  }
  .mx-proof-inline summary {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.3rem 0.5rem;
    margin-left: -0.5rem;
    border-radius: var(--mx-radius);
    color: var(--mx-muted);
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    list-style: none;
  }
  .mx-proof-inline summary::-webkit-details-marker {
    display: none;
  }
  .mx-proof-inline summary::before {
    content: "";
    width: 0.4rem;
    height: 0.4rem;
    border-right: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor;
    transform: rotate(-45deg);
    transition: transform 120ms ease;
  }
  .mx-proof-inline[open] summary::before {
    transform: rotate(45deg);
  }
  .mx-proof-inline summary:hover {
    background: var(--mx-subtle);
    color: var(--mx-text);
  }
  .mx-proof-inline[open] summary {
    margin-bottom: 0.5rem;
  }
  .mx-proof-inline[open] > :global(:not(summary)) {
    animation: mx-rise 200ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  @keyframes mx-rise {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }
  .mx-rail-link {
    display: inline-flex;
    align-items: center;
    gap: 0.2rem;
    color: var(--mx-danger);
    font-size: 0.8rem;
    font-weight: 600;
  }
  .mx-issues {
    display: grid;
    gap: 0.4rem;
    font-size: 0.8rem;
    line-height: 1.4;
  }
  .mx-issues li {
    display: flex;
    align-items: flex-start;
    gap: 0.4rem;
    color: var(--mx-warn);
  }
  .mx-issues li.bad {
    color: var(--mx-danger);
  }
  .mx-issues :global(svg) {
    flex: none;
    margin-top: 0.12rem;
  }
  .mx-people {
    display: grid;
    gap: 0.5rem;
  }
  .mx-people li {
    display: flex;
    align-items: center;
    gap: 0.55rem;
  }
  .mx-people .face {
    display: grid;
    place-items: center;
    width: 1.75rem;
    height: 1.75rem;
    flex: none;
    border-radius: 999px;
    color: #fff;
    font-size: 0.7rem;
    font-weight: 600;
  }
  .mx-people .who {
    display: grid;
    min-width: 0;
  }
  .mx-people strong {
    overflow: hidden;
    font-size: 0.8rem;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mx-people small,
  .mx-people button {
    color: var(--mx-muted);
    font-size: 0.72rem;
    text-align: left;
  }
  .mx-people button {
    color: var(--mx-accent-text);
  }
  .mx-people button:hover {
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  /* ── Menus and dialogs ─────────────────────────────────────────────── */
  :global(.mx-menu) {
    z-index: 70;
    min-width: 14rem;
    padding: 0.3rem;
    border: 1px solid var(--mx-line);
    border-radius: 8px;
    background: var(--mx-surface);
    color: var(--mx-text);
    box-shadow: var(--mx-shadow-pop);
    transform-origin: var(--bits-floating-transform-origin);
  }
  :global(.mx-menu[data-state="open"]) {
    animation: mx-menu-in 150ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  :global(.mx-menu[data-state="closed"]) {
    animation: mx-menu-in 110ms ease-in reverse forwards;
  }
  @keyframes -global-mx-menu-in {
    from {
      opacity: 0;
      transform: scale(0.96) translateY(-4px);
    }
  }
  :global(.mx-menu-heading) {
    padding: 0.4rem 0.55rem 0.2rem;
    color: var(--mx-muted);
    font-size: 0.7rem;
    font-weight: 600;
  }
  :global(.mx-menu-item) {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.4rem 0.55rem;
    border-radius: 5px;
    font-size: 0.84rem;
    cursor: pointer;
    outline: none;
  }
  :global(.mx-menu-item svg) {
    width: 0.95rem;
    height: 0.95rem;
    color: var(--mx-muted);
  }
  :global(.mx-menu-item[data-highlighted]) {
    background: var(--mx-subtle);
    color: var(--mx-text);
  }
  :global(.mx-menu-item.danger),
  :global(.mx-menu-item.danger svg) {
    color: var(--mx-danger);
  }
  :global(.mx-menu-sep) {
    height: 1px;
    margin: 0.3rem 0;
    background: var(--mx-line);
  }
  .mx-tabs {
    display: grid;
    grid-auto-columns: 1fr;
    grid-auto-flow: column;
    gap: 2px;
    margin-bottom: 1rem;
    padding: 3px;
    border-radius: 8px;
    background: var(--mx-subtle);
  }
  .mx-tabs button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    height: 2rem;
    border-radius: 6px;
    color: var(--mx-muted);
    font-size: 0.82rem;
    font-weight: 500;
  }
  .mx-tabs button:hover:not(.on) {
    color: var(--mx-text);
  }
  .mx-tabs button.on {
    background: var(--mx-surface);
    color: var(--mx-text);
    font-weight: 600;
    box-shadow: var(--mx-shadow);
  }
  .mx-modal-text {
    margin-bottom: 0.9rem;
    color: var(--mx-text-soft);
    font-size: 0.86rem;
    line-height: 1.5;
  }
  .mx-modal-small {
    margin-top: 0.5rem;
    color: var(--mx-muted);
    font-size: 0.76rem;
  }
  .mx-agent-level {
    margin-bottom: 0.5rem;
  }
  .mx-field-hint {
    margin: 0.35rem 0 0.75rem;
    color: var(--mx-muted);
    font-size: 0.75rem;
    line-height: 1.45;
  }
  form > :global(.mx-field + .mx-field) {
    margin-top: 0.75rem;
  }
  .mx-owner-pin {
    margin-top: 1rem;
    padding-top: 0.9rem;
    border-top: 1px solid var(--mx-line);
  }
  .mx-agent-tokens {
    display: grid;
    gap: 0.4rem;
    margin-top: 1rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--mx-line);
  }
  .mx-agent-tokens li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .mx-agent-tokens span {
    display: grid;
    min-width: 0;
  }
  .mx-agent-tokens small {
    color: var(--mx-muted);
    font-size: 0.75rem;
  }
  .mx-copy-row {
    display: flex;
    gap: 0.5rem;
  }
  .mx-copy-row input {
    min-width: 0;
    flex: 1;
    height: 2rem;
    padding: 0 0.6rem;
    border: 1px solid var(--mx-line-strong);
    border-radius: var(--mx-radius);
    background: var(--mx-subtle);
    font-family: ui-monospace, "Spline Sans Mono", monospace;
    font-size: 0.75rem;
  }
  .mx-expiry {
    display: grid;
    grid-auto-columns: 1fr;
    grid-auto-flow: column;
    gap: 2px;
    padding: 3px;
    border-radius: 8px;
    background: var(--mx-subtle);
  }
  .mx-expiry label {
    position: relative;
    cursor: pointer;
  }
  .mx-expiry label span {
    display: grid;
    min-height: 1.9rem;
    height: 100%;
    place-items: center;
    border-radius: 6px;
    color: var(--mx-muted);
    font-size: 0.8rem;
    font-weight: 500;
    text-align: center;
  }
  .mx-expiry input:checked + span {
    background: var(--mx-surface);
    color: var(--mx-text);
    font-weight: 600;
    box-shadow: var(--mx-shadow);
  }
  .mx-expiry input:focus-visible + span {
    outline: 2px solid var(--mx-accent);
  }
  .mx-copy-create[aria-disabled="true"] {
    opacity: 0.5;
    cursor: not-allowed;
  }
  :global(.mx-field) {
    display: grid;
    gap: 0.35rem;
    color: var(--mx-text-soft);
    font-size: 0.8rem;
    font-weight: 500;
  }
  :global(.mx-field input) {
    height: 2.4rem;
    padding: 0 0.7rem;
    border: 1px solid var(--mx-line-strong);
    border-radius: var(--mx-radius);
    background: var(--mx-surface);
    color: var(--mx-text);
    font-size: 0.92rem;
    font-weight: 400;
  }
  :global(.mx-field input:focus) {
    outline: none;
    border-color: var(--mx-accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--mx-accent) 18%, transparent);
  }
  .mx-callout {
    margin-bottom: 0.8rem;
    padding: 0.6rem 0.8rem;
    border-radius: var(--mx-radius);
    font-size: 0.82rem;
  }
  .mx-callout.warn {
    background: var(--mx-warn-soft);
    color: var(--mx-warn);
  }
  .mx-check-list {
    display: grid;
    gap: 0.35rem;
  }
  .mx-check-item {
    display: grid;
    gap: 0.2rem;
    width: 100%;
    margin-bottom: 0.35rem;
    padding: 0.55rem 0.75rem;
    border: 1px solid var(--mx-line);
    border-left: 3px solid var(--mx-warn);
    border-radius: var(--mx-radius);
    text-align: left;
  }
  .mx-check-list .mx-check-item {
    margin-bottom: 0;
  }
  .mx-check-item.bad {
    border-left-color: var(--mx-danger);
  }
  .mx-check-item:hover {
    background: var(--mx-subtle);
  }
  .mx-check-item strong {
    font-size: 0.84rem;
    font-weight: 600;
  }
  .mx-check-item span {
    display: flex;
    flex-wrap: wrap;
    gap: 0.2rem 0.8rem;
    font-size: 0.76rem;
  }
  .mx-check-item em {
    color: var(--mx-warn);
    font-style: normal;
  }
  .mx-check-item em.bad,
  .mx-check-item.bad > span {
    color: var(--mx-danger);
  }

  /* ── Join gate ─────────────────────────────────────────────────────── */
  .mx-gate {
    position: relative;
    display: grid;
    place-items: center;
    min-height: 100dvh;
    padding: 1.5rem;
    background: var(--mx-bg);
    color: var(--mx-text);
  }
  .mx-gate-card {
    width: min(24rem, 100%);
    padding: 1.75rem;
    border: 1px solid var(--mx-line);
    border-radius: 12px;
    background: var(--mx-surface);
    box-shadow: var(--mx-shadow);
  }
  .mx-gate-card .mx-brand {
    margin-bottom: 1.5rem;
  }
  .mx-gate-card h1 {
    margin: 0 0 0.4rem;
    font-size: 1.3rem;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .mx-gate-card .lede {
    margin-bottom: 1.25rem;
    color: var(--mx-muted);
    font-size: 0.86rem;
    line-height: 1.5;
  }
  .mx-gate-theme {
    position: absolute;
    top: 1rem;
    right: 1rem;
  }

  /* ── Responsive ────────────────────────────────────────────────────── */
  @media (min-width: 1280px) {
    .mx-rail {
      display: block;
    }
  }
  .narrow-only {
    display: none !important;
  }
  @media (max-width: 1023px) {
    .narrow-only {
      display: inline-grid !important;
    }
    .mx-contents {
      position: absolute;
      inset: 0 auto 0 0;
      z-index: 30;
      width: min(18rem, 86vw);
      transform: translateX(-100%);
      transition: transform 180ms ease;
      box-shadow: var(--mx-shadow-pop);
    }
    .mx-contents.open {
      transform: none;
    }
    .mx-scrim {
      position: absolute;
      inset: 0;
      z-index: 20;
      background: rgb(10 12 16 / 35%);
    }
  }
  @media (max-width: 640px) {
    .mx-mobile-tools {
      display: flex;
      align-items: center;
      gap: 0.3rem;
      margin-top: 1rem;
      padding-top: 0.6rem;
      border-top: 1px solid var(--mx-line);
    }
    .mx-mobile-tools span {
      flex: 1;
      font-size: 0.78rem;
      color: var(--mx-muted);
    }
    .mx-masthead {
      gap: 0.35rem;
      padding: 0 0.5rem;
    }
    .mx-rule,
    .mx-history,
    .mx-faces,
    .mx-theme-slot {
      display: none;
    }
    .mx-title {
      gap: 0.4rem;
    }
    .mx-desk {
      padding: 0.6rem 0.5rem 2.5rem;
    }
    .mx-runninghead {
      padding: 0.75rem 1rem 0;
    }
    .mx-sheet-inner {
      padding: 0.75rem 1rem 1.25rem;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .mx-status .live i {
      animation: none;
    }
    .mx-contents,
    .mx-proof-inline summary::before {
      transition: none;
    }
    :global(.mx-menu),
    .mx-proof-inline[open] > :global(:not(summary)) {
      animation: none !important;
    }
  }
</style>
