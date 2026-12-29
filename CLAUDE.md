# CLAUDE.md

crainframe is a Paperclip frontend (Hono + Node server, Preact + Vite page,
TypeScript). Read `README.md` first: it has the run commands, ports
(8794 server, 5180 Vite), the profile format and how the app talks to
Paperclip.

## Rules

- **This repo is public.** No real names, hosts, emails, phone numbers,
  account or company ids, ticket text, or anything else from a real Paperclip
  goes in code, comments, tests, fixtures or commit messages. Sample data is
  made up (`ACME-12`, `example.com`, `+15550100`).
- **It must run on any Paperclip with only a URL and a key.** Nothing about
  one instance (agent names, ticket titles, card kinds, pictures, a person's
  name) goes in `server/`, `shared/` or `web/`. It is read from Paperclip, or
  it belongs in a profile, and real profiles live outside this repo.
  `test/profile.test.ts` covers the no-profile case; keep it passing.
- **Paperclip is the source of truth; the app stores nothing.** No database,
  no local state beyond the browser's `localStorage` for the bubble's draft.
- **One door to Paperclip:** the `Transport` in `server/paperclip.ts`. Routes
  never call `fetch` or SQL themselves.
- **Interpretation lives in `server/shape.ts`** (what is a card, which kind,
  what an activity row means), configured once from the profile
  (`configureShape`). The page draws what the board says: kinds, looks, the
  lead agent and the owner's name all arrive in `Board`.
- **Sending goes through the relay and nowhere else,** only on a browser
  click, and only on a profile with `"messages": true`: relay first, then one
  PATCH. A failed send writes nothing. Email is draft-only. Nothing in
  Paperclip, and no agent, gets a send path or the relay token.
- **Logs never carry** comment or message text, thread keys, contacts or
  identity headers. Live events carry ticket titles only.
- **`/profile/*` serves only `icons/` and `rigs/`** from the profile
  directory, by file type. `profile.json` is never served.
- **`CRAINFRAME_READONLY=1` must keep refusing every non-GET under `/api`**
  (`test/readonly.test.ts`).

## Layout

- `server/index.ts` routes; `live.ts` the activity poller behind `/api/live`;
  `settings.ts` pins; `messages.ts` + `relay.ts` the optional reply path.
- `server/profile.ts` loads and validates a profile; `server/config.ts`
  `resolveCompany` finds the company when none is named.
- `shared/types.ts` is the contract between server and page.
- `web/src/app.tsx` shell, routing, live player, the lead agent's bubble;
  `floor.tsx` org chart, feed, cards, artifacts; `dialogs.tsx` the three
  pop-ups; `home.tsx` the galaxy; `logic.ts` chart layout and helpers (tested).
- An agent is drawn by `Robot` in `ui.tsx`: the profile's rig, else its
  picture, else the placeholder robot (`.pb-*` in `styles.css`).
- `profiles/example` is a made-up profile used by the tests and the README;
  `test/setup-profile.ts` is the one the feature suites run under.

## Style

Dark ground, translucent panes over an aurora, a sidebar rail, one centred
pop-up that blurs the page, accent blue. Every animation has a
`prefers-reduced-motion` fallback.

## Checks

`npm run typecheck && npm test && npm run build` before any change is done;
for anything visible, look at it in a browser in both modes (no profile, and
a profile with rigs).
