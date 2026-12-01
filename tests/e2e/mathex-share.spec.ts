import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { test, expect, visit } from "./fixtures";

const editorPath = "/mathex/app/create/editor";
const draftKey = "mathex-draft";
const snapshotName = "Sender geometry";
const recipientName = "Recipient arithmetic";
const saved = (page: Page) => page.getByText("Saved", { exact: true });
const title = (page: Page) => page.getByRole("textbox", { name: "Set title", exact: true });
const replace = (page: Page) => page.getByRole("button", { name: "Replace and open" });

async function draft(page: Page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), draftKey);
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
  await openEditor(author, snapshotName, "How many sides does a triangle have?", 3);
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

for (const hasWebLocks of [true, false]) {
  test(`shared copy backs up the latest draft and rechecks replacement${hasWebLocks ? "" : " without Web Locks"}`, async ({
    page: author,
    browser,
    baseURL
  }) => {
    const { link, snapshot } = await createCopy(author);
    const recipient = await browser.newContext({ baseURL, viewport: author.viewportSize(), reducedMotion: "reduce" });
    try {
      if (!hasWebLocks) {
        await recipient.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
      }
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
      await expect(
        receiver.getByText("Review the updated comparison before replacing it", { exact: false })
      ).toBeVisible();
      await expect(receiver.getByText("Question count (3 local, 1 shared)")).toBeVisible();
      expect(await draft(receiver)).toEqual(second);

      expect(await backUp(receiver)).toEqual(second);
      await replace(receiver).click();
      await expect(title(receiver)).toHaveValue(snapshotName);
      await editor.close();
      await receiver.reload();
      await expect(title(receiver)).toHaveValue(snapshotName);
      expect(await draft(receiver)).toEqual(snapshot);
    } finally {
      await recipient.close();
    }
  });
}

test("shared copy preserves clean, identical and single-tab choices", async ({ page: author, browser, baseURL }) => {
  const { link, snapshot } = await createCopy(author);
  const recipient = await browser.newContext({ baseURL, viewport: author.viewportSize(), reducedMotion: "reduce" });
  try {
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
    await receiver.getByRole("link", { name: "Keep my draft" }).click();
    await expect(title(receiver)).toHaveValue(recipientName);
    expect(await draft(receiver)).toEqual(local);

    await visit(receiver, link);
    expect(await backUp(receiver)).toEqual(local);
    await replace(receiver).click();
    await expect(title(receiver)).toHaveValue(snapshotName);
    expect(await draft(receiver)).toEqual(snapshot);
  } finally {
    await recipient.close();
  }
});

test("an editor autosave queued behind shared replacement cannot overwrite it", async ({
  page: author,
  browser,
  baseURL
}) => {
  const { link, snapshot } = await createCopy(author);
  const recipient = await browser.newContext({ baseURL, viewport: author.viewportSize(), reducedMotion: "reduce" });
  try {
    const editor = await recipient.newPage();
    await openEditor(editor, recipientName, "What is 20 minus 7?", 13);
    const original = await draft(editor);
    const receiver = await recipient.newPage();
    await visit(receiver, link);
    await expect(replace(receiver)).toBeVisible();

    await editor.evaluate(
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
    const waiting = () =>
      editor.evaluate(async (key) => {
        const locks = await navigator.locks.query();
        return locks.pending?.filter(({ name }) => name === key).length;
      }, draftKey);
    try {
      await replace(receiver).click();
      await expect.poll(waiting).toBe(1);
      await title(editor).fill("Unsaved editor revisions");
      await expect.poll(waiting).toBe(2);
      expect(await draft(editor)).toEqual(original);
    } finally {
      await editor.evaluate(() => window.dispatchEvent(new Event("release-draft-lock")));
    }

    await expect(title(receiver)).toHaveValue(snapshotName);
    await expect(editor.getByText("Not saved", { exact: true })).toBeVisible();
    await expect(editor.getByText("The saved draft changed in another tab", { exact: false })).toBeVisible();
    await expect(title(editor)).toHaveValue("Unsaved editor revisions");
    expect(await draft(editor)).toEqual(snapshot);
  } finally {
    await recipient.close();
  }
});
