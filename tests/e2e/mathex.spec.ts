import { readFile } from "node:fs/promises";
import { io } from "socket.io-client";
import { test, expect, visit, setTheme, checkAccessibility, checkReflow } from "./fixtures";

const questions = [
  {
    contents: "<p>What is 2 + 2?</p>",
    solutions: [{ type: "number", value: 4, group: 0 }],
    allowEquivalent: true,
    answerComment: "",
    requireAllSolutionGroups: false,
    solutionOrderMatters: false,
    skippable: true
  },
  {
    contents: "<p>What is 3 + 3?</p>",
    solutions: [{ type: "number", value: 6, group: 0 }],
    allowEquivalent: true,
    answerComment: "",
    requireAllSolutionGroups: false,
    solutionOrderMatters: false,
    skippable: true
  }
];

test("set editor imports a JSON backup without replacing the draft until confirmed", async ({ page, isMobile }) => {
  await page.addInitScript((questions) => {
    if (!localStorage.getItem("mathex-draft")) {
      localStorage.setItem(
        "mathex-draft",
        JSON.stringify({ name: "Existing draft", questions: questions.slice(0, 1) })
      );
    }
  }, questions);
  await visit(page, "/mathex/app/create/editor");
  const title = page.getByRole("textbox", { name: "Set title", exact: true });
  const dialog = page.getByRole("dialog", { name: "Import a Mathex set?" });
  const importFile = async (value: unknown) => {
    await page.getByRole("button", { name: "Files", exact: true }).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: "Import set…", exact: true }).click();
    await (
      await chooser
    ).setFiles({
      name: "mathex-backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(value))
    });
  };

  await expect(title).toHaveValue("Existing draft");
  await importFile({ questions: [null] });
  await expect(page.getByText("This file is not a Mathex set")).toBeVisible();
  await expect(dialog).toBeHidden();
  await expect(title).toHaveValue("Existing draft");

  const backup = { name: "Imported set", instructions: "<p>No calculators.</p>", questions };
  await importFile(backup);
  await expect(dialog.getByText("mathex-backup.json")).toBeVisible();
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Back up draft" }).click();
  expect((await download).suggestedFilename()).toBe("Existing-draft.json");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(title).toHaveValue("Existing draft");

  await importFile(backup);
  await dialog.getByRole("button", { name: "Import set", exact: true }).click();
  await expect(title).toHaveValue("Imported set");
  await expect(page.getByText("Imported 2 questions")).toBeVisible();
  await page.locator("[data-sonner-toast]").getByRole("button", { name: "Undo", exact: true }).click();
  await expect(title).toHaveValue("Existing draft");

  await importFile(backup);
  await dialog.getByRole("button", { name: "Import set", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await expect(title).toHaveValue("Imported set");
  if (isMobile) await page.getByRole("button", { name: "Contents", exact: true }).click();
  await expect(page.getByRole("button", { name: /What is 3 \+ 3\?/ })).toBeVisible();
});

test("set editor renders math and exports both print PDFs", async ({ page }) => {
  await page.addInitScript((question) => {
    localStorage.setItem(
      "mathex-draft",
      JSON.stringify({
        name: "Print regression",
        questions: [{ ...question, contents: "<p>Find $$\\frac{8}{2}$$.</p>" }]
      })
    );
  }, questions[0]);
  await visit(page, "/mathex/app/create/editor");
  await expect(page.locator("math mfrac").first()).toBeVisible();

  for (const name of ["Question slips PDF", "Answer key PDF"]) {
    await page.getByRole("button", { name: "Files", exact: true }).click();
    const pending = page.waitForEvent("download");
    await page.getByRole("menuitem", { name, exact: true }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toMatch(/\.pdf$/);
    const data = await readFile(await download.path());
    expect(data.subarray(0, 5).toString()).toBe("%PDF-");
  }
});

test("a set with no solutions for a question can be exported but cannot create an online room", async ({
  page,
  isMobile
}) => {
  const draft = {
    name: "Incomplete set",
    questions: [questions[0], { ...questions[1], requireAllSolutionGroups: true }]
  };
  await page.addInitScript((draft) => {
    if (location.pathname.endsWith("/editor") && !localStorage.getItem("mathex-draft")) {
      localStorage.setItem("mathex-draft", JSON.stringify(draft));
    }
  }, draft);
  await visit(page, "/mathex/app/create/editor");
  await expect(page.getByRole("textbox", { name: "Set title", exact: true })).toHaveValue(draft.name);
  if (isMobile) await page.getByRole("button", { name: "Contents", exact: true }).click();
  await page.getByRole("button", { name: /What is 3 \+ 3\?/ }).click();
  await page.getByRole("button", { name: "Remove answer", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("mathex-draft")!).questions[1].solutions))
    .toEqual([]);
  await page.reload();

  const files = page.getByRole("button", { name: "Files", exact: true });
  await files.click();
  await page.getByRole("menuitem", { name: "Use in a room", exact: true }).click();
  await expect(page.getByText(/^Question 2 has no solutions\./)).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("mathex-room-set"))).toBeNull();

  for (const name of ["Question slips PDF", "Answer key PDF"]) {
    await files.click();
    const pdf = page.waitForEvent("download");
    await page.getByRole("menuitem", { name, exact: true }).click();
    const download = await pdf;
    expect(download.suggestedFilename()).toMatch(/\.pdf$/);
    expect((await readFile(await download.path())).subarray(0, 5).toString()).toBe("%PDF-");
  }

  await files.click();
  const json = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Download as JSON", exact: true }).click();
  const backup = await json;
  const buffer = await readFile(await backup.path());
  expect(JSON.parse(buffer.toString()).questions[1].solutions).toEqual([]);

  await page.evaluate((question) => {
    localStorage.setItem("mathex-room-set", JSON.stringify([{ ...question, solutions: [] }]));
  }, questions[0]);
  await visit(page, "/mathex/app/create");
  const createRoom = page.getByRole("button", { name: "Create room", exact: true });
  await page.getByRole("textbox", { name: "Room name" }).fill("Incomplete competition");
  await expect(page.getByText(/^Question 1 has no solutions\./)).toBeVisible();
  await expect(createRoom).toBeDisabled();

  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Click or drag a JSON file" }).click();
  await (await chooser).setFiles({ name: backup.suggestedFilename(), mimeType: "application/json", buffer });
  await expect(page.getByText(/^Question 2 has no solutions\./)).toBeVisible();
  await expect(createRoom).toBeDisabled();
});

test("a skipped question waits for the runner across a browser reload", async ({ page: host }) => {
  await visit(host, "/mathex/app/create");
  const chooser = host.waitForEvent("filechooser");
  await host.getByRole("button", { name: "Click or drag a JSON file" }).click();
  await (
    await chooser
  ).setFiles({
    name: "skip-runner.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(questions))
  });
  await host.getByRole("textbox", { name: "Room name" }).fill("Skip runner regression");
  await host.getByRole("spinbutton", { name: "Thinking time" }).fill("8");
  await host.getByRole("button", { name: "Create room", exact: true }).click();
  await expect(host).toHaveURL(/\/mathex\/app\/manage\?[^#]*id=/);
  const id = new URL(host.url()).searchParams.get("id")!;

  const player = await host.context().newPage();
  await visit(player, `/mathex/app/play/${id}`);
  await player.getByRole("textbox", { name: "Your name" }).fill("Runner");
  await player.getByRole("button", { name: "Join competition" }).click();
  await expect(player.getByText("Waiting for the host to start the competition", { exact: true })).toBeVisible();
  await host.getByRole("button", { name: "Start round", exact: true }).click();
  await expect(player.getByText("What is 2 + 2?", { exact: true })).toBeVisible();
  const otherTab = await player.context().newPage();
  await otherTab.goto(player.url());
  await otherTab.getByRole("button", { name: "Skip question", exact: true }).click();
  const otherConfirmation = otherTab.getByRole("alertdialog", { name: "Skip this question?" });
  await expect(otherConfirmation).toBeVisible();
  await player.getByRole("button", { name: "Skip question", exact: true }).click();
  await player
    .getByRole("alertdialog", { name: "Skip this question?" })
    .getByRole("button", { name: "Skip question", exact: true })
    .click();

  const status = player.getByRole("status").filter({ hasText: "Question skipped" });
  const next = player.getByText("What is 3 + 3?", { exact: true });
  await expect(status.getByRole("heading", { name: "Runner is fetching your next question..." })).toBeVisible();
  await expect(otherConfirmation).toBeHidden();
  await expect(otherTab.getByRole("status").filter({ hasText: "Question skipped" })).toBeVisible();
  await expect(next).toHaveCount(0);
  await player.reload({ waitUntil: "domcontentloaded" });
  await expect(status).toBeVisible();
  await expect(next).toHaveCount(0);
  await expect(next).toBeVisible();
  await expect(status).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) {
  test(`host and player complete a real Mathex round in ${theme}`, async ({
    page: host,
    browser,
    isMobile,
    browserErrors
  }, info) => {
    test.setTimeout(120_000);
    await visit(host, "/mathex/app/create");
    await setTheme(host, theme);
    const chooser = host.waitForEvent("filechooser");
    await host.getByRole("button", { name: "Click or drag a JSON file" }).click();
    await (
      await chooser
    ).setFiles({
      name: "ci-questions.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(questions))
    });
    await host.getByRole("textbox", { name: "Room name" }).fill("CI competition");
    await host.getByRole("spinbutton", { name: "Thinking time" }).fill("1");
    await host.getByRole("button", { name: "Create room", exact: true }).click();
    await expect(host).toHaveURL(/\/mathex\/app\/manage\?[^#]*id=/);
    const id = new URL(host.url()).searchParams.get("id")!;
    expect(id).toMatch(/^\d{6}$/);
    await expect(host.getByRole("heading", { name: "Competition dashboard" })).toBeVisible();
    await checkAccessibility(host, info, `host-lobby-${theme}`);
    await checkReflow(host);

    const playerContext = await browser.newContext({
      baseURL: "http://127.0.0.1:5199",
      viewport: host.viewportSize(),
      isMobile,
      hasTouch: isMobile,
      reducedMotion: "reduce",
      locale: "en-NZ",
      timezoneId: "Pacific/Auckland"
    });
    const player = await playerContext.newPage();
    player.on("pageerror", (error) => browserErrors.push(`player: ${error.message}`));
    try {
      await visit(player, `/mathex/app/play/${id}`);
      await setTheme(player, theme);
      await player.getByRole("textbox", { name: "Your name" }).fill("CI player");
      await player.getByRole("button", { name: "Join competition" }).press("Enter");
      await expect(player.getByText("Waiting for the host to start the competition", { exact: true })).toBeVisible();
      await expect(host.getByText("CI player", { exact: true })).toBeVisible();
      await host.getByRole("button", { name: "Start round", exact: true }).click();
      await expect(player.getByText("What is 2 + 2?", { exact: true })).toBeVisible();
      await checkAccessibility(player, info, `player-question-${theme}`);
      await checkReflow(player);
      await player.getByRole("textbox", { name: "Your answer" }).fill("4");
      await player.getByRole("button", { name: "Lock in answer" }).press("Enter");
      await expect(player.getByText("What is 3 + 3?", { exact: true })).toBeVisible();

      // A full browser reload must preserve the player identity and question.
      await player.reload();
      await expect(player.getByText("What is 3 + 3?", { exact: true })).toBeVisible();
      await player.getByRole("button", { name: "Skip question", exact: true }).click();
      const skip = player.getByRole("alertdialog", { name: "Skip this question?" });
      await expect(skip).toBeVisible();
      await checkAccessibility(player, info, `player-skip-dialog-${theme}`);
      await skip.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
      await player.getByRole("textbox", { name: "Your answer" }).fill("6");
      await player.getByRole("button", { name: "Lock in answer" }).press("Enter");
      await expect(player.getByRole("heading", { name: "Finished", exact: true })).toBeVisible();
      await expect(player.getByText("Your last answer was correct.", { exact: true })).toBeVisible();

      // Finishing all questions does not necessarily end the host's round.
      await expect(host.getByRole("button", { name: "Finish round", exact: true })).toBeVisible();
      await host.getByRole("button", { name: "Finish round", exact: true }).click();
      const finish = host.getByRole("alertdialog", { name: "Finish the game?" });
      await expect(finish).toBeVisible();
      await checkAccessibility(host, info, `host-finish-dialog-${theme}`);
      await finish.getByRole("button", { name: "Finish round", exact: true }).click();
      await expect(player.getByRole("heading", { name: "Finished", exact: true })).toBeVisible();
      await expect(player.getByText(/2\/2 correct/).first()).toBeVisible();
      await checkAccessibility(player, info, `player-results-${theme}`);

      if (isMobile) await host.getByRole("button", { name: "Controls and results", exact: true }).click();
      await expect(host.getByRole("heading", { name: "Leaderboard", exact: true })).toBeVisible();
      await checkAccessibility(host, info, `host-results-${theme}`);
      const download = host.waitForEvent("download");
      await host.getByRole("button", { name: "Export", exact: true }).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe(`mathex-results-${id}.json`);
      const stream = await file.createReadStream();
      expect(stream).not.toBeNull();
      const chunks: Buffer[] = [];
      for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
      const results = JSON.parse(Buffer.concat(chunks).toString());
      expect(results).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "CI player", correctCount: 2 })])
      );
    } finally {
      await playerContext.close();
    }
  });
}

for (const source of ["drop", "picker", "editor"] as const) {
  test(`room question source: ${source}`, async ({ page: host, browser, baseURL, isMobile, browserErrors }) => {
    await host.addInitScript((question) => {
      localStorage.setItem("mathex-room-set", JSON.stringify({ name: "Saved editor set", questions: [question] }));
    }, questions[0]);
    await visit(host, "/mathex/app/create");

    const editor = host.getByRole("button", { name: /Use set from editor/ });
    const upload = host.getByRole("button", { name: "Click or drag a JSON file" });
    const createRoom = host.getByRole("button", { name: "Create room", exact: true });
    await expect(editor).toBeVisible();
    await host.getByRole("textbox", { name: "Room name" }).fill("Question source regression");
    await expect(createRoom).toBeEnabled();

    const contents = JSON.stringify({ questions: [questions[1]] });
    if (source === "picker") {
      const chooser = host.waitForEvent("filechooser");
      await upload.click();
      await (await chooser).setFiles({ name: "questions.txt", mimeType: "text/plain", buffer: Buffer.from(contents) });
    } else {
      const dropFile = (name: string, type: string) =>
        upload.evaluate(
          (button, { name, type, contents }) => {
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(new File([contents], name, { type }));
            button.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
          },
          { name, type, contents }
        );
      await dropFile("questions.txt", "text/plain");
      await expect(upload).toBeVisible();
      await expect(createRoom).toBeEnabled();
      await dropFile("questions.json", "application/json");
    }
    const selectedFile = source === "picker" ? /questions\.txt\s+1 question$/ : /questions\.json\s+1 question$/;
    await expect(host.getByRole("button", { name: selectedFile })).toBeVisible();
    if (source === "editor") await editor.click();

    await createRoom.click();
    await expect(host).toHaveURL(/\/mathex\/app\/manage\?[^#]*id=/);
    const id = new URL(host.url()).searchParams.get("id");
    expect(id).toMatch(/^\d{6}$/);

    const playerContext = await browser.newContext({
      baseURL,
      viewport: host.viewportSize(),
      isMobile,
      hasTouch: isMobile,
      reducedMotion: "reduce"
    });
    try {
      const player = await playerContext.newPage();
      player.on("pageerror", (error) => browserErrors.push(`player: ${error.message}`));
      await visit(player, `/mathex/app/play/${id}`);
      await player.getByRole("textbox", { name: "Your name" }).fill("CI player");
      await player.getByRole("button", { name: "Join competition" }).press("Enter");
      await expect(player.getByText("Waiting for the host to start the competition", { exact: true })).toBeVisible();
      await expect(host.getByText("CI player", { exact: true })).toBeVisible();
      await host.getByRole("button", { name: "Start round", exact: true }).click();
      const prompt = source === "editor" ? "What is 2 + 2?" : "What is 3 + 3?";
      await expect(player.getByText(prompt, { exact: true })).toBeVisible();
    } finally {
      await playerContext.close();
    }
  });
}

test("live editor waits for connection before joining with a saved name", async ({ page }) => {
  const socket = io("http://127.0.0.1:5199/set-collaboration", { forceNew: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    const result = await socket.timeout(5000).emitWithAck("createSession", {
      set: {
        name: "Saved-name regression",
        instructions: "",
        questions,
        pdfOptions: { questionTextSize: 11, answerTextSize: 11, imageHeight: 30, slipHeight: 49.5, cutMargin: 50 }
      },
      ownerPin: "246810"
    });
    expect(result.ok, result.error).toBe(true);
    await page.addInitScript(
      ({ token }) => {
        localStorage.setItem("disclaimer-acknowledged", "true");
        localStorage.setItem(`mathex-collab-name:${token}`, "Returning editor");
      },
      { token: result.sessionToken }
    );

    let releaseConnection!: () => void;
    let connectionReady = new Promise<void>((resolve) => {
      releaseConnection = resolve;
    });
    await page.route("**/socket.io/**", async (route) => {
      await connectionReady;
      await route.continue();
    });
    await page.goto(`/mathex/app/create/editor/${result.sessionToken}`);
    await expect(page.getByRole("button", { name: "Join", exact: true })).toBeDisabled();
    await expect(page.getByRole("alertdialog", { name: "Mathex connection interrupted" })).toBeHidden();
    releaseConnection();
    await expect(page.getByRole("textbox", { name: "Set title", exact: true })).toHaveValue("Saved-name regression");
    await expect(page.getByRole("alertdialog", { name: "Mathex connection interrupted" })).toBeHidden();

    await page.reload();
    await expect(page.getByRole("textbox", { name: "Set title", exact: true })).toHaveValue("Saved-name regression");
    await expect(page.getByRole("alertdialog", { name: "Mathex connection interrupted" })).toBeHidden();
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Download as JSON" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Import set…" })).toHaveCount(0);

    // A first-time visitor must still choose when to submit their name.
    await page.addInitScript(
      ({ token }) => {
        localStorage.removeItem(`mathex-collab-name:${token}`);
      },
      { token: result.sessionToken }
    );
    connectionReady = new Promise<void>((resolve) => {
      releaseConnection = resolve;
    });
    await page.reload();
    await page.getByRole("textbox", { name: "Your name" }).fill("New visitor");
    await expect(page.getByRole("button", { name: "Join", exact: true })).toBeDisabled();
    releaseConnection();
    await expect(page.getByRole("button", { name: "Join", exact: true })).toBeEnabled();
    await expect(page.getByRole("heading", { name: "Join live set" })).toBeVisible();
    await page.getByRole("button", { name: "Join", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Set title", exact: true })).toHaveValue("Saved-name regression");
  } finally {
    socket.disconnect();
  }
});
