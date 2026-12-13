import { createRequire } from "node:module";
import { readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { decodeProjectFile } from "../../packages/project-file/src/index.ts";
import { decodeBlueprint } from "../../packages/schematic/src/exchange.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || "playwright");
const [folder,out,roof]=process.argv.slice(2);if(!roof)throw new Error("Pass fixture directory, output directory and roof .voxelproj.");
await mkdir(out,{recursive:true});
const filenames=["sponge-v1-reference.schem","worldedit-v2.schem","java1201-plains-butcher-shop.nbt","litemapy-multi-region.litematic","mcedit-alpha-reference.schematic","genmc-official.json"];
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:["--enable-unsafe-swiftshader"]});
try {
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];page.on("pageerror",e=>errors.push(e.message));
  await page.goto(process.env.STUDIO_URL||"http://127.0.0.1:4175/");
  const saved=()=>page.locator(".save-status").filter({hasText:"已存于本机"}).waitFor();
  const button=n=>page.getByRole("button",{name:n,exact:true});
  async function open(file,confirmation){
    await saved();await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles(file);
    await button(confirmation).click();await page.locator("dialog").waitFor({state:"hidden"});await saved();
  }
  async function exportFile(format,filename){
    await button("更多导出选项").click();
    const download=page.waitForEvent("download");
    await page.getByRole("dialog").getByRole("button",{name:new RegExp("\\(\\."+format+"\\)")}).click();
    const result=await download;
    await result.saveAs(join(out,filename));await saved();return new Uint8Array(await readFile(join(out,filename)));
  }
  for(const file of filenames){
    const kind=file.split(".").pop(),src=new Uint8Array(await readFile(join(folder,file)));
    const expected=await decodeBlueprint(kind,src);await open(join(folder,file),"作为新工程打开");
    const copy=decodeProjectFile(await exportFile("voxelproj",file+".voxelproj"));
    assert.deepEqual(SceneHistory.fromSnapshot(copy.snapshot).blocks(),new SceneHistory(expected.blocks).blocks());
    if(kind!=="json"){assert.deepEqual(copy.source,src);assert.equal(copy.sourceFormat ?? "schem",kind);}
    else {
      assert.equal(copy.sourceFormat ?? "schem","schem");
      const canonical=await decodeBlueprint("schem",copy.source);
      assert.equal(canonical.sourceSpongeVersion,3);
      assert.deepEqual(canonical.size,expected.size);
      assert.deepEqual(new SceneHistory(canonical.blocks).blocks(),new SceneHistory(expected.blocks).blocks());
    }
    if(expected.parts?.length)assert.deepEqual(SceneHistory.fromSnapshot(copy.snapshot).parts(),expected.parts);
    await page.reload();await saved();
    const schem=await decodeBlueprint("schem",await exportFile("schem",file+".schem"));
    assert.deepEqual(new SceneHistory(schem.blocks).blocks(),new SceneHistory(expected.blocks).blocks());
    console.log("reopened import and verified geometry/state",file,expected.blocks.length);
  }
  await open(roof,"作为独立副本打开");
  const originalId=await page.evaluate(()=>localStorage.getItem("voxel:last-project"));
  await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles(join(folder,"genmc-official.json"));
  await button("加入当前工程素材库").click();await saved();
  assert.equal(await page.evaluate(()=>localStorage.getItem("voxel:last-project")),originalId);
  const withAsset=decodeProjectFile(await exportFile("voxelproj","asset-source.voxelproj"));
  assert.ok(withAsset.assets.some(asset=>asset.title==="Studio interoperability sample" && asset.blocks.length===2));
  for(const kind of ["nbt","blueprint","litematic","mcfunction","mcstructure","mcpack","json"]) {
    const bytes=await exportFile(kind,"roof."+kind);assert.ok(bytes.length>32);
    if(["nbt","json","litematic"].includes(kind)){const doc=await decodeBlueprint(kind,bytes);assert.equal(doc.blocks.length,306);}
    console.log("exported",kind,bytes.length);
  }
  await button("双坡屋顶").click();await button("材料").click();
  await page.getByText("备料与工时").click();
  const rows=page.locator(".material-section li");assert.equal(await rows.count(),3);
  await rows.first().getByRole("checkbox").click();await saved();assert.ok(await rows.first().getByRole("checkbox").isChecked());
  const csv=page.waitForEvent("download");await button("导出材料 CSV").click();
  const file=await csv;await file.saveAs(join(out,"roof.csv"));
  const text=await readFile(join(out,"roof.csv"),"utf8");assert.match(text,/"minecraft:spruce_stairs".*?"109","109","0"/);
  const copy=decodeProjectFile(await exportFile("voxelproj","supplies.voxelproj"));assert.equal(copy.inspection.supplies["minecraft:spruce_stairs"],109);
  await open(join(out,"supplies.voxelproj"),"作为独立副本打开");await button("双坡屋顶").click();await button("材料").click();assert.ok(await rows.first().getByRole("checkbox").isChecked());
  assert.deepEqual(errors,[]);console.log("scoped CSV and portable collection checklist verified");
}finally{await browser.close();}
