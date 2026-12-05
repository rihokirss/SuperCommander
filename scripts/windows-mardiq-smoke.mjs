// Runs the installed/sibling Mardiq against an isolated SuperCommander profile.
import { startNativeTest } from "./native-test-instance.mjs";
import { expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
const profile = await fs.mkdtemp(path.join(process.env.TEMP,"Mardiq-profile-"));
process.env.MARDIQ_DATA_DIR = profile;
const app = await startNativeTest("mardiq",process.argv[2]);
const { page, root } = app;
const rpc = (command,args={}) => page.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args});
const ps = (code) => execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",code],{encoding:"utf8"}).trim();
const childId = () => Number(ps("Get-CimInstance Win32_Process -Filter \"Name='mardiq.exe' AND ParentProcessId="+app.child.pid+"\" | Select-Object -First 1 -ExpandProperty ProcessId"));
async function keys(sequence) {
  await expect.poll(childId,{timeout:12000}).toBeGreaterThan(0);
  const id = childId();
  ps("Add-Type -AssemblyName System.Windows.Forms; Add-Type 'using System; using System.Runtime.InteropServices; public class OwnedWindow { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); }';"+
     "$p=Get-Process -Id "+id+"; $shell=New-Object -ComObject WScript.Shell; $shell.AppActivate($p.Id)|Out-Null; Start-Sleep -Milliseconds 250;"+
     sequence.map(k=>"if([OwnedWindow]::GetForegroundWindow() -ne $p.MainWindowHandle){throw 'Focus changed'}; [Windows.Forms.SendKeys]::SendWait('"+k+"'); Start-Sleep -Milliseconds 200").join(";"));
}
let remote, remoteSource;
try {
  const local=path.join(root,"Field guide.md");
  const original="# Original\r\n\r\nA [link](https://example.com).\r\n";
  await fs.writeFile(local,"\ufeff"+original);
  const settings=(await rpc("bootstrap")).settings;
  const panes=settings.panes.map(p=>({...p,activeTab:p.tabs[0].id,tabs:p.tabs.map((t,i)=>i===0?{...t,location:{source:"local",path:root},history:[{source:"local",path:root}],historyIndex:0}:t)}));
  await rpc("save_settings",{value:{...settings,panes,language:"en",mardiq:true}});
  await page.reload();
  const left=page.locator('[data-pane="0"]');
  await left.getByText("Field guide.md",{exact:true}).click();
  await page.keyboard.press("F3");
  await keys(["K","^s","{F4}","Z","^s","{F10}"]);
  await expect.poll(()=>fs.readFile(local,"utf8")).toBe("\ufeff"+original.replace("Original","ZOriginal"));
  await expect.poll(childId).toBe(0);
  console.log("PASS pane F3, read-only, F4, hosted save, F10");
  await left.getByRole("grid").focus();
  await page.keyboard.press("Control+f");
  const results=page.locator(".search-workbench");
  await results.getByRole("textbox",{name:"Containing text",exact:true}).fill("link");
  await results.getByRole("button",{name:"Search",exact:true}).click();
  await results.locator(".search-result").filter({hasText:"Field guide.md"}).first().click();
  await results.getByRole("listbox").focus();
  await page.keyboard.press("F4");await keys(["J","^s","{F10}"]);
  await expect.poll(childId).toBe(0);
  await expect(results.locator(".search-result").first()).toBeVisible();
  await expect.poll(()=>fs.readFile(local,"utf8")).toContain("[Jlink]");
  await page.keyboard.press("Escape");
  console.log("PASS search F4 at match, save, return to retained results");
  const zip=path.join(root,"guide.zip");
  ps("Compress-Archive -LiteralPath '"+local.replaceAll("'","''")+"' -DestinationPath '"+zip.replaceAll("'","''")+"'");
  const archiveBefore=await fs.readFile(zip);
  const archive=rpc("launch_mardiq",{location:{source:"zip:"+zip,path:"/Field guide.md"},edit:true,line:1,column:1});
  await keys(["{F4}","Q","^s","{F10}"]);await archive;
  assert.deepEqual(await fs.readFile(zip),archiveBefore);
  console.log("PASS read-only ZIP");
  const fixture=await fs.readFile(fileURLToPath(new URL("../artifacts/sftp-fixture.json",import.meta.url)),"utf8").then(JSON.parse,()=>null);
  if(fixture){
    const name="mardiq-"+randomUUID()+".md";
    remote=path.join(path.dirname(fixture.keyPath),name);
    await fs.writeFile(remote,original);
    const connection={id:randomUUID(),name:"Mardiq test",host:fixture.host,port:fixture.port,username:fixture.username,keyPath:fixture.keyPath,saveSecret:false,forwards:[]};
    const config=path.join(root,"ssh_config");await fs.writeFile(config,"");
    await rpc("connect_sftp",{profile:connection,secret:"",expected:fixture.fingerprint,configPath:config});
    remoteSource="sftp:"+connection.id;
    const location={source:remoteSource,path:fixture.path.slice(0,fixture.path.lastIndexOf("/"))+"/"+name};
    const opened=rpc("launch_mardiq",{location,edit:true,line:3,column:4});
    await keys(["P","^s"]);
    await expect.poll(()=>fs.readFile(remote,"utf8")).toBe(original.replace("[link]","[Plink]"));
    await fs.writeFile(remote,"External edit");
    await keys(["Z","^s","^z","{F10}"]);await opened;
    assert.equal(await fs.readFile(remote,"utf8"),"External edit");
    console.log("PASS SFTP save, source position and external-change conflict");
  }
} finally {
  if(remoteSource)await rpc("disconnect_sftp",{source:remoteSource}).catch(()=>{});
  if(remote)await fs.rm(remote,{force:true});
  const owned=childId();if(owned)ps("Stop-Process -Id "+owned+" -Force");
  await app.close();await fs.rm(profile,{recursive:true,force:true});
}
