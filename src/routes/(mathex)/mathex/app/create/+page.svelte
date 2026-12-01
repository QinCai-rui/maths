<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import { Header } from "#lib/components/ui/header/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import RoomOptions from "#lib/mathex/RoomOptions.svelte";
  import { DEFAULT_ROOM_SETTINGS } from "#lib/mathex/schemas.js";
  import { toast } from "svelte-sonner";

  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import Clock3 from "@lucide/svelte/icons/clock-3";
  import Upload from "@lucide/svelte/icons/upload";
  import FileJson from "@lucide/svelte/icons/file-json";
  import ShieldCheck from "@lucide/svelte/icons/shield-check";

  import {
    missingRoomSolutionError,
    Question,
    RoomName,
    type RoomCreateServerToClientEvents,
    type RoomCreateClientToServerEvents
  } from "#lib/mathex/schemas.js";
  import { z } from "zod";

  import type { Socket } from "socket.io-client";
  import { io } from "#lib/mathex/connection.js";
  import { goto } from "$app/navigation";
  const socket: Socket<RoomCreateServerToClientEvents, RoomCreateClientToServerEvents> = io("/rooms");
  $effect(() => () => {
    socket.disconnect();
  });
  socket.on("error", (message) => {
    creating = false;
    toast.error(message);
  });
  const ROOM_SET_KEY = "mathex-room-set";
  type QuestionValue = z.infer<typeof Question>;

  let file: File | undefined = $state(undefined);
  let parsedFile = $state.raw<{ file: File; questions: QuestionValue[] | null }>();
  let editorSet = $state.raw<QuestionValue[]>();
  let useEditorSet = $state(false);
  let roomName = $state("");
  let creating = $state(false);
  let dragOver = $state(false);
  let runningTime = $state(16);
  let visibilityTracking = $state(false);
  let settings = $state({ ...DEFAULT_ROOM_SETTINGS });

  function parseQuestions(value: unknown) {
    const source = value && typeof value === "object" && "questions" in value ? value.questions : value;
    return z.array(Question).min(1).max(100).safeParse(source);
  }

  $effect(() => {
    const selectedFile = file;
    if (!selectedFile) return;
    void (async () => {
      let questions: QuestionValue[] | null = null;
      try {
        const result = parseQuestions(JSON.parse(await selectedFile.text()));
        if (result.success) questions = result.data;
      } catch {}
      if (file === selectedFile) parsedFile = { file: selectedFile, questions };
    })();
  });

  $effect(() => {
    try {
      const result = parseQuestions(JSON.parse(localStorage.getItem(ROOM_SET_KEY) || "null"));
      if (result.success && result.data.length > 0) {
        editorSet = result.data;
        useEditorSet = true;
      }
    } catch {}
  });

  let roomNameValid = $state(true);
  $effect(() => {
    if (!roomName) {
      roomNameValid = true;
      return;
    }
    const result = RoomName.safeParse(roomName);
    roomNameValid = result.success;
  });

  const fileQuestions = $derived(parsedFile && parsedFile.file === file ? parsedFile.questions : undefined);
  const fileError = $derived(
    fileQuestions ? missingRoomSolutionError(fileQuestions) : fileQuestions === null ? "Invalid format" : null
  );
  const editorSetError = $derived(editorSet ? missingRoomSolutionError(editorSet) : null);
  const selectedQuestions = $derived(useEditorSet ? editorSet : fileQuestions);
  const selectedSetError = $derived(useEditorSet ? editorSetError : fileError);
  const canCreate = $derived(
    !!selectedQuestions &&
      !selectedSetError &&
      roomNameValid &&
      roomName.length >= 3 &&
      Number.isFinite(runningTime) &&
      runningTime >= 1 &&
      runningTime <= 60 &&
      !creating
  );

  function selectQuestionFile(selectedFile: File | undefined) {
    if (!selectedFile) return;
    file = selectedFile;
    useEditorSet = false;
  }

  function handleFileDrop(e: DragEvent) {
    e.preventDefault();
    dragOver = false;
    const selectedFile = e.dataTransfer?.files?.[0];
    if (!selectedFile) return;
    if (selectedFile.type !== "application/json" && !selectedFile.name.toLowerCase().endsWith(".json")) {
      toast.error("Please choose a .json file");
      return;
    }
    selectQuestionFile(selectedFile);
  }

  function createRoom() {
    if (!selectedQuestions || selectedSetError) {
      toast.error(selectedSetError ?? "Upload a valid question set file");
      return;
    }
    const roomNameResult = RoomName.safeParse(roomName);
    if (!roomNameResult.success) {
      for (const issue of roomNameResult.error.issues) toast.error(issue.message);
      return;
    }
    creating = true;
    try {
      socket.once("goto", (path) => {
        socket.disconnect();
        goto(path);
      });
      socket.emit(
        "newRoom",
        roomNameResult.data,
        selectedQuestions,
        Math.min(60, Math.max(1, Math.round(runningTime))) * 1000,
        visibilityTracking,
        settings
      );
    } catch {
      toast.error("Failed to create room");
      creating = false;
    }
  }
</script>

<main
  class="mathex-shell min-h-full px-4 py-5 sm:px-8 sm:py-8"
  aria-label="Create room"
  ondragover={(e) => {
    e.preventDefault();
    dragOver = true;
  }}
  ondragleave={() => (dragOver = false)}
  ondrop={handleFileDrop}
>
  <div class="mx-auto w-full max-w-6xl">
    <a
      href="/mathex/app"
      class="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
      ><ArrowLeft class="h-4 w-4" /> Competition home</a
    >
    <div class="mt-10 grid gap-8 lg:grid-cols-[0.75fr_1.25fr] lg:items-start">
      <section class="lg:sticky lg:top-24">
        <p class="mathex-kicker">Host setup</p>
        <Header size="h1" class="mt-2 text-4xl leading-none tracking-[-0.04em] sm:text-5xl">Create a room.</Header>
        <p class="mt-5 max-w-sm leading-7 text-muted-foreground">
          Choose the question set, tune the round, and share a unique room code when everything is ready.
        </p>
        <div class="mt-8 space-y-4 border-l border-border pl-4 text-sm">
          <div>
            <p class="font-semibold">1. Select questions</p>
            <p class="mt-0.5 text-muted-foreground">Upload JSON or use your saved editor set.</p>
          </div>
          <div>
            <p class="font-semibold">2. Set the pace</p>
            <p class="mt-0.5 text-muted-foreground">Configure time between submissions.</p>
          </div>
          <div>
            <p class="font-semibold">3. Open the room</p>
            <p class="mt-0.5 text-muted-foreground">Start when every player is in.</p>
          </div>
        </div>
      </section>

      <div class="space-y-4">
        <div class="mathex-panel p-5 sm:p-7">
          <div class="mb-6 flex items-center justify-between">
            <div>
              <p class="mathex-kicker">Room details</p>
              <h2 class="mt-1 text-xl font-bold">Create a new competition</h2>
            </div>
            <span class="bg-primary/10 p-2.5 text-primary"><FileJson class="h-5 w-5" /></span>
          </div>
          <form
            class="space-y-4"
            onsubmit={(e) => {
              e.preventDefault();
              createRoom();
            }}
          >
            <div class="space-y-2">
              <Label class="font-semibold">Question set</Label>
              {#if editorSet}
                <button
                  type="button"
                  class="mb-2 flex w-full items-center justify-between border p-3.5 text-left transition-colors {useEditorSet
                    ? 'border-primary bg-primary/5'
                    : 'border-border hover:border-primary/50'}"
                  onclick={() => (useEditorSet = true)}
                >
                  <span class="text-sm font-medium">Use set from editor</span>
                  <span class="text-xs text-muted-foreground">
                    {editorSet.length} question{editorSet.length === 1 ? "" : "s"}
                  </span>
                </button>
                {#if editorSetError}
                  <p class="text-xs text-destructive" role="status">{editorSetError}</p>
                {/if}
              {/if}
              <button
                class="flex w-full flex-col items-center gap-2 border-2 border-dashed p-6 text-center transition-colors {dragOver
                  ? 'border-primary bg-primary/5'
                  : 'border-border hover:border-primary/50'} {fileError ? 'border-destructive' : ''} {file &&
                !useEditorSet
                  ? 'border-primary bg-primary/5'
                  : ''}"
                aria-describedby={fileError ? "question-file-error" : undefined}
                onclick={() => {
                  const input = document.createElement("input");
                  input.type = "file";
                  input.accept = ".json,application/json";
                  input.onchange = () => selectQuestionFile(input.files?.[0]);
                  input.click();
                }}
                type="button"
              >
                {#if file}
                  <FileJson class="h-8 w-8 text-primary" />
                  <span class="text-sm font-medium">{file.name}</span>
                  {#if fileQuestions && !fileError}
                    <span class="text-xs text-emerald-600 dark:text-emerald-400">
                      {fileQuestions.length} question{fileQuestions.length === 1 ? "" : "s"}
                    </span>
                  {/if}
                {:else}
                  <Upload class="h-8 w-8 text-muted-foreground" />
                  <span class="text-sm text-muted-foreground">
                    {dragOver ? "Drop here" : "Click or drag a JSON file"}
                  </span>
                {/if}
              </button>
              <p id="question-file-error" class="text-xs text-destructive" role="status">{fileError ?? ""}</p>
            </div>

            <div class="space-y-2">
              <Label for="room-name" class="font-semibold">Room name</Label>
              <div class="relative">
                <Input
                  id="room-name"
                  bind:value={roomName}
                  aria-invalid={!!roomName && !roomNameValid}
                  aria-describedby={roomName && !roomNameValid ? "room-name-error" : undefined}
                  placeholder="e.g. Euclid Invitational"
                  maxlength={60}
                  class={roomName && !roomNameValid ? "border-destructive" : ""}
                />
                <span class="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                  {roomName.length}/60
                </span>
              </div>
              <p id="room-name-error" role="status" class="text-xs text-destructive">
                {roomName && !roomNameValid ? "Must be 3-60 characters" : ""}
              </p>
            </div>

            <div class="grid gap-4 sm:grid-cols-2">
              <div class="space-y-2">
                <Label for="running-time" class="flex items-center gap-2 font-semibold"
                  ><Clock3 class="h-4 w-4 text-primary" /> Thinking time</Label
                >
                <div class="relative">
                  <Input id="running-time" type="number" min={1} max={60} bind:value={runningTime} class="pr-12" />
                  <span class="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">sec</span>
                </div>
                <p class="text-xs leading-5 text-muted-foreground">
                  A short pause after each answer or a skip with another question to fetch. 1 to 60 seconds.
                </p>
              </div>

              <div class="border border-border bg-muted/30 p-3.5">
                <div class="flex items-start gap-2.5">
                  <Checkbox id="visibility-tracking" bind:checked={visibilityTracking} />
                  <div>
                    <Label
                      for="visibility-tracking"
                      class="flex cursor-pointer items-center gap-1.5 text-sm font-semibold"
                      ><ShieldCheck class="h-4 w-4 text-primary" /> Fair play tracking</Label
                    >
                    <p class="mt-1 text-xs leading-5 text-muted-foreground">Log players who leave the game tab.</p>
                  </div>
                </div>
              </div>
            </div>

            <details class="border border-border p-4">
              <summary class="cursor-pointer font-semibold">Game options and player tools</summary>
              <div class="mt-4">
                <RoomOptions
                  uid="create"
                  {settings}
                  onchange={(change) => (settings = { ...settings, ...change })}
                  ontimer={(minutes) => (settings.gameTimerMs = minutes === null ? null : Math.round(minutes * 60000))}
                />
              </div>
            </details>
            <Button type="submit" class="mt-2 w-full" size="lg" disabled={!canCreate}>
              {creating ? "Creating…" : "Create room"}
            </Button>
          </form>
        </div>

        <div
          class="flex flex-col justify-between gap-3 border border-border bg-muted/30 p-5 sm:flex-row sm:items-center"
        >
          <div>
            <p class="text-sm font-semibold">Need a question set?</p>
            <p class="mt-1 text-sm text-muted-foreground">Create one in the built-in editor, then return here.</p>
          </div>
          <Button href="/mathex/app/create/editor" variant="outline" class="shrink-0">Open editor</Button>
        </div>
      </div>
    </div>
  </div>
</main>
