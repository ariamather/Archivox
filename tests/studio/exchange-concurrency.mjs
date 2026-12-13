import {createRequire} from "node:module";
import {readFile} from "node:fs/promises";
import assert from "node:assert/strict";
import {decodeBlueprint} from "../../packages/schematic/src/exchange.ts";
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH||"playwright");
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:["--enable-unsafe-swiftshader"]});
try {
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  await page.addInitScript(()=>{
    const OriginalWorker=window.Worker;
    window.Worker=class extends OriginalWorker {
      postMessage(message,...transfer) {
        if(message.kind===window.deferFileKind) {
          window.releaseFileTask=()=>{window.deferFileKind=undefined;window.releaseFileTask=undefined;super.postMessage(message,...transfer);};
          return;
        }
        super.postMessage(message,...transfer);
      }
    };
  });
  await page.goto(process.env.STUDIO_URL||"http://127.0.0.1:4175/");
  const saved=()=>page.locator(".save-status").filter({hasText:"已存于本机"}).waitFor();
  const button=name=>page.getByRole("button",{name,exact:true});
  await saved();const count=()=>page.locator(".app-footer > span").nth(1).innerText();
  const before=await count(); const id=await page.evaluate(()=>localStorage.getItem("voxel:last-project"));
  await page.evaluate(()=>window.deferFileKind="decode");
  await page.locator('input[accept*=".voxelproj"]').setInputFiles(process.argv[2]);await page.waitForFunction(()=>!!window.releaseFileTask);
  await button("取消导入").click();await page.getByText("已取消导入。",{exact:true}).waitFor();
  await page.evaluate(()=>{window.releaseFileTask=undefined;});
  await saved();assert.equal(await page.locator("dialog[open]").count(),0);
  assert.equal(await page.evaluate(()=>localStorage.getItem("voxel:last-project")),id);assert.equal(await count(),before);
  await page.evaluate(()=>window.deferFileKind="encode-blueprint");
  await button("导出").click();await page.waitForFunction(()=>!!window.releaseFileTask);
  await page.getByText("按坐标查看",{exact:true}).click();
  const form=page.locator(".coordinate-form");
  for(const axis of ["x","y","z"])await form.locator('[name="'+axis+'"]').fill("0");
  await form.getByRole("button",{name:"查看"}).click();
  await page.locator(".block-actions").getByRole("button",{name:"放置"}).click();await saved();assert.notEqual(await count(),before);
  const downloaded=page.waitForEvent("download");await page.evaluate(()=>window.releaseFileTask());
  const file=await downloaded;const old=await decodeBlueprint("schem",new Uint8Array(await readFile(await file.path())));
  assert.equal(old.blocks.some(b=>b.x===0&&b.y===0&&b.z===0),false);
  const nextFile=page.waitForEvent("download");await button("导出").click();
  const current=await decodeBlueprint("schem",new Uint8Array(await readFile(await (await nextFile).path())));
  assert.equal(current.blocks.some(b=>b.x===0&&b.y===0&&b.z===0),true);
  await button("更多导出选项").click();await page.getByText(/本机导出记录/).click();
  assert.ok(await page.locator(".export-records").getByText(/历史修订/).count());
  await page.getByRole("dialog").getByRole("button",{name:"关闭"}).click();
  await page.evaluate(()=>window.deferFileKind="encode-blueprint");await button("导出").click();
  await page.waitForFunction(()=>!!window.releaseFileTask);
  await button("工程库").click();await button("归档 云杉小屋").click();
  await page.getByRole("checkbox",{name:"查看已归档工程"}).check();
  page.once("dialog",d=>d.accept());await button("永久删除 云杉小屋").click();
  await button("永久删除 云杉小屋").waitFor({state:"detached"});
  await page.evaluate(()=>window.releaseFileTask());
  const remaining=await page.evaluate(id=>new Promise(resolve=>{
    const req=indexedDB.open("archivox-2-exports");
    req.onsuccess=()=>{const read=req.result.transaction("exports").objectStore("exports").index("project").count(id);read.onsuccess=()=>resolve(read.result);};
  }),id);
  assert.equal(remaining,0);
  console.log("Deleting an exporting project removed its journal.");
  console.log("Cancelled import preserved the project; concurrent edit remained absent from first export, present in second; old revision recorded.");
}finally{await browser.close();}
