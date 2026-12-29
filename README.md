# crainframe

A frontend that sits on top of an existing Paperclip: the agents as an org
chart that lights up as they work, what is waiting on you as cards, what the
agents wrote as artifacts, and a chat with any agent.

Paperclip is the source of truth. crainframe stores nothing: every card,
conversation, pin and artifact is a Paperclip ticket, comment or document. It
needs a URL and a board API key, and nothing installed on the Paperclip side.

## Point it at a Paperclip

```bash
docker build -t crainframe .
docker run -p 8794:8794 \
  -e PAPERCLIP_API_URL=https://paperclip.example.com \
  -e PAPERCLIP_API_KEY=<board key> \
  crainframe                    # http://localhost:8794
```

That is a complete setup. Everything else is read from the instance:

| What | Where it comes from |
| --- | --- |
| Company | The one the key can see. With several, set `PAPERCLIP_COMPANY_ID` or `PAPERCLIP_COMPANY_SLUG` (the issue prefix); startup lists them if it cannot choose. |
| Org chart | Each agent's `reportsTo`. Several roots, or none, are fine. |
| Lead agent (the bubble, the centre of the galaxy) | The agent with role `ceo`, else the top of the chart. |
| Your name | The account the key belongs to. |
| Routine tickets (hidden) | Paperclip's own marker, `originKind: routine_execution`. |
| Cards | Open tickets that are `in_review`, assigned to a person, or `blocked` (shown as Stalled). |
| Card filters | **Review** (`in_review`), **Yours** (assigned to a person), **To do** (the rest), plus a filter by agent built from the cards on screen. |
| Agents' looks | A placeholder robot per agent, each in its own colour, animated when idle and when at work. |

Add `CRAINFRAME_READONLY=1` to look without being able to write anything.

## Profiles: making it yours

A profile is a directory holding what Paperclip cannot say about an instance.
Point `CRAINFRAME_PROFILE_DIR` at one (`profiles/example` ships in the image
as a starting point; mount your own with `-v /path/to/profile:/profile:ro` and
`CRAINFRAME_PROFILE_DIR=/profile`).

```
profile.json            everything below; every key optional
icons/<agent>.png       an agent's picture (png, jpg, webp, svg, gif)
rigs/rigs.json          optional animated puppets
rigs/rigs.css           their clip paths and keyframes, with the sheets beside it
```

**Replacing a placeholder** takes no config: drop `icons/release-manager.png`
in the profile and the agent named "Release Manager" wears it. A file is
matched to an agent by its url key, its name in lowercase with hyphens, or
its id.

`profile.json`:

```jsonc
{
  "owner": "Sam",                       // greeting; default: the key's account
  "chief": "release-manager",           // who the bubble talks to; default: ceo
  "avatars": "paperclip",               // use Paperclip's own avatars where there is no picture
  "agents": {
    "release-manager": { "icon": "rocket.svg", "color": "#8fdcff", "order": 1 },
    "triage":          { "rig": "triage" }           // a puppet from rigs/
  },
  "ignoreTitles": ["^nightly sync$"],   // more housekeeping tickets, by title (regex)
  "ignoreDocumentKeys": ["scratch"],    // documents that are not artifacts
  "ignoreDocumentPrefixes": ["tmp-"],
  "kinds": [                            // card kinds, in filter order; first match wins
    { "key": "approve", "label": "Approve", "match": { "status": "in_review" } },
    { "key": "launch", "label": "Launches", "flow": "calendar", "match": { "label": "^launch$" } },
    { "key": "todo", "label": "To do" } // no match: the catch-all, keep it last
  ]
}
```

A kind's `match` may test `status` (one or a list), `assignee` (regex on the
agent's name), `title` (regex), `label` (regex on label names; API reads
only), `user` (assigned to a person), `origin`, `key` (regex on the ticket's
`Key:` line), and `message`. A `match` may also be a list of such rules; the
kind matches when any one does. Its `flow` is
how the card is answered: `task` (answer the agent's ask, leave a note, tick
it off), `calendar` (a task plus an .ics download of its deadline), or
`reply` (see Messages). `icon` (`reply`, `needs`, `cal`, `doc`) and `tone`
(hex) are optional. A bad profile stops startup with a message naming the
rule.

### Messages (optional)

`"messages": true` turns on a contract between the page and an agent that
files one ticket per conversation that needs a reply (Channel / Thread /
Contact lines in the description, the suggested reply in a `reply-draft`
document), and a relay that sends (`RELAY_URL`, `RELAY_TOKEN`). A reply leaves
only through the relay, only on a click in the browser: relay first, then one
PATCH that closes the ticket with the sent text. A failed send writes nothing.
Email is draft-only. Without the flag no ticket is read as a message and no
relay is contacted.

A ticket of another kind can carry the same lines: a plan someone raised in a
group chat, say, that a profile makes a `calendar` card by listing that kind
before the reply one. Its card shows the live thread beside the agent's
proposal, a reply can go out from it, and accepting can send a line first
("Accept and tell …": the message, then the yes, and nothing is accepted if
the send fails). A send from such a card leaves a comment and the ticket
stays open, because its own action still is.

## Run from source

Ports: **8794** (server, and the whole app in the container), **5180** (Vite,
dev only).

```bash
npm install
cp .env.example .env            # PAPERCLIP_API_URL and PAPERCLIP_API_KEY
npm run dev                     # http://localhost:5180, hot reload
docker compose up --build       # the image, http://localhost:8794
```

Secrets go in `.env.local` (gitignored, read after `.env`). To open the dev
page from another device, name its host in `DEV_ALLOWED_HOSTS`.

Checks: `npm run typecheck`, `npm test`, `npm run build`.

## How it talks to Paperclip

- `server/paperclip.ts` is the only door (`Transport`): REST with the board
  key. `PAPERCLIP_PG_URL` optionally moves reads to a read-only Postgres role
  (faster lists on a large instance); it needs `agents.reports_to`,
  `agents.capabilities`, and `documents` joined to `issue_documents` and
  `issues`.
- **Live feed.** Paperclip's events WebSocket refuses a board key, so
  `server/live.ts` polls `GET /companies/:id/activity` and `/live-runs` every
  `LIVE_INTERVAL_MS` (default 4 s) while a page is open and pushes new events
  over SSE at `GET /api/live`. An event names a ticket and what kind of thing
  happened; it never carries comment text.
- **Artifacts.** Issue documents the agents wrote, newest first, minus
  housekeeping keys.
- **Pins.** A `crainframe-pins` document on a cancelled ticket titled
  `crainframe settings`, created on the first pin. This is the one thing
  crainframe adds to an instance.
- **Auth.** None of its own: anyone who can reach it acts with the board
  key. Run it on a private network or behind an authenticating proxy. With a
  proxy that is the only way in, `ALLOWED_EMAILS` pins who may use it, by the
  email the proxy forwards (`AUTH_EMAIL_HEADER`, default `X-Forwarded-Email`).

## Keeping a profile private

A profile names your agents and your routines, so it usually should not live
in a public fork. Keep it in its own directory or repository and either mount
it, or build a two-line image on top of this one:

```dockerfile
FROM ghcr.io/<owner>/crainframe:<sha>
COPY profile /profile
ENV CRAINFRAME_PROFILE_DIR=/profile
```

## License

MIT. See `LICENSE`.
