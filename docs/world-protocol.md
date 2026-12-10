# World protocol

How a client talks to `world`, the realtime service: connecting, moving,
drawing everybody else, and what to do when the socket closes.

The message shapes are not in this document. They live in
[`apps/world/protocol.schema.json`](../apps/world/protocol.schema.json),
generated from the server's code, with a description on every message and
field. Every world instance also serves the one it is running, at
`GET /schema.json`, with no sign-in needed. Generate your types from it
rather than writing them by hand, against whichever environment you build
for:

```sh
curl -s https://ws.dev.campusbyrise.com/schema.json \
  | npx json-schema-to-typescript -o world-protocol.d.ts
```

That emits every type a client needs, with no extra options: the messages
each way (`ClientMessage`, `ServerMessage`) and the close codes and reasons
(`CloseCode`, `CloseReason`). The schema's root is a catalogue of those four,
never a frame itself. A test runs this same generator on the schema.

Each environment serves the protocol of the code deployed there, so one that
is behind another describes the older protocol.

The same instance documents the protocol the way campus-api documents its
routes: a page at `GET /docs`, and behind it the document at `GET /docs-json`.
The document is [AsyncAPI](https://www.asyncapi.com). It holds the same
message shapes and adds what a plain schema cannot say: the socket's address,
how to get in, and which messages a client sends and which it is sent. Read
the page to browse the protocol; give `/docs-json` to anything that reads
AsyncAPI, such as Postman, which can import it and build a WebSocket
collection from it. For generating types, `/schema.json` is the simpler
input.

That gives `ClientMessage`, `ServerMessage`, one type per message
(`MoveMessage`, `MovedMessage`, `MoveResultMessage`, …), and `Player`,
`Avatar`, `Direction`, `MoveOutcome` and `Status`. This document covers what the schema cannot:
the order things happen in, and what the client is expected to do about them.

## Connecting

Open a WebSocket to `/socket?cohortId=<uuid>` on the world service. Every
frame, both ways, is one JSON object with a `type`.

- **Name the cohort you are entering.** `cohortId` is required and there is no
  default: somebody may belong to several, and world will not pick for them.
  Take it from the one the person chose in the picker — `/v1/auth/me` lists
  every cohort they may enter. Leaving it off is refused with `no_cohort`, and
  a cohort they hold no live membership in with `not_a_member`. Admins are the
  exception: their role alone admits them to any cohort, as it does at
  campus-api's sign-in gate.
- **Authentication is the session cookie.** The browser sends
  `campus_session` on the upgrade by itself; the page does nothing. Only a
  `full_access` session gets in — somebody still in onboarding is refused.
- **The page's origin must be in world's `CORS_ORIGINS`.** A WebSocket is not
  covered by CORS, so world checks `Origin` itself and refuses anything not on
  its list.
- **Not a browser?** Send `Authorization: Bearer <token>` and no cookie.
- **Entering to look, not to stand.** Add `enter=ifFree` to stand for the
  account only when nobody does; otherwise you watch. See
  [Watching](#watching). Leaving it off, or `enter=take`, takes the avatar as
  every client always has.
- **Say which app you are.** The mobile app adds `client=mobile`; leaving it
  off means `web`. It is only counted in product analytics and changes nothing
  about the socket.

> **World on its own hostname.** Browsers cannot put an `Authorization`
> header on a WebSocket, so the cookie is the only way in, and by default it
> only goes back to the host that set it. Locally that is fine: cookies ignore
> ports, and both services are `localhost`. Deployed, set campus-api's
> `AUTH_COOKIE_DOMAIN` to the parent domain (`campus.example` for a web app on
> `campus.example` and world on `world.campus.example`); the access cookie is
> then sent to world too. The refresh cookie never is.

### What arrives first

```mermaid
sequenceDiagram
    participant C as Client
    participant W as world
    C->>W: upgrade /socket?cohortId=… (cookie)
    alt let in
        W-->>C: welcome
        W-->>C: snapshot
        Note over C,W: then moves, joins and leaves, for as long as the socket lives
    else refused
        W-->>C: error UNAUTHORIZED (message = reason)
        W--xC: close 1008
    end
```

- **`welcome`** carries your `userId`, your own `spriteKey` and
  `displayName`, and the timings to play by: `stepMs` (walking speed),
  `tickMs` (how often others' moves arrive), `heartbeatSeconds`, and
  `awayAfterSeconds` (how long before an idle person shows as away; see
  [Status](#status)).
- **`snapshot`** carries which map this is, every player in your cohort
  on it, you included, each with their sprite, name and status, and what
  each space is called. Draw from it; everything after is a change to it.

You can send as soon as the socket opens. Frames sent while the server is
still checking the session are held, not lost, and answered in order.

## The map

Positions are **tiles**, never pixels: `x` is the column from 0 at the left,
`y` the row from 0 at the top, so `up` is `y - 1`. The tile's pixel size is
entirely the client's — multiply by it to draw. The server never sees it.

The map is the one published from the Studio, loaded once when the server
starts. `snapshot.map` says which:

```json
{ "id": "campus", "version": "…", "width": 60, "height": 40 }
```

Load **that version**, with `fetchWorldMapManifest({ mapId: id, version })`
from `campus-world-map`, not the current one. Until the server says otherwise,
that is the map it enforces: loading another one would make your steps disagree
with it.

When an admin publishes a new version while you are connected, everybody gets
a `mapChanged` with the same four fields:

```json
{
  "type": "mapChanged",
  "map": { "id": "campus", "version": "…", "width": 60, "height": 40 }
}
```

Stop using the old map, load `map.version`, and replace the tilemap and
everything you derive from it. It arrives before the server sends any corrected
positions for that reload. A connection made afterwards gets the new map in its
`snapshot` instead, so both paths reach the same state.

**If a wall appears under you.** After a reload the server checks every
connected player. Anybody standing on a tile that is now a wall is moved to the
nearest walkable tile. You are told with `positionCorrected`
(`{ "type": "positionCorrected", "player": {…} }`): snap to it. The rest of your
cohort sees the same move in `moved`. If the move puts you in another space, a
`spaceChanged` follows as usual, with the calls and presence that go with it.
A player whose tile and space did not change receives neither.

A tile is a wall when a collision shape covers its middle: `blocked(layout,
tile)` from the same package gives the answer the server uses, so predict with
it. The map's edge blocks too. `width` and `height` are in tiles.

One map for now, the one people enter the campus on. Portals are read from
it by the client but mean nothing to the server yet.

**Spaces have doors.** Most spaces admit anybody in the campus unless the
people inside have locked them (see [Locks](#locks)). A _designated_ space
admits only the people its list names (an admin keeps the list in
campus-api). Entering through a room link while its event runs (campus-api's
`POST /v1/room-links/{code}/enter`) lets you into that link's space, locked or
designated, until the event ends. A step into a space you may not enter is answered `refused`,
like a wall you cannot see. The corridors and grounds (every tile
in no drawn space) are always open. Only the step _into_ a space is asked
about: somebody already inside stays until they step out, whatever changes
meanwhile. You cannot predict a refusal, so draw the step and let the
`moveResult` correct it. If your saved place is in a space you may no longer
enter, you arrive at the spawn.

**Spaces can have a capacity.** A space with one holds at most that many
people; a step into it once it is full is answered `full`, even for an
admin or somebody let in by a yes to `requestEntry`. A space you may not
enter at all is `refused`, full or not. No capacity means no limit, which is
how every space starts. Lowering a space's capacity moves nobody already
inside: it is only asked about on the way in, like the rest of the door. A
saved place in a space that has filled up since sends you to the spawn, but
your own place never counts against you, so reopening the app while you
stand inside keeps you there. The count is per world server, which is all of
it while world runs as one replica.

In local development only, a server with no published map to load (none
configured, none published, or Sanity out of reach) runs on a placeholder
instead: `id` and `version` are both `"placeholder"`, there is nothing to
load, and only the edge of `width` × `height` blocks.

Two people can stand on the same tile. Nobody blocks anybody.

## Moving yourself

The client says which way, never where to. The server decides every position.

1. **Move at once, then tell the server.** On a key press, draw the step
   straight away and send `{ "type": "move", "direction": "right", "seq": 12 }`.
   `seq` is your own counter; increase it by one per move.
2. **Pace to `stepMs`.** Animate each step over `welcome.stepMs`, and while a
   key is held send the next move when the previous animation ends. Faster
   than that and the server answers `too_fast`. It allows a short burst — a
   few steps delayed by the network and delivered together — but not a
   sustained run.
3. **Every admitted move is answered with a `moveResult`**, in the order sent,
   carrying your `seq` and where the server has you:

   | `outcome`  | Meaning                                                  | What to draw                                         |
   | ---------- | -------------------------------------------------------- | ---------------------------------------------------- |
   | `moved`    | One tile, as you predicted                               | Nothing changes                                      |
   | `blocked`  | Not walkable; you turn to face it without moving         | Snap back, facing the new way                        |
   | `refused`  | Floor, in a space you may not enter; you turn to face it | Snap back, facing the new way                        |
   | `full`     | Floor, in a space at capacity; you turn to face it       | Snap back, facing the new way; say the space is full |
   | `too_fast` | Over walking speed; nothing happened, not even the turn  | Snap back                                            |

4. **Correct against the server, then replay what it has not answered yet.**
   By the time a `moveResult` arrives you may have predicted further steps.
   Throwing those away would jerk the avatar backwards; keeping the prediction
   and ignoring the answer would let the two drift apart. So:

   ```ts
   // `pending`: moves sent and not yet answered, oldest first.
   function onMoveResult(result: MoveResultMessage) {
     pending = pending.filter((move) => move.seq > result.seq);
     me = result.player;
     for (const move of pending) {
       me = predictStep(me, move.direction); // your own step, edge check included
     }
   }
   ```

   When every prediction was right — nearly always — this changes nothing on
   screen.

### Going to somebody

A "go to" button beside somebody's name has the server walk you to them.
Send `{ "type": "goTo", "userId": "…" }`. Busy or not, anybody in your
cohort connected to the same world server can be walked to. World runs as one
server today, so that is everybody online; once it runs as several, somebody
connected to another ends the walk with `elsewhere`.

- **It walks, a step per `stepMs`,** through the same doors as your own
  steps: walls, locks, designated spaces and removals all hold. Everybody
  else sees an ordinary walk in `moved`, with a `spaceChanged` at each
  crossing, and your call changes as you go.
- **Each step it takes is a `walking`** (`{ "type": "walking", "userId":
"…", "toSpaceKey": null, "toTile": null, "player": {…} }`), only to you: you are never in your own `moved`, so
  this is where you are. Draw it as you would a `moveResult` you did not
  predict. Mobile, which draws no map, can ignore the position.
- **It ends with one `walkEnded`** (`{ "type": "walkEnded", "userId": "…",
"toSpaceKey": null, "toTile": null, "reason": "…", "player": {…},
"spaceKey": "…" | null, "mayAsk": false }`),
  saying where you stopped and why:

  | `reason`         | Meaning                                                                                                                                                       | What to do                                                          |
  | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
  | `arrived`        | You stand next to them, in their space, never on their tile; for a space or a tile, see below                                                                 | Nothing                                                             |
  | `stopped`        | You sent `stopWalking` or a `move`                                                                                                                            | Nothing                                                             |
  | `refused`        | A space closed to you is in the way, theirs or another; you stopped beside the first one (`spaceKey`)                                                         | When `mayAsk`, offer to ask to enter: `requestEntry` for `spaceKey` |
  | `full`           | A space at capacity is in the way, theirs or another; you stopped beside the first one (`spaceKey`). `mayAsk` is `false`                                      | Say the space is full                                               |
  | `gone`           | They left, or were not here                                                                                                                                   | Say so                                                              |
  | `elsewhere`      | They are online, but connected to another world server, which a walk cannot reach                                                                             | Say they cannot be reached right now                                |
  | `no_way`         | No path reaches a tile beside them in their space: walls, a space with no room beside them, or a chase that ran past the step limit, the map's width × height | Say so                                                              |
  | `moved_by_staff` | Staff removed you from a space mid-walk                                                                                                                       | The `staffAction` says the rest                                     |

- **It follows them.** If they move, the way is found again before the next
  step.
- **Stopping.** `{ "type": "stopWalking" }` ends it; so does any `move`,
  which is then taken as usual. A second `goTo` replaces the first, which
  ends with `stopped`. Closing
  the socket ends it with no `walkEnded`, so a walk on mobile lasts as long
  as the app keeps its socket.
- Asking to walk to yourself is an `error` with code `NOT_ALLOWED`.

### Going to a space or a tile

The same walk, to a place instead of a person: a room link's page sends
`goToSpace` once it knows the space, and a tap on the map can send
`goToTile`.

- **`{ "type": "goToSpace", "spaceKey": "…" }`** walks you into a drawn
  space, to the free tile nearest its middle, or its middle when every tile
  is taken. A key not drawn on this map, or `_default`, is an `error` with
  `NOT_ALLOWED`: the corridors take `goToTile`.
- **`{ "type": "goToTile", "x": 0, "y": 0 }`** walks you onto that tile. A
  tile off the map or in a wall is an `error` with `NOT_ALLOWED`.
- **`walking` and `walkEnded` say what the walk is to**: exactly one of
  `userId`, `toSpaceKey` and `toTile` is set, the others `null`.
- **`arrived`** means you stand on the tile the walk aimed at. **`refused`**
  works as for a person: a closed space in the way, or the space you were
  walking into or the tile is in, stops you beside it with `spaceKey` and
  `mayAsk`; **`full`** does the same for a space at capacity. `gone` and `elsewhere` only end walks to somebody.
- **Stopping and replacing** work as for `goTo`: `stopWalking`, a `move`, or
  any new `goTo`, `goToSpace` or `goToTile` ends the walk going.

## Everybody else

**Everybody else means everybody in your cohort.** Each cohort is its own
campus: the cohort named when the socket opened decides whose avatars you are
told about, and nobody in another cohort appears in your `snapshot`, `joined`,
`left`, `moved`, `statusChanged` or `spaceChanged`, or you in theirs.

| Message             | When                                              | What to do                                         |
| ------------------- | ------------------------------------------------- | -------------------------------------------------- |
| `joined`            | Somebody arrived                                  | Add their avatar, with its sprite, name and status |
| `appearance`        | Somebody changed their sprite or name             | Redraw them with it                                |
| `statusChanged`     | Somebody's status changed, yours included         | Show their new status                              |
| `spaceChanged`      | Somebody stepped into another space, you included | Move them to that space in your sidebar            |
| `left`              | Somebody's socket in this cohort closed           | Remove their avatar                                |
| `moved`             | Once per tick, if anybody moved or turned         | Move each listed player                            |
| `mapChanged`        | An admin published a new map                      | Load the new version and replace the tilemap       |
| `positionCorrected` | A new map put you inside a wall                   | Snap yourself to the tile it names                 |

About `moved`:

- **One entry per person, as they stand now.** Two steps inside one tick
  arrive as the second, so an entry can be **more than one tile** from where
  you last drew them. Walk the gap one tile at a time rather than sliding
  diagonally — a diagonal slide cuts corners that will be walls once real
  maps exist.
- **You are never in your own `moved` frame** — your `moveResult` already says
  where you ended up. A map reload can send one outside the tick, for somebody
  the new walls moved.

### Drawing each person

Somebody first appears as an `Avatar` — in the `snapshot`, or in `joined` —
which is a `Player` plus four fields saying what to draw:

- **`spriteKey`**: which character. One of the keys campus-api accepts on
  `PATCH /v1/users/me` (listed in its API docs), or `null` when the person has
  picked none or picked one that is no longer offered. Draw your default for
  `null`, and for any key you have no sprite for yet.
- **`displayName`**: the name to show beside them, or `null` when they have
  set none.
- **`status`**: `available`, `busy` or `away`, as it is now. Unlike the other
  two it changes while they are here; see [Status](#status).
- **`spaceKey`**: the space they are standing in, a drawn space's key or
  `_default` for the corridors and grounds. A `spaceChanged`
  (`{ "type": "spaceChanged", "userId": "…", "spaceKey": "library" }`) follows
  every step into another space, the moment it is taken, so it can arrive
  before the `moved` that shows the step.

Keep all four by `userId`. `moved` and `moveResult` carry a plain `Player` —
position and facing only — so take what to draw from the `Avatar` and keep it
until that person's `left`, or until an `appearance`, a `statusChanged` or a
`spaceChanged` replaces part of it.

**What to call a space.** Never show a `spaceKey` itself: look it up in
`snapshot.spaces`, which names every space a `spaceKey` can be, the corridors
and grounds (`_default`) first:

```json
[
  { "spaceKey": "_default", "name": "Corridors and grounds" },
  { "spaceKey": "library", "name": "Library" }
]
```

The names are campus-api's, so an admin's rename shows everywhere, and the
same in every cohort. When one changes, a `spaces` message (`{ "type":
"spaces", "spaces": […] }`) replaces the whole list. You need not load the
map to name a space; mobile, which draws no map, names them from this alone.

**The sidebar.** Who is online in this cohort is who the socket has told you
about: the `snapshot`, then `joined` and `left`. campus-api's
`GET /v1/cohorts/{id}/profiles` lists everybody in the cohort with their name
and sprite; anybody it lists that the socket has not is offline. Group people
by `spaceKey` where two or more share one. An admin can be on the map without
a membership, so the socket may tell you of somebody the list does not have:
show them from their `Avatar`. Read the list again whenever the socket
connects or reconnects, and when `joined` names somebody it does not have:
that is how a new member appears. Somebody offline who changes their name or
sprite shows the change when they next arrive, since their `Avatar` carries
it.

**A change shows straight away.** When somebody saves a new sprite or display
name, everybody in their cohort, themselves included, gets:

```json
{
  "type": "appearance",
  "userId": "…",
  "displayName": "Ada L.",
  "spriteKey": "placeholder-4"
}
```

Redraw that person with it. Nothing is sent when what to draw did not change.
campus-api tells world as it saves; should that notice be lost, world still
picks the change up within one heartbeat.

## Status

Everybody is **available**, **busy** or **away**, and everybody in their
cohort sees which: `Avatar.status` says what it is when they appear, and a
`statusChanged` follows every change after.

- **Choosing.** Send `{ "type": "setStatus", "status": "busy" }`. When that
  changes what the cohort sees, everybody in it gets
  `{ "type": "statusChanged", "userId": "…", "status": "busy", "until": null }`
  — you too, which is your confirmation. Choosing what you already show sends
  nothing back, so draw your own choice at once rather than waiting for an
  answer.
- **For a while.** Add `forSeconds`, from 60 to 43200 (twelve hours):
  `{ "type": "setStatus", "status": "busy", "forSeconds": 300 }` is busy for
  five minutes. `statusChanged.until` and `Avatar.statusUntil` say when it
  ends, as an ISO timestamp, so you can show "Busy · 4 min". When the time is
  up it goes back to the last status chosen without a time, and everybody gets
  the `statusChanged`. Choosing again, with or without a time, replaces the
  timer; the same status with a new time is a change too. While somebody is
  away for being idle, `until` is null and the time runs on underneath. A tab
  that replaces another in the same cohort keeps the timer.
- **Away while idle.** Somebody who does nothing for
  `welcome.awayAfterSeconds` (600, ten minutes, by default) is shown as away,
  and is sent the `statusChanged` saying so like everybody else. The first
  thing they do afterwards brings back the status they had chosen, with
  another `statusChanged`. The server notices at its heartbeat, so going away
  can land up to `heartbeatSeconds` late; coming back is immediate. An away
  they chose themselves is theirs: activity does not clear it, only choosing
  another status does. `awayAfterSeconds` is `0` on a deployment that never
  does this.
- **What counts as doing something:** a `move`, a `setStatus`, and `active`.
  The server sees nothing else — not somebody reading the map, typing
  elsewhere in the app, or talking on a call — so send `{ "type": "active" }`
  when the person presses a key, clicks or moves the pointer. Throttle it to
  a small fraction of `awayAfterSeconds`: once a minute suits the default,
  often enough never to be taken for idle, rarely enough to cost nothing. It
  has no answer. A `ping` does not count: it is the client's, not the
  person's.
- **It lasts as long as the connection.** Nothing is saved. A socket that
  closes takes the status with it, and the next one starts available — a
  reconnect within the grace included. Another tab in the same cohort is the
  exception: the avatar never left, so the new tab keeps the status chosen in
  the old one. If the old tab had gone idle, the new one brings them back, and
  the rest of the cohort gets a `statusChanged`; the new tab reads it from its
  `snapshot`.
- **One status per cohort,** as there is one avatar per cohort. Somebody in
  two cohorts' campuses at once chooses, and goes idle, in each separately.

## Calls

Every space has an audio call per cohort. World hands you the one for the
space you stand in; you join it with a LiveKit client.

- **`call`** arrives after the `snapshot`, and again each time you step into
  another space: leave the call you are in and join this one, with
  `call.url` and `call.token`. `null` means there is no call where you
  stand. World also takes you out of the old call itself, so a client that
  stays is removed, and revokes the old call's token, so it cannot rejoin
  with it. A new `call` can also come without a step, when the
  space's call changes (its row appears, or its hearing or radii change).
  A change to `call.mayRecord` alone sends a new `call` too, but it is the
  same room with the same `url` and `token`: stay in it and just show or
  hide the Record button.
  World restarting leaves you in your call; the `call` you get after
  reconnecting replaces it.
- **`call.hearing`** says whom to listen to:
  - `room`: everybody in it. Subscribe to every participant.
  - `proximity`: only the people the latest **`nearby`** names
    (`{ "type": "nearby", "userIds": ["…"] }`). Turn auto-subscribe off,
    subscribe to theirs, and drop everybody else's. Fade each voice by
    distance, from full at your tile to nothing at `call.audibleRadius`
    tiles, using the positions you already draw. `nearby` comes whenever
    the list changes, and can arrive before the `call` it belongs to: keep
    the latest. Stepping out of a proximity space sends an empty one.
- **`call.mayRecord`** is true when you may start and stop a recording of
  this call: an admin, or the cohort's professor or mentor that this
  designated space's list names, and only where people hear each other as
  one room. It is always false in a proximity space. Show the Record
  button from it; the recording endpoints decide again.
- **A participant's identity** is their user id, a colon, and a suffix that
  changes each time they join. Match it to `nearby` and to avatars by the
  part before the colon.
- Nobody hears across a space's edge: everybody in a call is in that space.

### Broadcast

Admins can speak to everybody in the cohort's campus at once, wherever they
stand.

- **`broadcast`** arrives after the `snapshot`: `{ "type": "broadcast",
"call": { "url": "…", "room": "…", "token": "…", "canSpeak": false } }`.
  `call.room` is the cohort's broadcast room: join it with `call.url` and
  `call.token`, beside your space's call, and stay in it as you walk. It
  does not change with spaces. A new `broadcast` comes when you are made an admin or
  stop being one (within a heartbeat): leave the room and join with the new
  token. `null` means there is none to join; if world could not make a
  token, it tries again and sends a new `broadcast` within a heartbeat.
- **Join straight away.** A token that may speak is only good for joining
  within a minute; one to listen, ten. Once you are in, LiveKit keeps you
  connected. Somebody who stops being an admin is taken out of the room,
  their old tokens revoked so they cannot rejoin with one, and is handed a
  token to listen.
- **Listening:** subscribe to every audio track in the broadcast room. Play
  it over everything else, with your space's call carrying on quieter
  underneath, and give no way to mute it.
- **Speaking:** `call.canSpeak` is true for admins only. They may
  publish their microphone in this room and nothing else: no camera and no
  screen. Several admins may speak at once.
- **When a broadcast is on** is LiveKit's to say: it starts when an audio
  track is published in the broadcast room and ends when it is
  unpublished. Show who is speaking from the participant's identity, as for
  a space's call.

## Chat

Text goes where voice goes: a line reaches whoever can hear you.

- **Send** `{ "type": "say", "text": "…" }`. It is trimmed, and must be 1 to
  500 characters; anything else is a `BAD_MESSAGE` error.
- **A file** goes with a line as `attachment`: `{ "mediaId", "fileName",
"contentType", "sizeBytes" }`, as campus-api answered
  `POST /v1/cohorts/{cohortId}/spaces/{spaceId}/call/attachments`. The text
  may then be empty. World passes it on without checking it; whoever gets it
  opens it with campus-api's `GET /v1/media/{mediaId}/url`, which lets in
  whoever may enter the space and answers 410 once the call has ended.
- **Who gets it:** in a whole-room space, everybody in that space; in a
  proximity space (the corridors included), the people within its
  subscribe radius when you send it. That is the radius exactly, without
  the hysteresis `nearby` keeps for people already listed, so at the edge
  somebody `nearby` names may not get a line: do not expect the two to
  match. Never anybody in another space or cohort. Chat works whether or not calls are
  set up.
- **What arrives**, to them and to you: `{ "type": "said", "id": "…",
"userId": "…", "spaceKey": "…", "text": "…", "attachment": null, "at": "…" }`,
  with the file when one was sent. Show your own
  line when its `said` comes back. `spaceKey` lets a client keep a
  meeting's chat apart from the corridor's.
- **Nothing is kept.** A line reaches whoever is in earshot at that moment;
  somebody who arrives later, or reconnects, does not see it. Clear a
  meeting's lines when you leave its space, if you like: world will not
  send them again.
- **Limit:** five lines at once, then one a second, for the account in the
  cohort, however many sockets it speaks from. Past that, an `error` with code
  `NOT_ALLOWED` and the line is dropped; the socket stays open.
- **On a watching socket**, you hear and speak as the avatar, wherever it
  stands: see [Watching](#watching).

## One connection per cohort

**An account has one connection in each cohort's campus.** Somebody who
belongs to several cohorts can be in all of them at once, with an avatar in
each: everybody in each cohort sees them there, and online means online in
that cohort.

- **Entering another cohort** leaves the first exactly as it was. Nobody is
  replaced, and nobody in the first cohort sees them leave. The new cohort
  sees `joined`, at where they last stood there, or at the spawn.
- **Entering the same cohort again**, from another tab or device, takes the
  first connection's place. The avatar stays exactly where it stood, with the
  status chosen there, and nobody is told anybody left or arrived. World sends the displaced connection
  `{ "type": "replaced" }` and closes it with **4000 `entered_elsewhere`**.

Other pages are unaffected. The cohort picker, a profile screen and an invite
screen hold no socket, so they keep working in as many tabs as you like.

> **Do not reconnect on `entered_elsewhere`.** This is the one close the
> client must not retry. Two tabs on the same cohort that both reconnected
> would replace each other for as long as both stayed open, and neither would
> be usable. Show **"You opened this campus somewhere else"** with an
> **"Enter here"** button, and reconnect only when the person presses it.

### Watching

A phone can follow the campus while the account stands somewhere else, say in
a web tab, without taking its place. Connect with `enter=ifFree`:

- **Nobody stands for the account in this cohort:** you do, as with any other
  entry. `welcome.mode` is `"avatar"`.
- **Somebody does, in another tab or device, or on another world instance,
  or an avatar is kept for a connection that dropped and may come back
  within the grace:** you watch. `welcome.mode` is `"watcher"`, nobody is
  displaced, and nobody is told anything.
- **Coming back after a drop.** Send the `connectionId` from your last
  `welcome` as `resume`. If the avatar is being kept for that connection, it
  is yours and you stand again; if somebody else took it meanwhile, you watch.
- **Displaced while standing.** Somebody who enters with `enter=take` (a web
  tab, or "Enter here") takes the avatar as usual. A socket that entered
  `ifFree` is sent `{ "type": "watching" }` instead of `replaced`, and stays
  open as a watcher: leave the call and the broadcast room. Displaced from
  another world instance, it is still `replaced` and closed: what a watcher
  mirrors lives on the instance that holds the avatar.
- **Enter here.** Reconnect with `enter=take`. The other socket is displaced
  in its turn. A watcher is never made the avatar on its own, not even when
  the avatar leaves.

What a watcher gets: the `snapshot` and everything sent to the whole cohort —
`joined`, `left`, `statusChanged`, `spaceChanged`, `appearance`, locks, desks
and spaces — every `said` that reaches the avatar, and the account's
`notification`s. Never `moved`, `call`,
`nearby`, `broadcast`, walks or requests to enter. Find yourself in the
players by `welcome.userId`: there means you are on campus elsewhere, absent
means nobody stands for you.

What a watcher may send: `ping`; `setStatus`, which sets the avatar's status
for the whole cohort, timer and all; and `say`, sent as the avatar, from
where it stands, to whoever can hear it. Both are a NOT_ALLOWED error while
nobody stands for the account. `active` is ignored: looking at a phone does
not keep the avatar from going away. Anything else is a NOT_ALLOWED error.
The chat budget belongs to the account in the cohort, shared by the avatar
and every watcher. Several watchers may be open at once.

A watcher is closed as any socket is, for a session that ends, an account
suspended, a membership gone, or a missed heartbeat, and the avatar stays.

## Limits

- **Messages:** about `WORLD_MAX_MESSAGES_PER_SECOND` (20 by default) per
  socket, with a second's worth allowed at once, whatever the frames are —
  `setStatus` and `active` included. Walking at full speed while pinging uses
  about half. The first frame past the budget closes the socket
  with `rate_limited` before parsing. Reconnect and rebuild state from the
  fresh snapshot.
- **Frame size:** 16 KB by default. Larger closes the socket with 1009.
- **Reading:** a client that stops reading what it is sent — a frozen tab, a
  debugger paused on a breakpoint — is disconnected once about 1 MB is waiting
  for it, rather than skipped: skipped frames would leave it believing people
  stand where they no longer do. It sees a 1006 and reconnects to a fresh
  snapshot.

## Staying connected

The server pings every `heartbeatSeconds` and drops a socket that has not
answered by the next ping. Browsers answer these pings themselves; there is
nothing to write. The `ping` message exists for clients that want to measure
round-trip time, and gets a `pong`.

**Keep the sign-in refreshed.** The socket does not end when the access token
it opened with expires; it stays while the sign-in behind it is live — not
signed out, and refreshed through `POST /v1/auth/refresh` within the last 20
minutes. So refresh ahead of time — a minute before the `expiresAt` that
each refresh (and `GET /v1/auth/me`) returns — even while the user is only
standing in the world and making no other calls.
Refreshing only after an API call fails would let the socket close with
`session_ended` during a quiet stretch. See
[auth-flow.md](./auth-flow.md#how-world-follows-a-sign-in).

**A visit can run out too.** The cohort membership the socket named is asked
again at every heartbeat, so a guest whose visit ends while they are in the
world is closed with `not_a_member` at the next one — the same reason an
upgrade into that cohort would now be refused. Admins are excepted, as at the
upgrade.

## Locks

Anybody standing in a lockable space can lock it, guests included, and
anybody inside can unlock it. While it is locked, a step into it is
`refused`; admins walk in anyway. Each cohort's copy of the campus has its
own locks.

- **Which spaces.** `snapshot.lockableSpaces` lists them, the same for every
  cohort: normal spaces that hear as one room. Proximity spaces, the notice
  board, designated spaces and the corridors are never lockable. Show a lock
  control only while the person stands in one of these. If an admin changes
  a space, a `lockableSpaces` message (`{ "type": "lockableSpaces",
"spaceKeys": ["…"] }`) replaces the list.
- **Which are locked.** `snapshot.lockedSpaces` lists the spaces locked in
  your cohort when you arrive.
- **Locking.** Send `{ "type": "setLock", "locked": true }` to lock the space
  you stand in, or `false` to unlock it. Everybody in the cohort, you
  included, gets `{ "type": "lockChanged", "spaceKey": "…", "locked": true,
"userId": "…" }`. Asking for what is already so sends nothing back. In a
  space that cannot be locked, you get an `error` with code `NOT_ALLOWED`.
- **It ends on its own** when the last person in it leaves, by stepping out
  or disconnecting, or when the space stops being lockable. The
  `lockChanged` then has `userId: null`. A world restart ends every lock.
- **A step refused while it is locked** looks the same as any other
  `refused`. Use the locked list to tell the person why.

## Desks

Desks, and who holds which in your cohort, come from campus-api:
`GET /v1/cohorts/{cohortId}/desks`. Claiming and letting go are campus-api
routes too. world carries no desk state; it only says when to fetch again.

- **When to fetch.** On arriving, and whenever `{ "type": "desksChanged" }`
  arrives. It comes after anybody in your cohort claims or lets go of a desk,
  an admin frees one, a membership or account ends, or a map sync adds or
  retires desks (that last one goes to every cohort).
- **Wait a moment first.** A message for every cohort, from a map sync or
  world reconnecting to the database, reaches every client at once. Wait a
  random 0–2 seconds before fetching, so they don't all arrive together.
- **Your own claim** answers with the desk as it now is, so you need not
  wait for the message to draw it.

## Notifications

A member's notifications live in campus-api: `GET /v1/notifications`
(newest first, paginated; `?unread=true` for the badge), marked read with
`PATCH /v1/notifications/{id}/read`, or all at once with
`POST /v1/notifications/read-all`. world only tells you when a new one is
written, so you need not poll.

- **What arrives.** `{ "type": "notification", "id": "…", "kind": "…",
"referenceType": "…", "referenceId": "…", "context": null, "createdAt": "…" }`,
  the same fields the list has, less `read`: a new one is always unread.
  Enough for a badge or a toast. For the text, fetch what `referenceId`
  names: a notice from campus-api. For an entry request it is the
  `requestId` its `entryRequestEnded` carried, which campus-api has nothing
  behind, so `context` says where it was: `{ "cohortId": "…", "spaceKey":
"…" }`.
- **Kinds.** `notice_posted`, `entry_request_admitted`,
  `entry_request_declined`. More will be added: show a plain alert for one
  you do not know rather than dropping it.
- **Which socket.** One about a cohort, as a cohort's notice or an answer to
  a request to enter, comes only on that cohort's socket. One about no
  cohort, as a campus-wide notice, comes on every socket you have open, one
  per cohort, so with two tabs on two cohorts count it once, by `id`.
  Watcher sockets get them as the avatar's socket does.
- **Best effort.** One written while you had no socket open, or that world
  missed, is not sent later. Fetch the list on arriving, and treat the
  message as a nudge to update what you show, not the record of it.

## Staff: muting and removing

Staff can act in the moment on somebody misbehaving in a space.

- **Who is staff.** An admin, for anybody in the cohort's campus. A
  professor or mentor, only inside a designated space whose list names
  them, and only for somebody standing in it with them. Nobody can act on
  an admin, or on themselves.
- **Mute.** Send `{ "type": "mute", "userId": "…" }`. World switches off
  their microphone in the call for their space, once: they may switch it
  back on. Their camera and screen are left alone.
- **Remove.** Send `{ "type": "removeFromSpace", "userId": "…" }`. World
  moves them to the nearest tile outside the space they stand in, which
  takes them out of its call, and keeps them out of that space for 90
  seconds, a new tab or a reconnect included. Meanwhile they may ask to
  enter, as at a locked space, and a yes lets them back in early. Nobody
  can be removed from the corridors, or from a space that takes no
  requests (not set up, or retired), where they could not ask back in.
- **What comes back**, to the staff member and to the person it was done
  to: `{ "type": "staffAction", "action": "muted" | "removed", "userId":
"…", "by": "…", "spaceKey": "…", "until": "…" | null, "player": {…} | null }`.
  For `removed`, `until` is when they may walk back in and `player` is
  where they now stand: snap them there, as their own moves do not report
  it. The cohort sees the move as a `moved` and a `spaceChanged`.
- **Refusals** come as an `error` with code `NOT_ALLOWED`, and nothing is
  done: they are not here (gone, or reconnecting), you may not act on them,
  they are in no call, not in it, or their microphone is not on (mute), the media
  server could not be reached (mute; try again), they are in no space,
  they cannot be removed from this space, or there is nowhere outside to
  move them (remove).

## Asking to enter

Somebody refused at a locked space, or at a designated space whose list
does not name them, or at one staff removed them from in the last 90
seconds, can ask to come in. Each cohort's requests are its own.

- **Asking.** From a tile beside the space (one step from its floor), send
  `{ "type": "requestEntry", "spaceKey": "…" }`. You and each person inside
  who may answer get `{ "type": "entryRequested", "requestId": "…",
"userId": "…", "spaceKey": "…" }`. One request at a time.
- **`requestId`** names this request, not the person: asking again, even
  for the same space straight after withdrawing, gets a new one. Answers and
  withdrawals carry it, so one sent late, meant for a request that has
  ended, is refused rather than reaching the newer one. Key your list of
  requests by it.
- **Who answers.** In a locked space, anybody inside, somebody let in with
  a yes included. In a designated space, only people its list names, and
  admins; a visitor let in cannot let in others. Somebody who steps in
  while a request is open, and may answer it, gets its `entryRequested`
  then. Answer with `{ "type": "answerEntryRequest", "requestId": "…",
"admit": true }`, or `false`, only while standing in that space. The first
  answer stands.
- **How it ends.** Every `entryRequested` you get is followed by one
  `{ "type": "entryRequestEnded", "requestId": "…", "userId": "…", "spaceKey": "…",
"outcome": "…", "answeredBy": "…" }`, to the asker and to everybody who
  was sent the request. `answeredBy` is set for `admitted` and `declined`
  only. The outcomes:

  | outcome         | What happened                                                                  |
  | --------------- | ------------------------------------------------------------------------------ |
  | `admitted`      | A yes                                                                          |
  | `declined`      | A no                                                                           |
  | `withdrawn`     | The asker sent `{ "type": "withdrawEntryRequest", "requestId": "…" }`, or left |
  | `walked_away`   | The asker stepped off the tiles beside the space                               |
  | `nobody_inside` | Nobody inside can answer any more                                              |
  | `not_needed`    | They may walk in without asking: unlocked, or now on the list                  |
  | `cancelled`     | The space no longer takes requests                                             |

  Nothing ends a request on a timer: it stays open until one of these.

  Two closes end requests without an `entryRequestEnded`, so treat the
  close as the end of every request that socket was sent:

  - a world restart, for every socket;
  - opening the same cohort in another tab, for the old tab once it is
    `replaced`. If it asked, it is sent its request's end, `withdrawn`,
    first; any yes it held is dropped, and the new tab asks again. If it
    was inside and could answer, the new tab is sent the open requests
    instead.

- **A yes** lets the asker's next step into the space through. Walking away
  from beside it first lets the yes lapse, and they ask again; so does the
  space opening (unlocked, or the list naming them) before they step in,
  so a lock that comes back needs a new yes. Once inside they stay until
  they step out, like anybody else.
- **A no** means the same person may not ask the same space again for 30
  seconds.
- **Refusals** come as an `error` with code `NOT_ALLOWED`, and its message
  says why: a space the map does not draw, one you are inside already, one
  you may walk into anyway (open, the corridors, or a yes in hand), one
  that takes no requests (not set up, or retired), not beside the space,
  nobody inside who can answer, a request already open, or too soon after
  a no. An answer to a request that has ended, or that you may not answer,
  and a withdrawal of a request that is not your open one, are refused the
  same way, by `requestId`.

## Errors and closing

An `error` with code `BAD_MESSAGE` means the frame was not valid JSON or not a
message the server knows. The socket stays open. Seeing one means a client
bug, so log it. `NOT_ALLOWED` means the server understood the message but will
not act on it, such as locking a space that cannot be locked. The socket stays
open.

When the socket closes:

Both lists are in `/schema.json`, as `CloseCode` and `CloseReason`, each value
described with what to do. Generate them with the rest of the protocol rather
than copying this table: a reason renamed or added then fails the client's
typecheck instead of shipping unnoticed. A test keeps this table and the code
in step.

| Code | Reason                 | Meaning                                                                                     | What to do                                                                                       |
| ---- | ---------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1008 | `no_token`             | No session was sent.                                                                        | Send them to sign in.                                                                            |
| 1008 | `token_not_usable`     | The session sent is not usable: expired, or signed before a change to what a token carries. | Try a refresh; if that fails, send them to sign in.                                              |
| 1008 | `session_expired`      | The access token an open socket opened with ran out, and it follows no sign-in.             | Try a refresh; if that fails, send them to sign in.                                              |
| 1008 | `session_ended`        | Signed out, or the sign-in stopped being refreshed.                                         | Try a refresh; if that fails, send them to sign in.                                              |
| 1008 | `session_revoked`      | The account's sessions were ended on purpose.                                               | Send them to sign in; a refresh will not work.                                                   |
| 1008 | `wrong_scope`          | Still in onboarding.                                                                        | Send them to onboarding.                                                                         |
| 1008 | `account_suspended`    | The account is suspended.                                                                   | Sign them out; do not reconnect.                                                                 |
| 1008 | `account_gone`         | The account no longer exists.                                                               | Sign them out; do not reconnect.                                                                 |
| 1008 | `origin_not_allowed`   | This page's origin is not on world's list.                                                  | Configuration; do not retry.                                                                     |
| 1008 | `no_cohort`            | The upgrade named no cohortId.                                                              | Client bug; do not retry without one.                                                            |
| 1008 | `not_a_member`         | No live membership in the cohort named; admins excepted.                                    | Back to the cohort picker; do not retry.                                                         |
| 1008 | `rate_limited`         | Sustained sending over the message budget.                                                  | Client bug; reconnect with backoff.                                                              |
| 4000 | `entered_elsewhere`    | This account opened this cohort's campus somewhere else.                                    | Do not reconnect: show that they are in this campus elsewhere, and reconnect only when they ask. |
| 1001 | `server shutting down` | A deploy or restart.                                                                        | Reconnect.                                                                                       |
| 1011 | `internal_error`       | The server could not check the session.                                                     | Reconnect with backoff.                                                                          |
| 1009 | —                      | A frame over the size limit (16 KB by default)                                              | Client bug; reconnect                                                                            |
| 1006 | —                      | Connection lost, a missed heartbeat, or not reading fast enough                             | Reconnect with backoff                                                                           |

When the connection is refused at the start, an `error` frame with the same
reason as its `message` arrives just before the close. A socket closed later
— `session_ended`, `session_expired`, `session_revoked`, `not_a_member`, or
a suspension that reaches an open socket — gets the close alone, so read the
reason from the close event, not from an `error`.

**A reconnect resumes where you stood** if it comes within
`WORLD_RECONNECT_GRACE_SECONDS` (30 by default) of your socket closing.
That covers a network blip, the server's own cut-offs — `rate_limited`, a
missed heartbeat, not reading fast enough — and `session_ended`,
`session_expired` or `session_revoked`: signing straight back in resumes too, since a sign-in
ending is routine rather than access being taken away. Past the grace, or
after a server restart, you start where you last stood in that cohort on an
earlier visit — world keeps a position per cohort — or at the spawn if nothing
is kept, the tile is no longer walkable, or it was more than 90 days ago. So
never assume an arrival is at the spawn: read your position from the
`snapshot`.

A suspension or a removed account forgets the position as soon as world
notices: at its next check of open sockets, or when a reconnect is refused
for it. Only the cohorts involved are forgotten — the one an open socket
stood in, and the one a refused attempt named; a position for any other
cohort is left alone. If a suspension is lifted before any of that happens,
the person was never refused and resumes as normal.

Either way, take your position from the new `snapshot`, never from what you
drew before the drop, and throw away any moves still pending: they were
answered, or not, on the old socket.

Others see you leave straight away and arrive again when you return. There
is no frozen stand-in while you are gone — somebody who closed the tab should
not linger on everybody's screen for the length of the grace.

## Changing the protocol

For whoever edits the server:

1. Change the schemas in `apps/world/src/socket/protocol.ts`, with a
   description on anything new.
2. Run `pnpm --filter world protocol:schema` and commit the regenerated
   `protocol.schema.json`. CI fails if you forget.
3. Update this document if what a client should _do_ changed.
4. Tell the frontend: they regenerate their types once it is deployed, from
   that environment's `/schema.json`.
