// The header: the design system's bl-nav, which folds into a small floating pill once the page
// moves, as the hub did before (and as brightloopapps.com did). Without this script the header is
// the plain bl-nav bar at the top of the page, which scrolls away.
// The pill animates to an exact pixel width (width: auto can't transition everywhere), measured
// from an invisible copy held in the pill state. When the pill is wider than the screen, it drops
// the "Suggest an idea" button (.is-tight). Its highlight slides to the section you're reading,
// and the mark's bright point travels once along the loop over the length of the page.
const nav = document.querySelector<HTMLElement>(".lab-nav");
const bar = nav?.querySelector<HTMLElement>(".lab-nav__bar");

if (nav && bar) {
  const linkRow = bar.querySelector<HTMLElement>(".bl-nav__links")!;
  const glow = bar.querySelector<HTMLElement>(".lab-nav__glow")!;
  const links = [...linkRow.querySelectorAll<HTMLAnchorElement>("li:not(.lab-nav__cta) a")];
  // Each link's section, plus the suggestion box, whose link is the button on the right:
  // reaching it clears the highlight.
  const marks = [
    ...links.map((a) => ({ section: document.querySelector(a.hash), link: a as HTMLAnchorElement | null })),
    { section: document.querySelector("#suggest"), link: null },
  ];
  const loop = bar.querySelector<SVGGeometryElement>(".lab-nav__loop");
  const point = bar.querySelector(".bl-nav__star");
  const loopLength = loop?.getTotalLength?.() ?? 0;

  const ghost = document.createElement("div");
  ghost.className = "lab-nav__ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  ghost.append(bar.cloneNode(true));
  nav.append(ghost);
  const ghostBar = ghost.firstElementChild as HTMLElement;

  let active: HTMLAnchorElement | null = null;
  const placeGlow = () => {
    if (!active) return;
    glow.style.setProperty("--glow-x", `${active.offsetLeft}px`);
    glow.style.setProperty("--glow-w", `${active.offsetWidth}px`);
  };
  const measure = () => {
    // Room for the pill: the header's width less its padding in the pill state.
    const pad = parseFloat(getComputedStyle(ghost).getPropertyValue("--pill-room")) || 0;
    const room = nav.clientWidth - pad;
    nav.classList.remove("is-tight");
    if (ghostBar.getBoundingClientRect().width > room) nav.classList.add("is-tight");
    nav.style.setProperty("--pill-w", `${Math.ceil(ghostBar.getBoundingClientRect().width)}px`);
    placeGlow();
  };

  const update = () => {
    const compact = scrollY > 24;
    if (compact !== nav.classList.contains("is-compact")) {
      nav.classList.toggle("is-compact", compact);
      measure(); // in case fonts or the viewport changed since the last fold
    }
    const max = document.documentElement.scrollHeight - innerHeight;
    const progress = max > 0 ? Math.min(1, Math.max(0, scrollY / max)) : 0;
    if (loop && loopLength && point) {
      const p = loop.getPointAtLength(progress * loopLength);
      point.setAttribute("cx", p.x.toFixed(2));
      point.setAttribute("cy", p.y.toFixed(2));
    }

    // The section whose top has passed 40% of the way down the screen; the last one
    // once the page can't scroll any further.
    const line = innerHeight * 0.4;
    let next: HTMLAnchorElement | null = null;
    for (const m of marks) if (m.section && m.section.getBoundingClientRect().top <= line) next = m.link;
    if (max > 0 && scrollY >= max - 2) next = marks.at(-1)!.link;
    if (next === active) return;
    active = next;
    for (const a of links) (a === active ? a.setAttribute("aria-current", "location") : a.removeAttribute("aria-current"));
    linkRow.classList.toggle("has-active", Boolean(active));
    placeGlow();
  };

  nav.classList.add("is-live"); // fixed to the top from now on (it sat there already, so nothing moves)
  let queued = false;
  addEventListener("scroll", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; update(); });
  }, { passive: true });
  addEventListener("resize", () => { measure(); update(); });
  document.fonts?.ready.then(measure);
  // The project rows and the log arrive after load and move the sections down.
  new ResizeObserver(() => update()).observe(document.body);
  measure();
  update();
  // Only animate after the first state is painted, so a reload halfway down doesn't play the fold.
  requestAnimationFrame(() => requestAnimationFrame(() => nav.classList.add("is-ready")));
}
