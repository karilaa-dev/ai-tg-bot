import assert from "node:assert/strict";
import type { Page } from "playwright-core";

// Called with the existing browser fixture, after the fake player has stopped.
export async function testMinecraftSettings(page: Page) {
  const dialog = page.getByRole("dialog");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const open = async () => {
    await button("Bot settings").click();
    await button("Change account").waitFor();
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  };
  const closed = () => dialog.waitFor({ state: "detached" });
  await open();
  await button("Change account").click();
  await button("Sign in with Microsoft").click();
  await dialog.getByText("TEST-ONLY").waitFor();
  await button("Cancel").click();
  await closed();
  await open();
  await button("Change account").click();
  await button("Sign in with Microsoft").click();
  await dialog.locator(".mc-identity img").waitFor();
  await button("Use this account").click();
  await closed();

  await open();
  await button("Change server").click();
  const address = dialog.getByLabel("Server address");
  assert.equal(await address.inputValue(), "localhost:25565");
  assert(await button("Check server").isDisabled());
  await address.fill("second.example.net");
  await button("Check server").click();
  await dialog.locator(".mc-server").getByText("Second world").waitFor();
  assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button("Edit address").click();
  assert.equal(await address.inputValue(), "second.example.net");
  await button("Check server").click();
  await button("Use this server").click();
  await closed();
  await page.reload();
  await page.locator(".mc-view .chat-view-title").getByText(/second\.example\.net/).waitFor();
  await open();
  await button("Change account").click();
  await button("Sign out").click();
  await dialog.getByText("Sign out of Minecraft?").waitFor();
  await button("Sign out").click();
  await closed();
  await button("Sign in with Microsoft").click();
  await button("Use this account").click();
  await page.locator(".mc-view .chat-view-title").getByText(/second\.example\.net/).waitFor();
}
