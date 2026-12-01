import { expect, test, visit } from "./fixtures";

test("players see the answer order for required multipart questions", async ({ page: player, context }) => {
  const multipartQuestion = {
    contents: "<p>Give two plus two, then name a shade of red.</p>",
    solutions: [
      { type: "number", value: 4, group: 0 },
      { type: "text", value: "red", group: 1 },
      { type: "text", value: "scarlet", group: 1 }
    ],
    allowEquivalent: true,
    requireAllSolutionGroups: true,
    solutionOrderMatters: false
  };
  const questions = [
    multipartQuestion,
    { ...multipartQuestion, solutionOrderMatters: true },
    {
      ...multipartQuestion,
      contents: "<p>Name a shade of red.</p>",
      solutions: multipartQuestion.solutions.slice(1),
      solutionOrderMatters: true
    }
  ];

  const host = await context.newPage();
  await visit(host, "/mathex/app/create");
  const chooser = host.waitForEvent("filechooser");
  await host.getByRole("button", { name: "Click or drag a JSON file" }).click();
  await (
    await chooser
  ).setFiles({
    name: "multipart-order.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(questions))
  });
  await host.getByRole("textbox", { name: "Room name" }).fill("Multipart order");
  await host.getByRole("spinbutton", { name: "Thinking time" }).fill("1");
  await host.getByRole("button", { name: "Create room", exact: true }).click();
  await expect(host).toHaveURL(/\/mathex\/app\/manage\?[^#]*id=/);
  const id = new URL(host.url()).searchParams.get("id")!;

  await visit(player, `/mathex/app/play/${id}`);
  await player.getByRole("textbox", { name: "Your name" }).fill("CI player");
  await player.getByRole("button", { name: "Join competition" }).click();
  await expect(player.getByText("Waiting for the host to start the competition", { exact: true })).toBeVisible();
  await host.getByRole("button", { name: "Start round", exact: true }).click();

  const parts = player.getByRole("group", { name: "Answer parts", exact: true });
  const lockIn = player.getByRole("button", { name: "Lock in answer" });
  const unordered = "Answer the parts in any order";
  const ordered = "Answer the parts in the order given";
  await expect(parts.getByText(unordered, { exact: true })).toBeVisible();
  await expect(parts).toHaveAccessibleDescription(unordered);
  const first = parts.getByRole("textbox", { name: "Answer 1", exact: true });
  const second = parts.getByRole("textbox", { name: "Answer 2", exact: true });
  await expect(first).toHaveAttribute("placeholder", "Type your answer");
  await first.fill("scarlet");
  await second.fill("4");
  await lockIn.click();

  await expect(parts.getByText(ordered, { exact: true })).toBeVisible();
  await expect(parts).toHaveAccessibleDescription(ordered);
  await first.fill("scarlet");
  await second.fill("4");
  await lockIn.click();
  await expect(player.getByText("Wrong!", { exact: true })).toBeVisible();
  await expect(parts).toHaveAccessibleDescription(ordered);
  await first.fill("4");
  await second.fill("scarlet");
  await lockIn.click();

  await expect(player.getByText("Name a shade of red.", { exact: true })).toBeVisible();
  const singlePart = player.getByRole("textbox", { name: "Answer 1", exact: true });
  await expect(singlePart).toBeVisible();
  await expect(player.getByText(/Answer the parts in/)).toHaveCount(0);
  await singlePart.fill("scarlet");
  await lockIn.click();
  await expect(player.getByRole("heading", { name: "Finished", exact: true })).toBeVisible();
  await expect(player.getByText("3/3 correct", { exact: false }).first()).toBeVisible();
});
