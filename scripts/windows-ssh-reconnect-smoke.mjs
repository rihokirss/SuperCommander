// Uses only the disposable loopback fixture, its own keys/settings and app.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startNativeTest, holdNativeCommand } from "./native-test-instance.mjs";

const fixture = JSON.parse(await fs.readFile(
  process.argv[3] || fileURLToPath(new URL("../artifacts/sftp-fixture.json", import.meta.url)), "utf8",
));
assert.equal(fixture.host, "127.0.0.1", "Only a disposable loopback fixture is allowed");
const instance = await startNativeTest("ssh-reconnect", process.argv[2]);
const { page, root } = instance;
const visible = () => page.locator(".terminal-panel:visible");
const rpc = (command, args = {}) => page.evaluate(
  ({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args },
);
async function run(command) {
  await visible().locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}
async function synced() {
  await expect(visible().locator(".terminal-ended")).toHaveCount(0, { timeout: 30000 });
  await expect(visible().locator(".terminal-sync-status")).toHaveCount(0, { timeout: 30000 });
}
try {
  const config = path.join(root, "ssh_config");
  const key = path.join(root, "ssh_client_key");
  await fs.copyFile(fixture.keyPath, key);
  await fs.writeFile(config,
    `Host sc-reconnect\n    HostName ${fixture.host}\n    User ${fixture.username}\n    Port ${fixture.port}\n    IdentityFile "${key.replaceAll("\\", "/")}"\n`,
  );
  const settings = (await rpc("bootstrap", { includeNetwork: false })).settings;
  await rpc("save_settings", { value: {
    ...settings, language: "en", sshConfigPath: config,
    trustedHosts: { [`${fixture.host}:${fixture.port}`]: fixture.fingerprint },
  } });
  await page.reload();
  const saved = page.locator(".sidebar").getByRole("button", { name: "sc-reconnect", exact: true });
  const left = page.locator('[data-pane="0"]');
  const right = page.locator('[data-pane="1"]');
  const folder = `${fixture.path}/First remote`;
  const encodedFolder = folder.split("/").map(encodeURIComponent).join("/");
  const uri = `sftp://${fixture.username}@${fixture.host}:${fixture.port}${encodedFolder}`;
  await saved.click();
  await expect(left.locator(".breadcrumbs")).toHaveAttribute("title", /sftp:\/\//, { timeout: 30000 });
  async function navigate(pane) {
    await pane.locator(".breadcrumbs").click();
    await pane.locator(".path-form input").fill(`sftp://sc-reconnect${encodedFolder}`);
    await pane.locator(".path-form input").press("Enter");
    await expect(pane.locator(".breadcrumbs")).toHaveAttribute("title", uri);
  }
  await navigate(left);
  await navigate(right);
  await left.getByRole("grid").focus();
  await page.keyboard.press("Control+j");
  await synced();
  const source = await visible().getAttribute("data-terminal-source");
  const tab = await visible().getAttribute("data-terminal-id");
  const remembered = await rpc("start_forward", {
    source, localPort: 0, remoteHost: "127.0.0.1", remotePort: fixture.targetPort,
  });
  const port = remembered.localPort;
  await rpc("save_forward", {
    source, enabled: true,
    forward: { localPort: port, remoteHost: "127.0.0.1", remotePort: fixture.targetPort },
  });
  await run("printf '%s%s\\n' 'SC_' 'OLD_OUTPUT'");
  await expect(visible().locator(".xterm-rows")).toContainText("SC_OLD_OUTPUT");
  await run("exit");
  const reconnect = () => visible().getByRole("button", { name: "Reconnect SSH", exact: true });
  await expect(reconnect()).toBeVisible({ timeout: 15000 });
  await expect(visible().locator(".xterm-rows")).toContainText("SC_OLD_OUTPUT");
  assert.equal((await rpc("ssh_status", { source })).connected, true);
  await reconnect().click();
  await synced();
  await expect(visible().locator(".xterm-helper-textarea")).toBeFocused();
  assert.equal((await rpc("list_forwards", { source }))[0].id, remembered.id);
  await expect(visible()).toHaveAttribute("data-terminal-id", tab);
  await expect(left.locator(".breadcrumbs")).toHaveAttribute("title", uri);
  console.log("PASS ended shell reopens on the existing SSH connection, keeping tunnels and pane folders");
  await run("sc_preserved=ACTIVE_SHELL");
  await saved.click();
  await expect(saved).toHaveAttribute("aria-busy", "false", { timeout: 15000 });
  await run('printf "SC_PRESERVED:%s\\n" "$sc_preserved"');
  await expect(visible().locator(".xterm-rows")).toContainText("SC_PRESERVED:ACTIVE_SHELL");
  console.log("PASS selecting a healthy connection preserves the running shell");

  await visible().getByRole("button", { name: "New terminal tab", exact: true }).click();
  await synced();
  await expect(page.locator(".terminal-panel")).toHaveCount(2);
  const secondTab = await visible().getAttribute("data-terminal-id");
  await visible().locator(`[data-terminal-tab-id="${tab}"]`).click();

  // The fixture's shell has its own per-connection sshd parent. The listener
  // stays up so a new authenticated transport can connect to the same server.
  await run('kill -KILL "$PPID"');
  await expect(reconnect()).toBeVisible({ timeout: 20000 });
  await page.screenshot({ path: "artifacts/native-ssh-reconnect.png" });
  await expect.poll(async () => (await rpc("ssh_status", { source })).connected).toBe(false);
  const gate = await holdNativeCommand(page, "connect_sftp");
  await reconnect().click();
  await gate.entered();
  await expect(visible().getByRole("button", { name: "Reconnecting…", exact: true })).toBeDisabled();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await right.getByRole("grid").focus();
  await gate.release();
  await synced();
  await expect(right.getByRole("grid")).toBeFocused();
  await expect(left.locator(".breadcrumbs")).toHaveAttribute("title", uri);
  await expect(right.locator(".breadcrumbs")).toHaveAttribute("title", uri);
  await expect(left.locator(".pane-error")).toHaveCount(0);
  await expect(right.locator(".pane-error")).toHaveCount(0);
  await expect(page.locator(".terminal-panel")).toHaveCount(2);
  await expect(page.locator(".terminal-ended")).toHaveCount(0, { timeout: 30000 });
  const reopened = (await rpc("list_forwards", { source }))[0];
  assert.equal(reopened.localPort, port);
  assert.notEqual(reopened.id, remembered.id);
  await run(`if [ "$PWD" = '${folder}' ]; then printf '%s%s\\n' 'SC_RECONNECTED_' 'CWD_OK'; fi`);
  await expect(visible().locator(".xterm-rows")).toContainText("SC_RECONNECTED_CWD_OK");
  await visible().locator(`[data-terminal-tab-id="${secondTab}"]`).click();
  await synced();
  await run(`if [ "$PWD" = '${folder}' ]; then printf '%s%s\\n' 'SC_SECOND_' 'CWD_OK'; fi`);
  await expect(visible().locator(".xterm-rows")).toContainText("SC_SECOND_CWD_OK");
  await visible().locator(`[data-terminal-tab-id="${tab}"]`).click();
  console.log("PASS lost transport reconnects, reloads both panes, restores saved tunnel and keeps pane focus");

  await run('kill -KILL "$PPID"');
  await expect(reconnect()).toBeVisible({ timeout: 20000 });
  await fs.rename(key, `${key}.saved`);
  await reconnect().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toBeVisible({ timeout: 30000 });
  await expect(dialog.getByLabel("Connection name", { exact: true })).toHaveValue("sc-reconnect");
  await fs.rename(`${key}.saved`, key);
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(dialog).toHaveCount(0, { timeout: 30000 });
  await synced();
  await expect(left.locator(".breadcrumbs")).toHaveAttribute("title", uri);
  await expect(right.locator(".breadcrumbs")).toHaveAttribute("title", uri);
  console.log("PASS authentication failure opens prefilled form and retry restores the same folders");

  await run('kill -KILL "$PPID"');
  await expect(reconnect()).toBeVisible({ timeout: 20000 });
  await left.getByRole("grid").focus();
  await saved.click();
  await synced();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(left.locator(".breadcrumbs")).toHaveAttribute("title", uri);
  assert.equal((await rpc("ssh_status", { source, probe: true })).connected, true);
  console.log("PASS selecting a cached sidebar connection reconnects instead of reusing a dead transport");
} catch (error) {
  console.error("Reconnect status:", await visible().locator(".terminal-ended").allTextContents().catch(() => []));
  throw error;
} finally {
  await instance.close();
}
