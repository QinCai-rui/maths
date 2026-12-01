import { readFile } from "node:fs/promises";
import { devices, type BrowserContext, type Page } from "@playwright/test";
import { test as base, expect, visit } from "./fixtures";

const test = base.extend<{ recipient: BrowserContext }>({
  recipient: async ({ browser, baseURL, isMobile, viewport }, use) => {
    const context = await browser.newContext({
      ...(isMobile ? devices["Pixel 7"] : {}),
      baseURL,
      viewport,
      reducedMotion: "reduce"
    });
    try {
      await use(context);
    } finally {
      await context.close();
    }
  }
});

const editorPath = "/mathex/app/create/editor";
const draftKey = "mathex-draft";
const snapshotName = "Sender geometry";
const recipientName = "Recipient arithmetic";
const saved = (page: Page) => page.getByText("Saved", { exact: true });
const title = (page: Page) => page.getByRole("textbox", { name: "Set title", exact: true });
const replace = (page: Page) => page.getByRole("button", { name: "Replace and open" });
const keep = (page: Page) => page.getByRole("link", { name: "Keep my draft" });
const downloadShared = (page: Page) => page.getByRole("button", { name: "Download shared set as JSON" });

function rawDraft(page: Page) {
  return page.evaluate((key) => localStorage.getItem(key), draftKey);
}

async function draft(page: Page) {
  return JSON.parse((await rawDraft(page)) ?? "null");
}

async function openEditor(page: Page, name: string, question: string, answer: number) {
  await page.addInitScript(
    ({ key, set }) => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(set));
    },
    { key: draftKey, set: { name, questions: [{ contents: `<p>${question}</p>`, solutions: [answer] }] } }
  );
  await visit(page, editorPath);
  await expect(title(page)).toHaveValue(name);
  await expect(saved(page)).toBeVisible();
}

async function addQuestion(page: Page, text: string) {
  await page.getByRole("button", { name: "New question", exact: true }).click();
  await page.getByRole("textbox", { name: "Question text", exact: true }).fill(text);
  await expect.poll(async () => (await draft(page)).questions.at(-1).contents).toContain(text);
  await expect(saved(page)).toBeVisible();
  return draft(page);
}

async function backUp(page: Page) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Back up my draft" }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("mathex-local-draft-backup.json");
  return JSON.parse(await readFile(await download.path(), "utf8"));
}

async function createCopy(author: Page) {
  await openEditor(author, "Sender draft", "How many sides does a triangle have?", 3);
  await title(author).fill(snapshotName);
  await expect(saved(author)).toBeVisible();
  const snapshot = await draft(author);
  await author.getByRole("button", { name: "Share", exact: true }).click();
  await author.getByRole("tab", { name: "Send a copy" }).click();
  await author.getByRole("button", { name: "Create copy link" }).click();
  const linkField = author.getByRole("textbox", { name: "Copy link" });
  await expect(linkField).toHaveValue(/\/mathex\/app\/create\/editor\/share\//);
  const link = await linkField.inputValue();
  await author.getByRole("dialog").press("Escape");
  await title(author).fill("Sender's later revision");
  await expect(saved(author)).toBeVisible();
  expect((await draft(author)).name).toBe("Sender's later revision");
  return { link, snapshot };
}

async function holdDraftLock(page: Page) {
  await page.evaluate(
    (key) =>
      new Promise<void>((held) => {
        void navigator.locks.request(
          key,
          () =>
            new Promise<void>((release) => {
              window.addEventListener("release-draft-lock", () => release(), { once: true });
              held();
            })
        );
      }),
    draftKey
  );
}

function pendingDraftLocks(page: Page) {
  return page.evaluate(async (key) => {
    const locks = await navigator.locks.query();
    return locks.pending?.filter(({ name }) => name === key).length;
  }, draftKey);
}

function releaseDraftLock(page: Page) {
  return page.evaluate(() => window.dispatchEvent(new Event("release-draft-lock")));
}

async function expectUnsavedNavigationPrompt(page: Page, name: string) {
  const pending = page.waitForEvent("dialog");
  const click = page.getByTitle("Back to Mathex").click();
  const dialog = await pending;
  await dialog.dismiss();
  await click;
  expect(dialog.message()).toContain("unsaved edits");
  await expect(page).toHaveURL(new RegExp(`${editorPath}$`));
  await expect(title(page)).toHaveValue(name);
}

function failDraftWrites(page: Page) {
  return page.evaluate((key) => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (this === localStorage && name === key) throw new DOMException("Draft write failed", "QuotaExceededError");
      setItem.call(this, name, value);
    };
  }, draftKey);
}

test("shared copy backs up the latest draft and rechecks replacement", async ({ page: author, recipient }) => {
  const { link, snapshot } = await createCopy(author);
  const editor = await recipient.newPage();
  await openEditor(editor, recipientName, "What is 20 minus 7?", 13);
  const receiver = await recipient.newPage();
  await visit(receiver, link);
  await expect(replace(receiver)).toBeVisible();
  await expect(receiver.getByText("Question count", { exact: false })).toHaveCount(0);

  const first = await addQuestion(editor, "How many sides does a hexagon have?");
  expect(await backUp(receiver)).toEqual(first);
  await expect(receiver.getByText("Question count (2 local, 1 shared)")).toBeVisible();
  await expect(receiver.getByText("This backup contains the draft", { exact: false })).toBeVisible();

  const second = await addQuestion(editor, "How many sides does a pentagon have?");
  await replace(receiver).click();
  await expect(receiver.getByText("Review the updated comparison before replacing it", { exact: false })).toBeVisible();
  await expect(receiver.getByText("Question count (3 local, 1 shared)")).toBeVisible();
  expect(await draft(receiver)).toEqual(second);

  expect(await backUp(receiver)).toEqual(second);
  await replace(receiver).click();
  await expect(title(receiver)).toHaveValue(snapshotName);
  await editor.close();
  await receiver.reload();
  await expect(title(receiver)).toHaveValue(snapshotName);
  expect(await draft(receiver)).toEqual(snapshot);
});

test("shared copy preserves clean, identical and single-tab choices", async ({ page: author, recipient }) => {
  const { link, snapshot } = await createCopy(author);
  const receiver = await recipient.newPage();
  await visit(receiver, link);
  await expect(receiver.getByText("Saved to this browser", { exact: true })).toBeVisible();
  expect(await draft(receiver)).toEqual(snapshot);
  await receiver.getByRole("link", { name: "Open in the editor" }).click();
  await expect(title(receiver)).toHaveValue(snapshotName);

  await visit(receiver, link);
  await expect(receiver.getByText("Already up to date", { exact: true })).toBeVisible();
  await expect(replace(receiver)).toHaveCount(0);
  expect(await draft(receiver)).toEqual(snapshot);

  await receiver.getByRole("link", { name: "Open in the editor" }).click();
  await title(receiver).fill(recipientName);
  await expect(saved(receiver)).toBeVisible();
  const local = await draft(receiver);
  await visit(receiver, link);
  await keep(receiver).click();
  await expect(title(receiver)).toHaveValue(recipientName);
  expect(await draft(receiver)).toEqual(local);

  await visit(receiver, link);
  expect(await backUp(receiver)).toEqual(local);
  await replace(receiver).click();
  await expect(title(receiver)).toHaveValue(snapshotName);
  expect(await draft(receiver)).toEqual(snapshot);
});

test("an editor autosave queued behind replacement cannot overwrite it or lose its edits on navigation", async ({
  page: author,
  recipient
}) => {
  const { link, snapshot } = await createCopy(author);
  const editor = await recipient.newPage();
  await openEditor(editor, recipientName, "What is 20 minus 7?", 13);
  const original = await rawDraft(editor);
  const receiver = await recipient.newPage();
  await visit(receiver, link);
  await expect(replace(receiver)).toBeVisible();

  await holdDraftLock(editor);
  try {
    await replace(receiver).click();
    await expect.poll(() => pendingDraftLocks(editor)).toBe(1);
    await title(editor).fill("Unsaved editor revisions");
    await expect.poll(() => pendingDraftLocks(editor)).toBe(2);
    expect(await rawDraft(editor)).toBe(original);
  } finally {
    await releaseDraftLock(editor);
  }

  await expect(title(receiver)).toHaveValue(snapshotName);
  await expect(editor.getByText("Not saved", { exact: true })).toBeVisible();
  await expect(editor.getByText("The saved draft changed in another tab", { exact: false })).toBeVisible();
  await expectUnsavedNavigationPrompt(editor, "Unsaved editor revisions");
  expect(await draft(editor)).toEqual(snapshot);
});

test("an editor autosave queued before replacement requires a fresh comparison and backup", async ({
  page: author,
  recipient
}) => {
  const { link } = await createCopy(author);
  const editor = await recipient.newPage();
  await openEditor(editor, recipientName, "What is 20 minus 7?", 13);
  const receiver = await recipient.newPage();
  await visit(receiver, link);
  await expect(replace(receiver)).toBeVisible();

  await holdDraftLock(editor);
  try {
    await title(editor).fill("Queued editor revision");
    await expect.poll(() => pendingDraftLocks(editor)).toBe(1);
    await replace(receiver).click();
    await expect.poll(() => pendingDraftLocks(editor)).toBe(2);
  } finally {
    await releaseDraftLock(editor);
  }

  await expect(saved(editor)).toBeVisible();
  await expect(receiver.getByText("Review the updated comparison before replacing it", { exact: false })).toBeVisible();
  const latest = await draft(editor);
  expect(latest.name).toBe("Queued editor revision");
  expect(await backUp(receiver)).toEqual(latest);
  expect(await draft(receiver)).toEqual(latest);
});

test("Keep my draft cancels a queued replacement before navigation completes", async ({ page: author, recipient }) => {
  const { link } = await createCopy(author);
  const editor = await recipient.newPage();
  await openEditor(editor, recipientName, "What is 20 minus 7?", 13);
  const original = await rawDraft(editor);
  const receiver = await recipient.newPage();
  await visit(receiver, link);
  await expect(replace(receiver)).toBeVisible();
  await holdDraftLock(receiver);
  await replace(receiver).click();
  await expect.poll(() => pendingDraftLocks(editor)).toBe(1);

  // Keep the receiver mounted to exercise the lock callback before route teardown.
  await keep(receiver).evaluate((anchor) => {
    anchor.addEventListener(
      "click",
      (event) => {
        event.preventDefault();
        window.dispatchEvent(new Event("release-draft-lock"));
      },
      { once: true }
    );
  });
  await keep(receiver).click();
  await expect(replace(receiver)).toBeEnabled();
  expect(await rawDraft(receiver)).toBe(original);
  await keep(receiver).click();
  await expect(title(receiver)).toHaveValue(recipientName);
});

test("without Web Locks a shared copy only downloads, and the editor can still save", async ({
  page: author,
  recipient
}) => {
  const { link, snapshot } = await createCopy(author);
  await recipient.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  const receiver = await recipient.newPage();
  await visit(receiver, link);
  await expect(downloadShared(receiver)).toBeVisible();
  await expect(replace(receiver)).toHaveCount(0);
  const pending = receiver.waitForEvent("download");
  await downloadShared(receiver).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("mathex-shared-set.json");
  expect(JSON.parse(await readFile(await download.path(), "utf8"))).toEqual(snapshot);
  expect(await rawDraft(receiver)).toBeNull();
  await keep(receiver).click();
  await expect(saved(receiver)).toBeVisible();
  expect(await rawDraft(receiver)).toBeNull();

  await openEditor(receiver, recipientName, "What is 20 minus 7?", 13);
  await title(receiver).fill("Editor saves without locks");
  await expect(saved(receiver)).toBeVisible();
  const original = await rawDraft(receiver);
  expect(JSON.parse(original!).name).toBe("Editor saves without locks");
  await visit(receiver, link);
  await expect(downloadShared(receiver)).toBeVisible();
  await expect(replace(receiver)).toHaveCount(0);
  await keep(receiver).click();
  await expect(title(receiver)).toHaveValue("Editor saves without locks");
  expect(await rawDraft(receiver)).toBe(original);
});

test("failed replacement preserves raw draft bytes and an editor save failure protects unsaved edits", async ({
  page: author,
  recipient
}) => {
  const { link } = await createCopy(author);
  const editor = await recipient.newPage();
  await openEditor(editor, recipientName, "What is 20 minus 7?", 13);
  const original = await rawDraft(editor);
  const receiver = await recipient.newPage();
  await visit(receiver, link);
  await expect(replace(receiver)).toBeVisible();
  await failDraftWrites(receiver);
  await replace(receiver).click();
  await expect(downloadShared(receiver)).toBeVisible();
  expect(await rawDraft(receiver)).toBe(original);
  await keep(receiver).click();
  await expect(title(receiver)).toHaveValue(recipientName);

  await failDraftWrites(editor);
  await title(editor).fill("Unsaved after storage failure");
  await expect(editor.getByText("Not saved", { exact: true })).toBeVisible();
  await expect(editor.getByText("This browser could not save your draft.", { exact: false })).toBeVisible();
  await expectUnsavedNavigationPrompt(editor, "Unsaved after storage failure");
  expect(await rawDraft(editor)).toBe(original);
});

test("confirming a blank set replaces a damaged local draft", async ({ page }) => {
  await visit(page, editorPath);
  await page.evaluate((key) => localStorage.setItem(key, "{"), draftKey);
  await page.reload();

  const warning = page.getByText("Your saved draft could not be read.", { exact: false });
  await expect(warning).toBeVisible();
  expect(await rawDraft(page)).toBe("{");
  await page.getByRole("button", { name: "start a blank set", exact: true }).click();
  await page.getByRole("button", { name: "Start blank set", exact: true }).click();
  await expect(saved(page)).toBeVisible();
  expect(await draft(page)).toMatchObject({ questions: [] });
  await page.reload();
  await expect(warning).toHaveCount(0);
});

test("custom print settings count as a draft and opening the editor preserves its legacy bytes", async ({
  page: author,
  recipient
}) => {
  const { link } = await createCopy(author);
  const receiver = await recipient.newPage();
  const legacy = JSON.stringify(
    { pdfOptions: { questionTextSize: 14, answerTextSize: 11, imageHeight: 30, slipHeight: 49.5, cutMargin: 50 } },
    null,
    2
  );
  await receiver.addInitScript(({ key, legacy }) => localStorage.setItem(key, legacy), { key: draftKey, legacy });
  await visit(receiver, link);
  await expect(replace(receiver)).toBeVisible();
  await expect(receiver.getByText("Print setting: questionTextSize")).toBeVisible();
  const pending = receiver.waitForEvent("download");
  await receiver.getByRole("button", { name: "Back up my draft" }).click();
  expect(await readFile(await (await pending).path(), "utf8")).toBe(legacy);
  await receiver.clock.install();
  await keep(receiver).click();
  await expect(receiver.getByRole("spinbutton", { name: /Question text/ })).toHaveValue("14");
  await receiver.clock.runFor(600);
  await expect(saved(receiver)).toBeVisible();
  expect(await rawDraft(receiver)).toBe(legacy);
});
