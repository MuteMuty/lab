// The hub's content as HTML, written into public/index.html at build time (scripts/prerender.ts), so the
// projects, the night log and what's coming up are on the page before any script runs: nothing moves when
// app.js starts, and everything reads with JavaScript off. app.js only adds the like counts in place.
import { cta } from "./projects.ts";

export type Project = { name: string; title: string; url: string; repo: string; preview: string; tagline: string; action?: string; tech?: string[]; launched?: string };
export type Change = { repo: string; title: string; url: string; mergedAt: string };
export type RoadmapItem = { number: number; title: string; url: string; fromVisitor: boolean };

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]!);

// "8 Dec": the day and a three-letter month (GUIDELINES §5), on the lab's clock (Central European Time).
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function day(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Ljubljana", day: "numeric", month: "numeric" }).formatToParts(new Date(iso));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return `${get("day")} ${MONTHS[get("month") - 1]}`;
}

// Each project is a feature row (bl-feature): name, one-liner, tech and its two links beside its framed
// preview (bl-shot). Every second row has its picture first (bl-feature--flip). Both links to a project
// (its preview and its Play or Try button) carry data-open, so app.js counts either as opening it.
export function projectRows(projects: Project[]): string {
  return projects.map((p, i) => `
          <li class="card" data-project="${esc(p.name)}">
            <article class="bl-section" aria-labelledby="p-${esc(p.name)}" data-app="lab">
              <div class="bl-wrap bl-feature${i % 2 === 1 ? " bl-feature--flip" : ""}">
                <div class="bl-feature__copy">
                  <div class="head"><h3 class="bl-title" id="p-${esc(p.name)}">${esc(p.title)}</h3></div>
                  <p class="bl-lead">${esc(p.tagline)}</p>
                  <p class="tech">${esc((p.tech ?? []).join(", "))}</p>
                  <p class="actions"><a class="bl-button" href="${esc(p.url)}" data-open="${esc(p.name)}">${esc(cta(p))}</a> <a class="bl-link" href="https://github.com/${esc(p.repo)}">Source</a></p>
                </div>
                <div class="bl-feature__media">
                  <a href="${esc(p.url)}" tabindex="-1" aria-hidden="true" data-open="${esc(p.name)}"><figure class="bl-shot"><img src="${esc(p.preview)}" alt="" aria-hidden="true" loading="${i === 0 ? "eager" : "lazy"}" width="960" height="600" /></figure></a>
                </div>
              </div>
            </article>
          </li>`).join("") + "\n        ";
}

// Label and value rows (bl-facts), or one line when there's nothing.
const facts = (rows: string[][], variant = "") =>
  `<dl class="bl-facts${variant}">${rows.map(([dt, ...dd]) => `<div><dt>${dt}</dt><dd>${dd.join("")}</dd></div>`).join("")}</dl>`;
const empty = (text: string) => `<p class="empty">${esc(text)}</p>`;

export function changelog(changes: Change[]): string {
  if (!changes.length) return empty("The first night shift hasn't shipped anything yet. Check back tomorrow morning.");
  return facts(changes.slice(0, 12).map((c) => [
    `<time datetime="${esc(c.mergedAt)}">${esc(day(c.mergedAt))}</time>`,
    `<a href="${esc(c.url)}">${esc(c.title)}</a> <span class="proj">${esc(c.repo.split("/")[1] ?? c.repo)}</span>`,
  ]), " bl-facts--log");
}

export function shiftLine(changes: Change[]): string {
  const last = changes[0];
  return last ? `Last night shift: ${esc(day(last.mergedAt))}, shipped “${esc(last.title)}”` : "The night shift starts at 02:00 Central European Time";
}

export function roadmapList(roadmap: RoadmapItem[]): string {
  return roadmap.length
    ? facts(roadmap.slice(0, 8).map((i) => [`<a href="${esc(i.url)}">${esc(i.title)}</a>`, i.fromVisitor ? "Suggested by a visitor" : "On the list"]))
    : empty("Nothing queued. Suggest something below.");
}

export const projectOptions = (projects: Project[]) => projects.map((p) => `<option value="${esc(p.name)}">${esc(p.title)}</option>`).join("");

/** The page: each <!-- hub:… --> slot in the template filled. Throws if the template lacks one. */
export function renderPage(template: string, data: { projects: Project[]; changes: Change[]; roadmap: RoadmapItem[] }): string {
  const slots: Record<string, string> = {
    shift: shiftLine(data.changes),
    projects: projectRows(data.projects),
    changelog: changelog(data.changes),
    roadmap: roadmapList(data.roadmap),
    options: projectOptions(data.projects),
  };
  let html = template;
  for (const [name, value] of Object.entries(slots)) {
    const slot = `<!-- hub:${name} -->`;
    if (html.split(slot).length !== 2) throw new Error(`template: expected exactly one ${slot}`);
    html = html.replace(slot, () => value);
  }
  return html;
}
