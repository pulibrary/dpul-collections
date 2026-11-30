// each canvas through the full pipeline twice: snap_turn 0 (today) and 5; appends to search1.jsonl
import { chromium } from "playwright";
import fs from "fs";
const D = process.argv[2], OUT = `${D}/search1.jsonl`;
const jobs = JSON.parse(fs.readFileSync(`${D}/jobs1.json`));
const done = new Set(fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id) : []);
const ctx = await chromium.launchPersistentContext(`${D}/profile`, { args: ["--enable-unsafe-webgpu", "--enable-features=WebGPU", "--use-angle=metal"] });
const p = ctx.pages()[0] || (await ctx.newPage());
p.on("console", (m) => { if (m.type() === "error") console.error("page:", m.text().slice(0, 200)); });
await p.goto("http://localhost:4000/robots.txt");
await p.addScriptTag({ content: fs.readFileSync(`${D}/search.bundle.js`, "utf8") });
for (const job of jobs) {
  if (done.has(job.id)) continue;
  const r = await p.evaluate(async (job) => {
    const slim = (res) => res.parts.map((x) => ({ part: x.part, status: x.status, transform: x.transform, mask: x.mask, hits: x.label_hits, contrast: x.contrast, key_map: x.key_map }));
    const out = {};
    for (const t of [0, 5]) {
      try { out[t] = slim(await window.P.processCanvas({ ...job, snap_turn: t })); } catch (e) { out[t] = { error: String(e) }; }
    }
    return out;
  }, job);
  fs.appendFileSync(OUT, JSON.stringify({ id: job.id, ...r }) + "\n");
  process.stdout.write(".");
}
await ctx.close();
console.log("\ndone");
