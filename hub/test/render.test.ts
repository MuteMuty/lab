import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderPage, projectRows, changelog, shiftLine, roadmapList, day, esc } from "../web/render.ts";

const projects = JSON.parse(readFileSync(new URL("../projects.json", import.meta.url), "utf8"));
const template = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const changes = [
  { repo: "MuteMuty/afterstep", title: "Keep <rows> & dates whole", url: "https://github.com/MuteMuty/afterstep/pull/34", mergedAt: "2026-11-26T02:02:37Z" },
  { repo: "MuteMuty/inkchime", title: "Older", url: "https://github.com/MuteMuty/inkchime/pull/1", mergedAt: "2026-09-30T23:30:00Z" },
];

test("dates are a day and a three-letter month, on Central European Time", () => {
  assert.equal(day("2026-11-26T02:02:37Z"), "26 Nov");
  assert.equal(day("2026-09-30T23:30:00Z"), "1 Oct"); // 01:30 the next day in Ljubljana
  assert.equal(day("2026-09-15T12:00:00Z"), "15 Sep");
});

test("every project gets a row, in projects.json order, alternating sides, with both links counted as opens", () => {
  const html = projectRows(projects);
  const names = [...html.matchAll(/<li class="card" data-project="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(names, projects.map((p: { name: string }) => p.name));
  assert.equal(html.match(/bl-feature--flip/g)?.length ?? 0, Math.floor(projects.length / 2));
  for (const p of projects) assert.equal(html.split(`data-open="${p.name}"`).length - 1, 2, p.name);
  assert.match(html, />Try Sayfold</);
});

test("text is escaped", () => {
  assert.equal(esc(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  assert.match(changelog(changes), /Keep &lt;rows&gt; &amp; dates whole/);
  assert.equal(shiftLine(changes), "Last night shift: 26 Nov, shipped “Keep &lt;rows&gt; &amp; dates whole”");
});

test("empty data reads as one line", () => {
  assert.match(changelog([]), /class="empty"/);
  assert.match(roadmapList([]), /Nothing queued/);
  assert.equal(shiftLine([]), "The night shift starts at 02:00 Central European Time");
});

test("the template has each slot once, and the page fills them all", () => {
  const html = renderPage(template, { projects, changes, roadmap: [{ number: 1, title: "An idea", url: "https://github.com/MuteMuty/lab/issues/1", fromVisitor: true }] });
  assert.doesNotMatch(html, /<!-- hub:/);
  assert.match(html, /<ul class="projects" id="projects">\s*<li class="card"/);
  assert.match(html, /<option value="afterstep">Afterstep<\/option>/);
  assert.match(html, /Suggested by a visitor/);
  assert.throws(() => renderPage("<p></p>", { projects, changes: [], roadmap: [] }), /hub:shift/);
});

test("meta and share descriptions cover tools as well as games", () => {
  const meta = template.match(/<meta name="description" content="([^"]+)"/)?.[1] ?? "";
  const og = template.match(/<meta property="og:description" content="([^"]+)"/)?.[1] ?? "";
  for (const [label, text] of [["meta", meta], ["og", og]] as const) {
    assert.match(text, /\bgames\b/i, `${label} description mentions games`);
    assert.match(text, /\btools\b/i, `${label} description mentions tools`);
    assert.ok(text.length <= 160, `${label} description is ${text.length} chars (max 160)`);
  }
});
