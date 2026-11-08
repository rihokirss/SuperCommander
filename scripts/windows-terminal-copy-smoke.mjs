// CI owns its clipboard; local runs intercept writes to preserve the user's clipboard.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect } from "@playwright/test";
import { startNativeTest } from "./native-test-instance.mjs";

const nativeClipboard = process.env.CI === "true";
const instance = await startNativeTest("terminal-copy", process.argv[2]);
const { page, root } = instance;
const terminal = () => page.locator(".terminal-panel:visible");
const rows = () => terminal().locator(".xterm-rows");
const input = () => terminal().locator(".xterm-helper-textarea");
async function run(command) {
  await input().focus();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}
async function selectText(first, last = first) {
  const start = await rows().getByText(first, { exact: true }).last().boundingBox();
  const end = await rows().getByText(last, { exact: true }).last().boundingBox();
  assert.ok(start && end);
  await page.mouse.move(start.x + 1, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width + 1, end.y + end.height / 2, { steps: 8 });
  await page.mouse.up();
  await input().focus();
  await expect(terminal().locator(".xterm-selection > div").first()).toBeVisible();
}
async function clipboard() {
  if (!nativeClipboard) return page.evaluate(() => window.__scCopyTest.text || "");
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-STA", "-EncodedCommand",
      Buffer.from("[Console]::OutputEncoding=New-Object Text.UTF8Encoding; Add-Type -AssemblyName System.Windows.Forms; [Console]::Write([Windows.Forms.Clipboard]::GetText())", "utf16le").toString("base64")], { encoding: "utf8" });
  } catch {
    return ""; // The clipboard may briefly be owned by another CI process; poll again.
  }
}
const interrupts = () => page.evaluate(() => window.__scCopyTest.writes.filter((data) => data.includes("\x03")).length);
try {
  await page.evaluate(({ nativeClipboard }) => {
    const state = window.__scCopyTest = { text: "", copies: 0, writes: [], fail: false };
    const original = window.fetch;
    const result = (text) => {
      state.copies++;
      if (!state.fail) state.text = text;
    };
    window.fetch = function (request, init) {
      const url = new URL(typeof request === "string" ? request : request.url || request.href);
      const command = decodeURIComponent(url.pathname.slice(1));
      if (url.hostname === "ipc.localhost" && command === "terminal_write") {
        state.writes.push(JSON.parse(init.body).data);
      }
      if (url.hostname === "ipc.localhost" && command === "write_clipboard_text") {
        result(JSON.parse(init.body).text);
        if (!nativeClipboard || state.fail) return Promise.resolve(new Response(
          JSON.stringify(state.fail ? "SIMULATED_CLIPBOARD_BUSY" : null),
          { headers: { "Content-Type": "application/json", "Tauri-Response": state.fail ? "error" : "ok" } },
        ));
      }
      return original.call(window, request, init);
    };
    // Tauri can fall back from fetch to this native bridge. Guard both paths
    // before issuing any copy command on a local user's desktop.
    if (!nativeClipboard) {
      const bridge = window.chrome.webview;
      const post = bridge.postMessage;
      const guarded = function (data) {
        let message;
        try { message = typeof data === "string" ? JSON.parse(data) : data; } catch { /* Other native messages. */ }
        if (message?.cmd === "write_clipboard_text") {
          result(message.payload.text);
          window.__TAURI_INTERNALS__.runCallback(state.fail ? message.error : message.callback, state.fail ? "SIMULATED_CLIPBOARD_BUSY" : null);
          return;
        }
        return post.call(bridge, data);
      };
      bridge.postMessage = guarded;
      if (bridge.postMessage !== guarded) throw Error("Local clipboard safety guard could not be installed");
    }
  }, { nativeClipboard });
  await page.keyboard.press("Control+j");
  await expect(rows()).toContainText("PS ", { timeout: 30000 });
  await expect(terminal().locator(".terminal-sync-status")).toHaveCount(0, { timeout: 30000 });
  await run("Clear-Host; Write-Output ('SC_COPY_' + 'ÕUN'); Write-Output ('SC_COPY_' + 'SECOND')");
  await expect(rows()).toContainText("SC_COPY_SECOND");
  const stopped = path.join(root, "interrupted.txt");
  const ended = path.join(root, "completed.txt");
  const quote = (value) => value.replaceAll("'", "''");
  await run(`try { [Console]::WriteLine(('SC_BUSY_' + 'START')); Start-Sleep -Seconds 30; [IO.File]::WriteAllText('${quote(ended)}','completed') } finally { [IO.File]::WriteAllText('${quote(stopped)}','stopped') }`);
  await expect(rows()).toContainText("SC_BUSY_START");
  await selectText("SC_COPY_ÕUN", "SC_COPY_SECOND");
  for (const shortcut of ["Control+c", "Control+Shift+c", "Control+Insert"]) {
    await page.keyboard.press(shortcut);
    await expect.poll(async () => (await clipboard()).replaceAll("\r\n", "\n")).toBe("SC_COPY_ÕUN\nSC_COPY_SECOND");
    assert.equal(await interrupts(), 0);
    await assert.rejects(fs.access(stopped));
  }
  const beforeRepeat = await page.evaluate(() => window.__scCopyTest.copies);
  await page.keyboard.down("Control");
  await page.keyboard.down("c");
  await page.keyboard.down("c");
  await page.keyboard.up("c");
  await page.keyboard.up("Control");
  await expect.poll(() => page.evaluate(() => window.__scCopyTest.copies)).toBe(beforeRepeat + 1);
  assert.equal(await interrupts(), 0);
  await page.keyboard.press("Escape");
  await expect(terminal().locator(".xterm-selection > div")).toHaveCount(0);
  await page.keyboard.press("Control+Shift+c");
  assert.equal(await interrupts(), 0);
  await page.keyboard.press("Control+c");
  await expect.poll(() => fs.readFile(stopped, "utf8").catch(() => ""), { timeout: 10000 }).toBe("stopped");
  await assert.rejects(fs.access(ended));
  assert.equal(await interrupts(), 1);
  console.log(`PASS ${nativeClipboard ? "native Windows clipboard" : "clipboard-safe IPC"}: Unicode, multiple lines, copy shortcuts and repeat do not interrupt; unselected Ctrl+C interrupts`);
  await run("Write-Output ('SC_COPY_' + 'RETRY')");
  await expect(rows()).toContainText("SC_COPY_RETRY");
  await selectText("SC_COPY_RETRY");
  await page.evaluate(() => { window.__scCopyTest.fail = true; });
  await page.keyboard.press("Control+c");
  await expect(terminal().getByRole("alert")).toContainText("Could not copy terminal text.");
  assert.equal(await interrupts(), 1);
  await page.evaluate(() => { window.__scCopyTest.fail = false; });
  await page.keyboard.press("Control+c");
  await expect.poll(clipboard).toBe("SC_COPY_RETRY");
  await expect(terminal().getByRole("alert")).toHaveCount(0);
  console.log("PASS clipboard errors can be retried without sending Ctrl+C to the shell");
} catch (error) {
  console.error("Copy test state:", await page.evaluate(() => ({
    copies: window.__scCopyTest?.copies,
    interrupts: window.__scCopyTest?.writes.filter((data) => data.includes("\x03")).length,
    selection: document.querySelectorAll(".terminal-panel:not([hidden]) .xterm-selection > div").length,
  })).catch(() => "unavailable"));
  throw error;
} finally {
  await instance.close();
}
