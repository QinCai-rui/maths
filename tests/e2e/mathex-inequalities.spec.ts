import { readFile } from "node:fs/promises";
import type { Locator } from "@playwright/test";
import { test, expect, visit } from "./fixtures";

test("raw and editor-escaped inequalities survive editing, printing and online play", async ({
  page,
  context,
  baseURL,
  isMobile
}, info) => {
  const origin = new URL(baseURL!).origin;
  await context.route(
    (url) => /^https?:$/.test(url.protocol) && url.origin !== origin,
    (route) => route.abort()
  );

  const tail = "and y = 3, find the largest integer x.";
  const edit = " Please explain.";
  const question = {
    contents: `<p>If $$x<y$$ ${tail}</p>`,
    solutions: [{ type: "number", value: 2, group: 0 }],
    allowEquivalent: true,
    answerComment: "",
    requireAllSolutionGroups: false,
    solutionOrderMatters: false,
    skippable: true
  };
  await page.addInitScript((question) => {
    if (!localStorage.getItem("mathex-draft")) {
      localStorage.setItem("mathex-draft", JSON.stringify({ name: "Inequalities", questions: [question, question] }));
    }
  }, question);
  await visit(page, "/mathex/app/create/editor");

  const checkComparison = async (content: Locator, edited = false) => {
    await expect(content.locator("math mo")).toHaveText("<");
    await expect(content).toContainText(tail + (edited ? edit : ""));
  };
  const editor = page.getByRole("textbox", { name: "Question text", exact: true });
  const contents = page.getByRole("button", { name: "Contents", exact: true });
  const entry = page.locator("nav button.entry").nth(1);
  const openSecondQuestion = async (edited = false) => {
    if (isMobile) await contents.click();
    await checkComparison(entry.locator(".preview"), edited);
    await entry.click();
    await expect(entry).toHaveAttribute("aria-current", "page");
  };
  await openSecondQuestion();
  await checkComparison(editor);

  await editor.press("Control+End");
  await page.keyboard.insertText(edit);
  await checkComparison(editor, true);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.reload();
  await openSecondQuestion(true);
  await checkComparison(editor, true);
  await page.locator("summary", { hasText: "Print proof" }).click();
  await checkComparison(page.locator(".mx-proof .content"), true);

  const files = async (name: string) => {
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  const [preview] = await Promise.all([page.waitForEvent("popup"), files("Preview question slips")]);
  await checkComparison(preview.locator('[data-name="Question 1"] .content-body'));
  await checkComparison(preview.locator('[data-name="Question 2"] .content-body'), true);
  await preview.close();

  const [pdf] = await Promise.all([page.waitForEvent("download"), files("Question slips PDF")]);
  const pdfPath = info.outputPath("inequalities.pdf");
  await pdf.saveAs(pdfPath);
  expect((await readFile(pdfPath)).subarray(0, 5).toString()).toBe("%PDF-");

  const [backup] = await Promise.all([page.waitForEvent("download"), files("Download as JSON")]);
  const data = await readFile(await backup.path());
  const exported = JSON.parse(data.toString());
  expect(exported.questions[0].contents).toBe(question.contents);
  expect(exported.questions[1].contents).toContain(`$$x&lt;y$$ ${tail}${edit}`);

  const host = await context.newPage();
  await visit(host, "/mathex/app/create");
  const chooser = host.waitForEvent("filechooser");
  await host.getByRole("button", { name: "Click or drag a JSON file" }).click();
  await (await chooser).setFiles({ name: "inequalities.json", mimeType: "application/json", buffer: data });
  await host.getByRole("textbox", { name: "Room name" }).fill("Inequalities");
  await host.getByRole("spinbutton", { name: "Thinking time" }).fill("1");
  await host.getByRole("button", { name: "Create room", exact: true }).click();
  await expect(host.getByRole("heading", { name: "Competition dashboard" })).toBeVisible();
  const roomId = new URL(host.url()).searchParams.get("id");

  const player = await context.newPage();
  await visit(player, `/mathex/app/play/${roomId}`);
  await player.getByRole("textbox", { name: "Your name" }).fill("Inequality player");
  await player.getByRole("button", { name: "Join competition" }).click();
  await expect(player.getByText("Waiting for the host to start the competition")).toBeVisible();
  await host.getByRole("button", { name: "Start round", exact: true }).click();
  const prompt = player.locator(".question-content");
  await checkComparison(prompt);
  await player.getByRole("textbox", { name: "Your answer" }).fill("2");
  await player.getByRole("button", { name: "Lock in answer" }).click();
  await checkComparison(prompt, true);
});
