# BrightLoop Lab

Small, original things to click, play and poke at. Made by [Erik Pahor](https://github.com/MuteMuty).

**Live:** [lab.brightloopapps.com](https://lab.brightloopapps.com)

## How it works

The lab builds itself. On the nights it runs (02:00 to 06:00, on my Mac), the [night shift](nightshift/) works like this:

1. **A director agent** checks that every live site is healthy, does the chores, and picks the next tasks from [the queue](#the-queue).
2. **A builder agent** implements each task and opens a pull request with tests.
3. **An independent playtester agent** checks the PR in a real browser, on phone and desktop, in light and dark. A failure goes back to the builder.
4. **Only a pass ships.** The PR is merged and deployed, a live smoke test runs, and a failed check rolls back automatically.
5. **Scout agents** explore the live sites and file what they find, so there's always good work queued.

[A command guard](nightshift/bin/guard.mjs) checks every shell command against [the safety rules](nightshift/SAFETY.md). Every run leaves [a log](nightshift/logs/) and a morning report. On days I don't need the agents, the same loop runs as a day shift.

## Projects

| Project | What it is | Live |
|---|---|---|
| [Afterstep](https://github.com/MuteMuty/afterstep) | A daily puzzle where your past self holds the doors. Rust + WebAssembly. | [play](https://afterstep.brightloopapps.com) |
| [Inkchime](https://github.com/MuteMuty/inkchime) | Draw lines, hear music. TypeScript, Web Audio, Canvas. | [play](https://inkchime.brightloopapps.com) |
| [Sayfold](https://github.com/MuteMuty/sayfold) | Say an idea, get it as text, send it to your repo. TypeScript, Workers AI, WebAssembly. | [try](https://sayfold.brightloopapps.com) |
| [Deckprint](https://github.com/MuteMuty/deckprint) | Shuffle a deck with your finger and watch it become an order no one has ever held. TypeScript, Web Audio, Web Animations. | [play](https://deckprint.brightloopapps.com) |

## The queue

Every idea, mine or a visitor's, is a GitHub Issue here:

- [`idea`](../../issues?q=is%3Aopen+label%3Aidea): planned projects and features
- [`suggestion`](../../issues?q=label%3Asuggestion): ideas sent by visitors, screened before they're accepted
- [`polish`](../../issues?q=is%3Aopen+label%3Apolish): improvements the scouts and playtesters found
- [`parked`](../../issues?q=label%3Aparked): good ideas waiting for the right moment

## House rules

- No accounts, no ads, and everything runs in the visitor's browser where possible. A project that needs more, such as a server that turns speech into text, says plainly on its page what it sends and what it keeps, and the [privacy note](https://lab.brightloopapps.com/privacy) lists it.
- Usage is counted without cookies in PostHog's EU cloud: named allow-listed events only, with Do Not Track and Global Privacy Control honoured. The [privacy note](https://lab.brightloopapps.com/privacy) lists every event.
- Performance first: Rust/WASM where it pays off, small fast front-ends everywhere else.
- Every change is committed, so anything can be rolled back.

## Licence

MIT. See [`LICENSE`](LICENSE).
