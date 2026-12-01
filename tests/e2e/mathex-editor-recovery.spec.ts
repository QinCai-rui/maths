import type { Page } from "@playwright/test";
import { io } from "socket.io-client";
import { expect, test, visit } from "./fixtures";

const question = (page: Page) => page.locator('.ql-editor[aria-label="Question text"]');
const unsynced = (page: Page) => page.getByText("Unsynced changes", { exact: true });

async function editQuestion(page: Page) {
  await page.getByRole("button", { name: "Click to edit" }).click();
  const editor = question(page).and(page.locator('[contenteditable="true"]'));
  await expect(editor).toBeVisible();
  return editor;
}

async function holdEdits(page: Page) {
  // Keep the editor's two debounce timers from sending while the test interrupts it.
  await page.evaluate(() => {
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = new Proxy(schedule, {
      apply(target, receiver, [handler, delay, ...args]) {
        return Reflect.apply(target, receiver, [handler, delay === 300 || delay === 600 ? 60_000 : delay, ...args]);
      }
    });
  });
}

async function networkSwitch(page: Page) {
  let offline = false;
  let dropReplyFor: "updateQuestion" | "applyClientHistory" | undefined;
  let holdCoverSend = false;
  let heldCoverSend: (() => void) | undefined;
  let closeSocket: (() => Promise<void>) | undefined;
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.resourceType() === "document") closeSocket = undefined;
  });
  await page.route("**/socket.io/**", (route) => (offline ? route.abort() : route.continue()));
  await page.routeWebSocket(/\/socket\.io\//, (client) => {
    if (offline) return client.close();
    const server = client.connectToServer();
    let droppedReply: string | undefined;
    client.onMessage((message) => {
      const packet =
        typeof message === "string" &&
        message.match(/^42\/set-collaboration,(\d+)\["(updateQuestion|applyClientHistory)",/);
      if (packet && holdCoverSend && packet[2] === "applyClientHistory") {
        holdCoverSend = false;
        heldCoverSend = () => server.send(message);
        return;
      }
      if (packet && packet[2] === dropReplyFor) {
        droppedReply = `43/set-collaboration,${packet[1]}[`;
        dropReplyFor = undefined;
      }
      server.send(message);
      // Engine.IO sends this after completing its upgrade from HTTP polling.
      if (message === "5") {
        closeSocket = async () => {
          await Promise.all([client.close(), server.close()]);
        };
      }
    });
    server.onMessage((message) => {
      if (typeof message === "string" && droppedReply && message.startsWith(droppedReply)) {
        droppedReply = undefined;
        return;
      }
      client.send(message);
    });
  });
  return {
    async loseNextReply(event: NonNullable<typeof dropReplyFor>) {
      await expect.poll(() => Boolean(closeSocket)).toBe(true);
      dropReplyFor = event;
    },
    async holdNextCoverSend() {
      await expect.poll(() => Boolean(closeSocket)).toBe(true);
      holdCoverSend = true;
      return async () => {
        await expect.poll(() => Boolean(heldCoverSend)).toBe(true);
        return heldCoverSend!;
      };
    },
    async cut() {
      await expect.poll(() => Boolean(closeSocket)).toBe(true);
      offline = true;
      await closeSocket!();
    },
    reconnect() {
      offline = false;
    }
  };
}

async function reviewDrafts(page: Page) {
  await page.getByRole("button", { name: "Review unsynced drafts" }).click();
  return page.getByRole("dialog", { name: "Unsynced live drafts" });
}

test("two authors can recover unsent live edits without overwriting newer content", async ({
  baseURL,
  page: host,
  browser,
  browserErrors,
  isMobile
}) => {
  const creator = io(`${baseURL}/set-collaboration`);
  const authorContext = await browser.newContext({ baseURL, reducedMotion: "reduce" });
  try {
    const initialTitle = "Geometry round";
    const acknowledged = "How many sides does a triangle have?";
    const { ok, error, sessionToken, hostToken } = await creator.timeout(5_000).emitWithAck("createSession", {
      ownerPin: "246810",
      set: {
        name: initialTitle,
        instructions: "",
        questions: [{ contents: "", solutions: [], allowEquivalent: true }],
        pdfOptions: { questionTextSize: 11, answerTextSize: 11, imageHeight: 30, slipHeight: 49.5, cutMargin: 50 }
      }
    });
    expect(ok, error).toBe(true);
    const path = `/mathex/app/create/editor/${sessionToken}`;
    await host.addInitScript(
      ({ sessionToken, hostToken }) => {
        localStorage.setItem(`mathex-collab-host:${sessionToken}`, hostToken);
        localStorage.setItem(`mathex-collab-name:${sessionToken}`, "Cora");
      },
      { sessionToken, hostToken }
    );
    const author = await authorContext.newPage();
    author.on("pageerror", (error) => browserErrors.push(`Co-author: ${error.message}`));
    const [network, hostNetwork] = await Promise.all([networkSwitch(author), networkSwitch(host)]);
    await Promise.all([visit(host, path), visit(author, path)]);
    await author.getByRole("textbox", { name: "Your name" }).fill("Jae");
    await author.getByRole("button", { name: "Join", exact: true }).click();

    await (await editQuestion(author)).fill(acknowledged);
    await expect(question(host)).toHaveText(acknowledged);
    await expect(unsynced(author)).toBeHidden();
    await author.reload();
    await expect(question(author)).toHaveText(acknowledged);
    await expect(author.getByRole("button", { name: "Review unsynced drafts" })).toBeHidden();

    const acceptedWithoutReply = "How many sides does a square have?";
    const authorEditor = await editQuestion(author);
    await network.loseNextReply("updateQuestion");
    await authorEditor.fill(acceptedWithoutReply);
    await expect(question(host)).toHaveText(acceptedWithoutReply);
    await holdEdits(author);
    await authorEditor.fill(acknowledged);
    await expect(author.getByRole("button", { name: "Review unsynced drafts" })).toBeVisible({ timeout: 12_000 });
    const lostReplyDraft = await reviewDrafts(author);
    await lostReplyDraft.getByRole("button", { name: "Restore draft" }).click();
    await expect(question(host)).toHaveText(acknowledged);
    await lostReplyDraft.getByRole("button", { name: "Close", exact: true }).click();

    const reloadDraft = "How many sides does a pentagon have?";
    const reloadEditor = await editQuestion(author);
    await holdEdits(author);
    await reloadEditor.fill(reloadDraft);
    await expect(unsynced(author)).toBeVisible();
    await author.reload();
    await expect(question(author)).toHaveText(acknowledged);
    await expect(question(host)).toHaveText(acknowledged);
    await expect(unsynced(host)).toBeHidden();
    const questionRecovery = await reviewDrafts(author);
    await questionRecovery.getByRole("button", { name: "Restore draft" }).click();
    await expect(question(host)).toHaveText(reloadDraft);
    await expect(unsynced(author)).toBeHidden();
    await questionRecovery.getByRole("button", { name: "Close", exact: true }).click();
    if (isMobile) await author.getByRole("button", { name: "Contents", exact: true }).click();
    await author.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(question(host)).toHaveText(acknowledged);
    await author.getByRole("button", { name: "Redo", exact: true }).click();
    await expect(question(host)).toHaveText(reloadDraft);
    if (isMobile) {
      await author
        .getByRole("complementary", { name: "Contents" })
        .getByRole("button", { name: "Close contents" })
        .click();
    }

    const disconnectDraft = "How many sides does a hexagon have?";
    const disconnectEditor = await editQuestion(author);
    await holdEdits(author);
    await disconnectEditor.fill(disconnectDraft);
    await expect(unsynced(author)).toBeVisible();
    await network.cut();
    await expect(author.getByText("Reconnecting…", { exact: true })).toBeVisible();
    await expect(unsynced(author)).toBeVisible();
    await expect(question(host)).toHaveText(reloadDraft);

    const newer = "How many sides does an octagon have?";
    await (await editQuestion(host)).fill(newer);
    await expect(unsynced(host)).toBeHidden();
    await host.getByRole("textbox", { name: "Set title", exact: true }).click();
    network.reconnect();

    await expect(question(author)).toHaveText(newer);
    const conflict = await reviewDrafts(author);
    await expect(conflict).toContainText("The live version has changed");
    await expect(conflict.getByRole("button", { name: "Restore draft" })).toBeDisabled();
    await expect(conflict.getByRole("button", { name: "Copy draft" })).toBeEnabled();
    await conflict.getByText("Show draft", { exact: true }).click();
    await expect(conflict.getByRole("textbox", { name: "Draft source" })).toHaveValue(
      new RegExp(disconnectDraft.slice(0, -1))
    );
    await conflict.getByRole("button", { name: "Close", exact: true }).click();

    const openCover = async () => {
      if (isMobile) await host.getByRole("button", { name: "Contents", exact: true }).click();
      await host.getByRole("button", { name: "Cover & print" }).click();
    };
    await openCover();
    const hostTitle = host.getByRole("textbox", { name: "Title", exact: true });
    const authorTitle = author.getByRole("textbox", { name: "Set title", exact: true });
    const slipHeight = host.getByRole("spinbutton", { name: "Slip height" });
    const acceptedTitleWithoutReply = "Geometry qualifying";
    const acknowledgedTitle = "Geometry championship";
    await hostNetwork.loseNextReply("applyClientHistory");
    await hostTitle.fill(acceptedTitleWithoutReply);
    await expect(authorTitle).toHaveValue(acceptedTitleWithoutReply);
    await hostTitle.fill(acknowledgedTitle);
    await expect(host.getByRole("button", { name: "Review unsynced drafts" })).toBeVisible({ timeout: 12_000 });
    const lostCoverReplyDraft = await reviewDrafts(host);
    await lostCoverReplyDraft.getByRole("button", { name: "Restore draft" }).click();
    await expect(authorTitle).toHaveValue(acknowledgedTitle);
    await expect(unsynced(host)).toBeHidden();
    await lostCoverReplyDraft.getByRole("button", { name: "Close", exact: true }).click();

    const revisedTitle = "Geometry finals";
    await holdEdits(host);
    await hostTitle.fill(revisedTitle);
    await slipHeight.fill("60");
    await expect(unsynced(host)).toBeVisible();
    await host.reload();
    await expect(authorTitle).toHaveValue(acknowledgedTitle);
    const coverRecovery = await reviewDrafts(host);
    await expect(coverRecovery).toContainText("Cover and print settings");
    await coverRecovery.getByRole("button", { name: "Restore draft" }).click();
    await expect(unsynced(host)).toBeHidden();
    await expect(authorTitle).toHaveValue(revisedTitle);
    await expect(question(author)).toHaveText(newer);
    await coverRecovery.getByRole("button", { name: "Close", exact: true }).click();
    await openCover();
    await expect(slipHeight).toHaveValue("60");

    const unsentTitle = "Geometry awards";
    const newerTitle = "Geometry playoff";
    const joined = await creator
      .timeout(5_000)
      .emitWithAck("joinSession", { sessionToken, hostToken, displayName: "Lee" });
    expect(joined.ok, joined.error).toBe(true);
    // A peer saves the same title as the delayed request. The server must reject the stale request,
    // and its rejected value must not become the baseline for the author's next draft.
    const waitForCoverSend = await hostNetwork.holdNextCoverSend();
    await hostTitle.fill(newerTitle);
    const sendCover = await waitForCoverSend();
    await hostTitle.fill(unsentTitle);
    await expect(unsynced(host)).toBeVisible();
    const saved = await creator.timeout(5_000).emitWithAck("updateMetadata", { name: newerTitle, instructions: "" });
    expect(saved.ok, saved.error).toBe(true);
    await expect(authorTitle).toHaveValue(newerTitle);
    sendCover();
    await expect(host.getByText("Cannot apply this operation: this section has changed")).toBeVisible();
    const added = await creator.timeout(5_000).emitWithAck("addQuestion", {});
    expect(added.ok, added.error).toBe(true);
    await host.reload();
    await expect(host.getByRole("textbox", { name: "Set title", exact: true })).toHaveValue(newerTitle);
    const coverConflict = await reviewDrafts(host);
    await expect(coverConflict).toContainText("The live version has changed");
    await expect(coverConflict.getByRole("button", { name: "Restore draft" })).toBeDisabled();
    await coverConflict.getByText("Show draft", { exact: true }).click();
    await expect(coverConflict.getByRole("textbox", { name: "Draft source" })).toHaveValue(new RegExp(unsentTitle));
  } finally {
    creator.disconnect();
    await authorContext.close();
  }
});
