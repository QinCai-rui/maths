import type { Page } from "@playwright/test";
import { expect, test, visit } from "./fixtures";

test.use({ locale: "en-US", timezoneId: "UTC" });
test.skip(({ isMobile }) => isMobile, "Desktop editor keyboard navigation");

async function openDraft(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      "mathex-draft",
      JSON.stringify({
        name: "Keyboard sharing",
        questions: [{ contents: "<p>What is 2 + 2?</p>", solutions: [{ type: "number", value: 4, group: 0 }] }]
      })
    );
  });
  await visit(page, "/mathex/app/create/editor");
  await expect(page.getByRole("textbox", { name: "Set title", exact: true })).toHaveValue("Keyboard sharing");
  const trigger = page.getByRole("button", { name: "Share", exact: true });
  await trigger.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Share this set" });
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  return { trigger, dialog };
}

test("Share tabs and copy expiry use one Tab stop and focus the generated link", async ({ page }) => {
  const { trigger, dialog } = await openDraft(page);
  const tablist = dialog.getByRole("tablist", { name: "Sharing options" });

  await page.keyboard.press("Tab");
  await expect(tablist.getByRole("tab", { name: "Write together", selected: true })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tablist.getByRole("tab", { name: "Agent access", selected: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(tablist.getByRole("tab", { name: "Write together", selected: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  const copyTab = tablist.getByRole("tab", { name: "Send a copy", selected: true });
  await expect(copyTab).toBeFocused();
  await expect(dialog.getByRole("tabpanel")).toHaveAccessibleName("Send a copy");

  const expiry = dialog.getByRole("radiogroup", { name: "Link expires after" });
  await page.keyboard.press("Tab");
  await expect(expiry.getByRole("radio", { name: "24 hours", checked: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(copyTab).toBeFocused();
  await page.keyboard.press("Tab");
  for (const [key, name] of [
    ["ArrowRight", "1 hour"],
    ["ArrowDown", "6 hours"],
    ["ArrowUp", "1 hour"],
    ["ArrowLeft", "24 hours"],
    ["ArrowLeft", "12 hours"],
    ["ArrowLeft", "6 hours"]
  ]) {
    await page.keyboard.press(key);
    await expect(expiry.getByRole("radio", { name, exact: true, checked: true })).toBeFocused();
  }

  const create = dialog.getByRole("button", { name: "Create copy link" });
  await page.keyboard.press("Tab");
  await expect(create).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(expiry.getByRole("radio", { name: "6 hours", checked: true })).toBeFocused();
  await page.keyboard.press("Tab");
  const started = Date.now();
  await page.keyboard.press("Enter");
  const link = dialog.getByRole("textbox", { name: "Copy link" });
  await expect(link).toBeFocused();
  await expect(link).toHaveValue(/\/mathex\/app\/create\/editor\/share\/[^/]+$/);
  const expiresAt = await dialog.getByText(/^Expires /).evaluate((text) => {
    return Date.parse(text.textContent!.slice("Expires ".length, -1));
  });
  const sixHours = 6 * 60 * 60 * 1000;
  expect(expiresAt).toBeGreaterThanOrEqual(started + sixHours - 1000);
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + sixHours);

  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Copy", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Link copied", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("a live host can choose Agent access permissions and expiry with the keyboard", async ({ page }) => {
  const { dialog } = await openDraft(page);
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Go live" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("tab", { name: "Write together", selected: true })).toBeFocused();
  await dialog.getByRole("textbox", { name: "Your name" }).fill("Keyboard host");
  await dialog.getByLabel("Owner PIN").fill("246810");
  await dialog.getByRole("button", { name: "Start live session" }).click();

  const invite = page.getByRole("button", { name: "Invite", exact: true });
  await expect(invite).toBeVisible();
  await invite.press("Enter");
  const liveDialog = page.getByRole("dialog", { name: "Invite co-authors" });
  await expect(liveDialog.getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(liveDialog.getByRole("tab", { name: "Live link", selected: true })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(liveDialog.getByRole("tab", { name: "Agent access", selected: true })).toBeFocused();

  await liveDialog.getByRole("textbox", { name: "Name shown to others" }).fill("Keyboard agent");
  const permissions = liveDialog.getByRole("radiogroup", { name: "Permissions" });
  const expiry = liveDialog.getByRole("radiogroup", { name: "Token expires after" });
  await page.keyboard.press("Tab");
  await expect(permissions.getByRole("radio", { name: "Edit questions", checked: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(permissions.getByRole("radio", { name: "Full host access", checked: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(expiry.getByRole("radio", { name: "1 hour", exact: true, checked: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(expiry.getByRole("radio", { name: "8 hours", checked: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(liveDialog.getByRole("button", { name: "Create agent token" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(liveDialog.getByText("The agent can do what a host can", { exact: false })).toBeVisible();
  await liveDialog.getByRole("button", { name: "Done" }).click();
  await expect(liveDialog.getByRole("listitem").filter({ hasText: "Keyboard agent" })).toContainText("Host · expires");
});
