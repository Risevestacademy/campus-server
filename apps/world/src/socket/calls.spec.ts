import { parseSpaceRoomName, userIdOfIdentity } from '@campus/media';
import { DEFAULT_SPACE_KEY, signSessionToken } from '@campus/contracts';
import { SessionScope } from '@campus/contracts';
import { SPACE_ACCESS, type SpaceGrantFacts } from '@campus/space-access';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { buildWorld, type World } from '../app.js';
import type { WorldSpace } from '../infra/accounts.js';
import { loadEnv } from '../infra/env.js';
import { MemoryPresenceStore } from '../infra/presence.js';
import { emptySpaceIndex, spaceIndexFrom } from '../movement/spaces.js';
import { tileIndex } from '../movement/grid.js';
import { seatKey } from '../seat.js';
import type { WorldMap } from '../movement/world-map.js';

const SECRET = 'a-world-session-secret-of-at-least-32-chars';
const ORIGIN = 'https://campus.example.com';
const COHORT = '44444444-4444-4444-8444-444444444444';
const CORRIDOR = '55555555-5555-4555-8555-555555555555';
const LIBRARY = '66666666-6666-4666-8666-666666666666';

/** Stands in for LiveKit's server API: records who world takes out of which room. */
/** Removals LiveKit confirmed, as world asked for them. */
const removed: { room: string; identity: string; revokeTokenTs?: string }[] =
  [];
/** Microphones LiveKit was asked to mute, as world asked. */
const mutes: { room: string; identity: string; trackSid: string }[] = [];
/** Set to have LiveKit's API fail to find out who is in a call. */
const lookups = { failing: false, micOff: false, absent: false };
/** How many removals to refuse next, as a LiveKit that is down would. */
const refusals = { left: 0, seen: 0 };
let livekit: Server;

function space(
  id: string,
  audioMode: string,
  radius = 1,
  overrides: Partial<WorldSpace> = {},
): WorldSpace {
  return {
    id,
    kind: 'meeting_room',
    access: 'normal',
    retiredAt: null,
    locked: false,
    grants: [],
    audioMode,
    audibleRadius: radius,
    subscribeRadius: radius,
    hysteresisFactor: 1.5,
    ...overrides,
  };
}

/** An entry on a designated space's list naming one person, live since forever. */
function listEntry(userId: string): SpaceGrantFacts {
  return {
    toUserId: userId,
    toTrackId: null,
    toCohortRole: null,
    toSystemRole: null,
    toGroupId: null,
    validFrom: new Date(0),
    validTo: null,
  };
}

const spaces = new Map<string, WorldSpace>();
/** `userId:cohortId` to the role in that cohort; professor unless a test says otherwise. */
const roles = new Map<string, string>();
const admins = new Set<string>();
/** What the database says is published; null until a test publishes one. */
let publishedKey: string | null = null;

const accounts = {
  find: async (id: string) => ({
    id,
    suspended: false,
    admin: admins.has(id),
    systemRole: admins.has(id) ? 'admin' : 'user',
    sessionEpoch: 0,
    displayName: null,
    spriteKey: null,
  }),
  liveSessions: async (ids: readonly string[]) => new Set(ids),
  liveMembership: async () => true,
  liveMemberships: async () => new Set<string>(),
  memberships: async (seats: readonly { userId: string; cohortId: string }[]) =>
    new Map(
      seats.map((seat) => [
        seatKey(seat),
        {
          cohortId: seat.cohortId,
          role: roles.get(`${seat.userId}:${seat.cohortId}`) ?? 'professor',
          leftAt: null,
          status: 'active',
          accessExpiresAt: null,
          trackId: null,
          mentorshipGroupId: null,
        },
      ]),
    ),
  spacesOn: async () => new Map(spaces),
  roomLinkPassesOn: async () => [],
  publishedEntryMapKey: async () => publishedKey,
  onProfileChanged: async () => undefined,
  onSpacesChanged: async () => undefined,
  onDesksChanged: async () => undefined,
  notifyEntryRequestAnswered: async () => undefined,
  close: async () => undefined,
};

/** 5 × 5, spawn in the corner; the library is the top-right 2 × 2. */
const map: WorldMap = {
  id: 'campus',
  version: 'v-test',
  grid: { width: 5, height: 5, spawn: { x: 0, y: 0 } },
  spaces: spaceIndexFrom({
    widthTiles: 5,
    heightTiles: 5,
    collisions: [],
    spawn: { x: 0, y: 0 },
    spaces: [
      {
        key: 'library',
        name: 'Library',
        kind: null,
        bounds: { shape: 'rect', x: 3, y: 0, width: 2, height: 2 },
        properties: {},
      },
    ],
    portals: [],
    desks: [],
  }),
};

let world: World;
let url: string;
let stepMs: number;
let env: ReturnType<typeof loadEnv>;

beforeAll(async () => {
  livekit = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (request.url?.endsWith('/GetParticipant')) {
        if (lookups.failing) {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end('{"code":"unavailable","msg":"down"}');
          return;
        }
        if (lookups.absent) {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end('{"code":"not_found","msg":"no such participant"}');
          return;
        }
        const { identity } = JSON.parse(body) as { identity: string };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            identity,
            tracks: [
              {
                sid: 'TR_mic',
                source: 'MICROPHONE',
                type: 'AUDIO',
                muted: lookups.micOff,
              },
            ],
          }),
        );
        return;
      }
      if (request.url?.endsWith('/MutePublishedTrack')) {
        mutes.push(JSON.parse(body) as (typeof mutes)[number]);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"sid":"TR_mic","muted":true}');
        return;
      }
      if (request.url?.endsWith('/RemoveParticipant')) {
        if (refusals.left > 0) {
          refusals.left -= 1;
          refusals.seen += 1;
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end('{"code":"unavailable","msg":"down"}');
          return;
        }
        removed.push(JSON.parse(body) as (typeof removed)[number]);
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => livekit.listen(0, '127.0.0.1', resolve));
  const { port: livekitPort } = livekit.address() as AddressInfo;

  env = loadEnv({
    AUTH_SESSION_SECRET: SECRET,
    DEPLOYMENT_ENVIRONMENT: 'development',
    DATABASE_URL: 'postgres://unused',
    CORS_ORIGINS: ORIGIN,
    WORLD_TICK_MS: '50',
    LIVEKIT_URL: `ws://127.0.0.1:${livekitPort}`,
    LIVEKIT_API_KEY: 'devkey',
    LIVEKIT_API_SECRET: 'a-livekit-secret-of-at-least-32-chars',
    FF_LOG_LEVEL: 'fatal',
  } as NodeJS.ProcessEnv);
  stepMs = env.WORLD_STEP_MS;
  world = await buildWorld({
    env,
    accounts,
    presence: new MemoryPresenceStore(),
    map,
  });
  await world.app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = world.app.server.address() as AddressInfo;
  url = `ws://127.0.0.1:${port}/socket?cohortId=${COHORT}`;
});

afterAll(async () => {
  await world.gateway.stop();
  await world.app.close();
  await new Promise((resolve) => livekit.close(resolve));
});

beforeEach(async () => {
  removed.length = 0;
  mutes.length = 0;
  lookups.failing = false;
  lookups.micOff = false;
  lookups.absent = false;
  refusals.left = 0;
  refusals.seen = 0;
  publishedKey = null;
  admins.clear();
  roles.clear();
  spaces.clear();
  spaces.set(DEFAULT_SPACE_KEY, space(CORRIDOR, 'proximity'));
  spaces.set('library', space(LIBRARY, 'boundary'));
  await world.gateway.spacesChanged();
});

async function arrive({
  admin = false,
  userId = randomUUID(),
  enter,
}: { admin?: boolean; userId?: string; enter?: 'ifFree' } = {}) {
  if (admin) admins.add(userId);
  const { token } = await signSessionToken(
    {
      epoch: 0,
      userId,
      email: `${userId}@campus.local`,
      scope: SessionScope.FullAccess,
    },
    { secret: SECRET, ttlMinutes: 30 },
  );
  const ws = new WebSocket(enter ? `${url}&enter=${enter}` : url, {
    headers: { origin: ORIGIN, cookie: `campus_session=${token}` },
  });
  const messages: Record<string, unknown>[] = [];
  ws.on('message', (raw) =>
    messages.push(JSON.parse(raw.toString()) as Record<string, unknown>),
  );
  const conn = { userId, ws, messages };
  await waitFor(conn, (m) => m.type === 'snapshot');
  return conn;
}

type Conn = Awaited<ReturnType<typeof arrive>>;

async function waitFor(
  conn: { messages: Record<string, unknown>[] },
  match: (message: Record<string, unknown>) => boolean,
  from = 0,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const found = conn.messages.slice(from).find(match);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('no matching message arrived');
}

async function step(conn: Conn, direction: string, seq: number) {
  conn.ws.send(JSON.stringify({ type: 'move', direction, seq }));
  await waitFor(conn, (m) => m.type === 'moveResult' && m.seq === seq);
  await new Promise((resolve) => setTimeout(resolve, stepMs));
}

async function leave(...conns: Conn[]) {
  for (const conn of conns) {
    const closed = new Promise((resolve) => conn.ws.on('close', resolve));
    conn.ws.close();
    await closed;
  }
}

/**
 * Removals of this person from space calls, or from the broadcast room:
 * another test's closing socket can land late.
 */
const removedFor = (conn: Conn, from: 'space' | 'broadcast' = 'space') =>
  removed
    .filter(
      ({ identity, room }) =>
        userIdOfIdentity(identity) === conn.userId &&
        room.startsWith(`${from}:`),
    )
    .map(({ room }) => room);

const calls = (conn: Conn) =>
  conn.messages
    .filter((m) => m.type === 'call')
    .map((m) => m.call as Record<string, unknown> | null);

const movedTo =
  (who: Conn, x: number, y: number) => (m: Record<string, unknown>) =>
    m.type === 'moved' &&
    (m.players as { userId: string; x: number; y: number }[]).some(
      (p) => p.userId === who.userId && p.x === x && p.y === y,
    );

const broadcasts = (conn: Conn) =>
  conn.messages
    .filter((m) => m.type === 'broadcast')
    .map((m) => m.call as Record<string, unknown> | null);

/** What LiveKit would read from a token; the signature is the media package's to test. */
const claimsOf = (token: string) =>
  JSON.parse(
    Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
  ) as {
    video: Record<string, unknown>;
    sub: string;
    exp: number;
    nbf: number;
  };

const grantOf = (token: string) => claimsOf(token).video;

/** A world of its own with a heartbeat every second, for changes the heartbeat picks up. */
async function withHeartbeat(run: () => Promise<void>) {
  const own = await buildWorld({
    env: { ...env, WORLD_HEARTBEAT_SECONDS: 1 },
    accounts: {
      ...accounts,
      liveMemberships: async (
        seats: readonly { userId: string; cohortId: string }[],
      ) => new Set(seats.map(seatKey)),
    },
    presence: new MemoryPresenceStore(),
    map,
  });
  await own.app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = own.app.server.address() as AddressInfo;
  const saved = url;
  url = `ws://127.0.0.1:${port}/socket?cohortId=${COHORT}`;
  try {
    await run();
  } finally {
    url = saved;
    await own.gateway.stop();
    await own.app.close();
  }
}

/**
 * A 5 × 5 map on which only `walkable` is floor. No drawn spaces: every tile
 * is the map's default space, which is the proximity corridor these tests set
 * up in `beforeEach`.
 */
function mapWith(
  version: string,
  spawn: { x: number; y: number },
  walkable: { x: number; y: number }[],
): WorldMap {
  const walls = new Uint8Array(5 * 5).fill(1);
  for (const tile of walkable) {
    walls[tileIndex({ width: 5 }, tile)] = 0;
  }
  return {
    id: 'campus',
    version,
    grid: { width: 5, height: 5, spawn, walls },
    spaces: emptySpaceIndex(5, 5),
  };
}

const ALL_TILES = Array.from({ length: 25 }, (_, at) => ({
  x: at % 5,
  y: Math.floor(at / 5),
}));

/** A world of its own whose next publish loads `next`, on its own socket url. */
async function withReloadableMap(
  start: WorldMap,
  next: WorldMap,
  run: (world: World) => Promise<void>,
) {
  const own = await buildWorld({
    env,
    accounts,
    presence: new MemoryPresenceStore(),
    map: start,
    loadMap: async () => next,
  });
  await own.app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = own.app.server.address() as AddressInfo;
  const saved = url;
  url = `ws://127.0.0.1:${port}/socket?cohortId=${COHORT}`;
  try {
    await run(own);
  } finally {
    url = saved;
    await own.gateway.stop();
    await own.app.close();
  }
}

const nearbyLists = (conn: Conn) =>
  conn.messages
    .filter((m) => m.type === 'nearby')
    .map((m) => m.userIds as string[]);

const nearbyOf = (conn: Conn) => nearbyLists(conn).at(-1) ?? [];

describe('the call for the space you stand in', () => {
  it('hands an arrival the call for the corridor, heard by distance', async () => {
    const ada = await arrive();

    const message = await waitFor(ada, (m) => m.type === 'call');
    const call = message.call as Record<string, unknown>;
    expect(call).toMatchObject({
      hearing: 'proximity',
      audibleRadius: 1,
      subscribeRadius: 1,
    });
    expect(parseSpaceRoomName(call.room as string)).toEqual({
      cohortId: COHORT,
      spaceId: CORRIDOR,
    });
    expect(call.token).toEqual(expect.any(String));
    await leave(ada);
  });

  it('moves you to the library’s call as you step in, and takes you out of the corridor’s', async () => {
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'call');

    for (const seq of [1, 2, 3]) await step(ada, 'right', seq);
    await waitFor(
      ada,
      (m) => m.type === 'call',
      1 + ada.messages.findIndex((m) => m.type === 'call'),
    );

    const [corridor, library] = calls(ada);
    expect(parseSpaceRoomName(library?.room as string)).toEqual({
      cohortId: COHORT,
      spaceId: LIBRARY,
    });
    expect(library?.hearing).toBe('room');
    await expect.poll(() => removedFor(ada)).toEqual([corridor?.room]);
    await leave(ada);
  });

  it('says there is no call in a space the database has no row for', async () => {
    spaces.delete(DEFAULT_SPACE_KEY);
    await world.gateway.spacesChanged();

    const ada = await arrive();

    await expect(waitFor(ada, (m) => m.type === 'call')).resolves.toEqual({
      type: 'call',
      call: null,
    });
    await leave(ada);
  });

  it('takes a socket demoted to watching out of its call and the broadcast room, and hands it no other', async () => {
    const phone = await arrive({ enter: 'ifFree' });
    const message = await waitFor(phone, (m) => m.type === 'call');
    await waitFor(phone, (m) => m.type === 'broadcast');

    const web = await arrive({ userId: phone.userId });
    await waitFor(phone, (m) => m.type === 'watching');

    await expect
      .poll(() => removedFor(phone))
      .toEqual([(message.call as { room: string }).room]);
    await expect
      .poll(() => removedFor(phone, 'broadcast'))
      .toEqual([`broadcast:${COHORT}`]);
    await waitFor(web, (m) => m.type === 'call');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(calls(phone)).toHaveLength(1);
    expect(phone.messages.filter((m) => m.type === 'broadcast')).toHaveLength(
      1,
    );
    await leave(phone, web);
  });

  it('takes you out of the call when your socket closes', async () => {
    const ada = await arrive();
    const message = await waitFor(ada, (m) => m.type === 'call');

    await leave(ada);

    await expect
      .poll(() => removedFor(ada))
      .toEqual([(message.call as { room: string }).room]);
  });
});

describe('who may record the space’s call', () => {
  /** Walks into the library and returns the call frame that hands it over. */
  async function enterLibrary(conn: Conn) {
    const from = conn.messages.findIndex((m) => m.type === 'call') + 1;
    for (const seq of [1, 2, 3]) await step(conn, 'right', seq);
    const { call } = await waitFor(conn, (m) => m.type === 'call', from);
    return call as Record<string, unknown>;
  }

  function designate(grants: SpaceGrantFacts[], audioMode = 'boundary') {
    spaces.set(
      'library',
      space(LIBRARY, audioMode, 1, {
        access: SPACE_ACCESS.Designated,
        grants,
      }),
    );
  }

  it('lets the designated professor record a normal room', async () => {
    const userId = randomUUID();
    roles.set(`${userId}:${COHORT}`, 'professor');
    designate([listEntry(userId)]);
    await world.gateway.spacesChanged();
    const professor = await arrive({ userId });

    const call = await enterLibrary(professor);

    expect(call).toMatchObject({ mayRecord: true, hearing: 'room' });
    await leave(professor);
  });

  it('lets the designated mentor record a normal room', async () => {
    const userId = randomUUID();
    roles.set(`${userId}:${COHORT}`, 'mentor');
    designate([listEntry(userId)]);
    await world.gateway.spacesChanged();
    const mentor = await arrive({ userId });

    const call = await enterLibrary(mentor);

    expect(call).toMatchObject({ mayRecord: true, hearing: 'room' });
    await leave(mentor);
  });

  it('decides for each person in the room, not for the room', async () => {
    const admin = await arrive({ admin: true });
    const professor = await arrive();

    const adminCall = await enterLibrary(admin);
    const professorCall = await enterLibrary(professor);

    expect(adminCall).toMatchObject({ mayRecord: true });
    expect(professorCall).toMatchObject({ mayRecord: false });
    await leave(admin, professor);
  });

  it('updates the permission without taking them out of the call', async () => {
    const userId = randomUUID();
    roles.set(`${userId}:${COHORT}`, 'mentor');
    const mentor = await arrive({ userId });
    const before = await enterLibrary(mentor);
    expect(before).toMatchObject({ mayRecord: false });

    designate([listEntry(userId)]);
    await world.gateway.spacesChanged();

    await expect.poll(() => calls(mentor).at(-1)?.mayRecord).toBe(true);
    expect(removedFor(mentor)).not.toContain(before.room);

    const after = calls(mentor).at(-1);
    expect(after).toMatchObject({
      room: before.room,
      url: before.url,
      token: before.token,
      hearing: 'room',
    });
    await leave(mentor);
  });

  it('refuses a professor the space’s list does not name', async () => {
    const userId = randomUUID();
    roles.set(`${userId}:${COHORT}`, 'professor');
    const professor = await arrive({ userId });

    const call = await enterLibrary(professor);

    expect(call).toMatchObject({ mayRecord: false, hearing: 'room' });
    await leave(professor);
  });

  it('refuses a mentor the space’s list does not name', async () => {
    const userId = randomUUID();
    roles.set(`${userId}:${COHORT}`, 'mentor');
    const mentor = await arrive({ userId });

    const call = await enterLibrary(mentor);

    expect(call).toMatchObject({ mayRecord: false, hearing: 'room' });
    await leave(mentor);
  });

  it('refuses a student, even one the space’s list names', async () => {
    const userId = randomUUID();
    roles.set(`${userId}:${COHORT}`, 'student');
    designate([listEntry(userId)]);
    await world.gateway.spacesChanged();
    const student = await arrive({ userId });

    const call = await enterLibrary(student);

    expect(call).toMatchObject({ mayRecord: false, hearing: 'room' });
    await leave(student);
  });

  it.each([
    ['a designated professor', 'professor'],
    ['an admin', 'admin'],
  ])('refuses %s in a proximity space', async (_, who) => {
    const userId = randomUUID();
    const admin = who === 'admin';
    if (!admin) roles.set(`${userId}:${COHORT}`, who);
    designate([listEntry(userId)], 'proximity');
    await world.gateway.spacesChanged();
    const conn = await arrive({ userId, admin });

    const call = await enterLibrary(conn);

    expect(call).toMatchObject({ mayRecord: false, hearing: 'proximity' });
    await leave(conn);
  });

  it('keeps the rest of the call frame and the broadcast permission', async () => {
    const ada = await arrive();
    const { call } = await waitFor(ada, (m) => m.type === 'call');

    expect(call).toMatchObject({
      hearing: 'proximity',
      audibleRadius: 1,
      subscribeRadius: 1,
      mayRecord: false,
    });
    expect((call as { token?: string }).token).toEqual(expect.any(String));

    const { call: broadcast } = await waitFor(
      ada,
      (m) => m.type === 'broadcast',
    );
    expect(broadcast).toMatchObject({ canSpeak: false });
    await leave(ada);
  });
});

describe('who is near enough to hear', () => {
  it('names the people within the radius, keeps them a little past it, and drops them beyond', async () => {
    const ada = await arrive();
    const grace = await arrive();

    await expect.poll(() => nearbyLists(ada).at(-1)).toEqual([grace.userId]);
    await expect.poll(() => nearbyLists(grace).at(-1)).toEqual([ada.userId]);

    // One step apart: inside the radius. Two: past the radius but inside
    // its hysteresis, so still heard. Three: gone.
    await step(grace, 'down', 1);
    await step(grace, 'right', 2);
    await waitFor(ada, movedTo(grace, 1, 1));
    ada.ws.send(JSON.stringify({ type: 'ping' }));
    await waitFor(ada, (m) => m.type === 'pong');
    expect(nearbyLists(ada).at(-1)).toEqual([grace.userId]);
    await step(grace, 'right', 3);
    await expect.poll(() => nearbyLists(ada).at(-1)).toEqual([]);
    await expect.poll(() => nearbyLists(grace).at(-1)).toEqual([]);

    await leave(ada, grace);
  });

  it('names nobody in a room-wide space, where everybody is heard', async () => {
    const ada = await arrive();
    for (const seq of [1, 2, 3]) await step(ada, 'right', seq);
    const grace = await arrive();
    for (const seq of [1, 2, 3]) await step(grace, 'right', seq);

    expect(nearbyLists(ada).flat()).not.toContain(grace.userId);
    await leave(ada, grace);
  });

  it('drops somebody who leaves', async () => {
    const ada = await arrive();
    const grace = await arrive();
    await expect.poll(() => nearbyLists(ada).at(-1)).toEqual([grace.userId]);

    await leave(grace);

    await expect.poll(() => nearbyLists(ada).at(-1)).toEqual([]);
    await leave(ada);
  });
});

describe('the broadcast room', () => {
  it('hands every arrival their cohort’s broadcast room, to listen in', async () => {
    const ada = await arrive();

    const { call } = await waitFor(ada, (m) => m.type === 'broadcast');
    // After the snapshot, as the protocol says.
    const types = ada.messages.map((m) => m.type);
    expect(types.indexOf('broadcast')).toBeGreaterThan(
      types.indexOf('snapshot'),
    );
    expect(call).toMatchObject({
      room: `broadcast:${COHORT}`,
      canSpeak: false,
    });
    expect(grantOf((call as { token: string }).token)).toMatchObject({
      room: `broadcast:${COHORT}`,
      canPublish: false,
      canSubscribe: true,
    });
    await leave(ada);
  });

  it('lets an admin speak there, with the microphone only', async () => {
    const admin = await arrive({ admin: true });

    const { call } = await waitFor(admin, (m) => m.type === 'broadcast');
    expect(call).toMatchObject({ canSpeak: true });
    expect(grantOf((call as { token: string }).token)).toMatchObject({
      canPublish: true,
      canPublishSources: ['microphone'],
      canPublishData: false,
    });
    await leave(admin);
  });

  it('gives a token to speak a minute to join with, and one to listen ten', async () => {
    const admin = await arrive({ admin: true });
    const ada = await arrive();

    const lifetime = async (conn: Conn) => {
      const { call } = await waitFor(conn, (m) => m.type === 'broadcast');
      const { exp, nbf } = claimsOf((call as { token: string }).token);
      return exp - nbf;
    };

    await expect(lifetime(admin)).resolves.toBe(60);
    await expect(lifetime(ada)).resolves.toBe(600);
    await leave(admin, ada);
  });

  it('keeps you in it as you walk between spaces', async () => {
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'broadcast');

    for (const seq of [1, 2, 3]) await step(ada, 'right', seq);
    await expect.poll(() => calls(ada)).toHaveLength(2);

    expect(broadcasts(ada)).toHaveLength(1);
    expect(removedFor(ada, 'broadcast')).toEqual([]);
    await leave(ada);
  });

  it('takes you out of it when your socket closes', async () => {
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'broadcast');

    await leave(ada);

    await expect
      .poll(() => removedFor(ada, 'broadcast'))
      .toEqual([`broadcast:${COHORT}`]);
  });

  it('hands out a token to speak, at the next heartbeat, to somebody made an admin', async () => {
    await withHeartbeat(async () => {
      const ada = await arrive();
      await waitFor(ada, (m) => m.type === 'broadcast');

      admins.add(ada.userId);

      await expect
        .poll(() => broadcasts(ada).map((call) => call?.canSpeak), {
          timeout: 3_000,
        })
        .toEqual([false, true]);
      await expect
        .poll(() => removedFor(ada, 'broadcast'))
        .toEqual([`broadcast:${COHORT}`]);
      await leave(ada);
    });
  });

  it('tries a removal LiveKit refused again at the next heartbeat, until it takes', async () => {
    await withHeartbeat(async () => {
      const ada = await arrive();
      const { call } = await waitFor(ada, (m) => m.type === 'broadcast');
      refusals.left = 2;

      await leave(ada);

      await expect
        .poll(() => removedFor(ada, 'broadcast'), { timeout: 5_000 })
        .toEqual([(call as { room: string }).room]);
      expect(refusals.seen).toBeGreaterThanOrEqual(1);
    });
  });

  it('takes the token to speak away, at the next heartbeat, from somebody no longer an admin', async () => {
    await withHeartbeat(async () => {
      const admin = await arrive({ admin: true });
      await waitFor(admin, (m) => m.type === 'broadcast');

      admins.delete(admin.userId);

      await expect
        .poll(() => broadcasts(admin).map((call) => call?.canSpeak), {
          timeout: 3_000,
        })
        .toEqual([true, false]);
      // Taken out of the room under the identity that could speak.
      await expect
        .poll(() => removedFor(admin, 'broadcast'))
        .toEqual([`broadcast:${COHORT}`]);
      // And that identity's tokens revoked, the one to speak included, so
      // it cannot rejoin with it.
      const speaking = claimsOf(
        (broadcasts(admin)[0] as { token: string }).token,
      );
      const removal = removed.find(({ identity }) => identity === speaking.sub);
      expect(Number(removal?.revokeTokenTs)).toBeGreaterThan(speaking.nbf);
      await leave(admin);
    });
  });
});

describe('staff muting somebody', () => {
  const mute = (conn: Conn, userId: string) =>
    conn.ws.send(JSON.stringify({ type: 'mute', userId }));

  it('lets an admin switch off somebody’s microphone in their call, and tells them both', async () => {
    const admin = await arrive({ admin: true });
    const ada = await arrive();
    const { call } = await waitFor(ada, (m) => m.type === 'call');
    const { room, token } = call as { room: string; token: string };

    mute(admin, ada.userId);

    const told = await waitFor(ada, (m) => m.type === 'staffAction');
    expect(told).toEqual({
      type: 'staffAction',
      action: 'muted',
      userId: ada.userId,
      by: admin.userId,
      spaceKey: DEFAULT_SPACE_KEY,
      until: null,
      player: null,
    });
    await expect(
      waitFor(admin, (m) => m.type === 'staffAction'),
    ).resolves.toEqual(told);
    expect(mutes).toEqual([
      { room, identity: claimsOf(token).sub, trackSid: 'TR_mic', muted: true },
    ]);
    await leave(admin, ada);
  });

  it('refuses to mute somebody in no call', async () => {
    spaces.delete(DEFAULT_SPACE_KEY);
    await world.gateway.spacesChanged();
    const admin = await arrive({ admin: true });
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'call');

    mute(admin, ada.userId);

    await expect(
      waitFor(admin, (m) => m.type === 'error'),
    ).resolves.toMatchObject({ message: 'they are in no call' });
    await leave(admin, ada);
  });

  it('says so, and tells them nothing, when their microphone is off already', async () => {
    const admin = await arrive({ admin: true });
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'call');
    lookups.micOff = true;

    mute(admin, ada.userId);

    await expect(
      waitFor(admin, (m) => m.type === 'error'),
    ).resolves.toMatchObject({ message: 'their microphone is not on' });
    expect(mutes).toEqual([]);
    expect(ada.messages.some((m) => m.type === 'staffAction')).toBe(false);
    await leave(admin, ada);
  });

  it('says they are not in the call when they never joined it', async () => {
    const admin = await arrive({ admin: true });
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'call');
    lookups.absent = true;

    mute(admin, ada.userId);

    await expect(
      waitFor(admin, (m) => m.type === 'error'),
    ).resolves.toMatchObject({ message: 'they are not in the call' });
    expect(mutes).toEqual([]);
    expect(ada.messages.some((m) => m.type === 'staffAction')).toBe(false);
    await leave(admin, ada);
  });

  it('says to try again when the media server cannot be reached', async () => {
    const admin = await arrive({ admin: true });
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'call');
    lookups.failing = true;

    mute(admin, ada.userId);

    await expect(
      waitFor(admin, (m) => m.type === 'error'),
    ).resolves.toMatchObject({ message: 'could not mute them, try again' });
    expect(ada.messages.some((m) => m.type === 'staffAction')).toBe(false);
    await leave(admin, ada);
  });

  it('refuses anybody who is not staff, and mutes nothing', async () => {
    const grace = await arrive();
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'call');

    mute(grace, ada.userId);

    await expect(
      waitFor(grace, (m) => m.type === 'error'),
    ).resolves.toMatchObject({
      code: 'NOT_ALLOWED',
      message: 'you may not mute them',
    });
    expect(mutes).toEqual([]);
    await leave(grace, ada);
  });
});

describe('staff removing somebody', () => {
  it('takes them out of the space’s call and hands them the corridor’s', async () => {
    const admin = await arrive({ admin: true });
    const ada = await arrive();
    for (const seq of [1, 2, 3]) await step(admin, 'right', seq);
    for (const seq of [1, 2, 3]) await step(ada, 'right', seq);
    await expect.poll(() => calls(ada)).toHaveLength(2);
    const library = calls(ada)[1]?.room as string;

    admin.ws.send(
      JSON.stringify({ type: 'removeFromSpace', userId: ada.userId }),
    );

    await expect
      .poll(() => calls(ada).at(-1)?.room)
      .toEqual(expect.stringContaining(CORRIDOR));
    await expect.poll(() => removedFor(ada)).toContain(library);
    await leave(admin, ada);
  });
});

describe('keeping calls current', () => {
  it('tells somebody walking out of a proximity space that nobody is near any more', async () => {
    // Wide enough that grace is still in range at the library's door.
    spaces.set(DEFAULT_SPACE_KEY, space(CORRIDOR, 'proximity', 3));
    await world.gateway.spacesChanged();
    const ada = await arrive();
    const grace = await arrive();
    await expect.poll(() => nearbyLists(ada).at(-1)).toEqual([grace.userId]);

    await step(ada, 'right', 1);
    await step(ada, 'right', 2);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(nearbyLists(ada).at(-1)).toEqual([grace.userId]);
    await step(ada, 'right', 3);

    await expect.poll(() => nearbyLists(ada).at(-1)).toEqual([]);
    await leave(ada, grace);
  });

  it('hands out a call without a step once the space has a row', async () => {
    spaces.delete(DEFAULT_SPACE_KEY);
    await world.gateway.spacesChanged();
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'call');
    expect(calls(ada)).toEqual([null]);

    spaces.set(DEFAULT_SPACE_KEY, space(CORRIDOR, 'proximity'));
    await world.gateway.spacesChanged();

    await expect
      .poll(() => calls(ada).at(-1)?.room)
      .toEqual(expect.stringContaining(CORRIDOR));
    await leave(ada);
  });

  it('hands out a new call when the space’s hearing changes', async () => {
    const ada = await arrive();
    await waitFor(ada, (m) => m.type === 'call');

    spaces.set(DEFAULT_SPACE_KEY, space(CORRIDOR, 'boundary'));
    await world.gateway.spacesChanged();

    await expect
      .poll(() => calls(ada).map((call) => call?.hearing))
      .toEqual(['proximity', 'room']);
    await leave(ada);
  });

  it('leaves people in their calls when world shuts down', async () => {
    const own = await buildWorld({
      env,
      accounts,
      presence: new MemoryPresenceStore(),
      map,
    });
    await own.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = own.app.server.address() as AddressInfo;
    const saved = url;
    url = `ws://127.0.0.1:${port}/socket?cohortId=${COHORT}`;
    try {
      const ada = await arrive();
      await waitFor(ada, (m) => m.type === 'call');
      const closed = new Promise((resolve) => ada.ws.on('close', resolve));

      await own.gateway.stop();
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(removedFor(ada)).toEqual([]);
      expect(removedFor(ada, 'broadcast')).toEqual([]);
    } finally {
      url = saved;
      await own.app.close();
    }
  });
});

describe('nearby after a map reload', () => {
  /**
   * A nudge can move somebody without a step, so nothing adds them to the
   * move tick. The correction itself has to make the cohort's lists stale.
   */
  it('drops somebody the new map moved out of hearing range', async () => {
    // Ada starts on the spawn at (4, 3); Bob starts there too and is placed
    // one tile away, so an initial tick before the placement cannot empty the
    // lists: the two are in range either way.
    const start = mapWith('v1', { x: 4, y: 3 }, ALL_TILES);
    // Bob's tile becomes a wall. Up and down are walls too, so the nearest
    // floor is (2, 3), two tiles from Ada at (4, 3): past radius x hysteresis.
    const next = mapWith(
      'v2',
      { x: 4, y: 3 },
      ALL_TILES.filter((tile) => !(tile.x === 3 && tile.y >= 2 && tile.y <= 4)),
    );

    await withReloadableMap(start, next, async (own) => {
      const ada = await arrive();
      const bob = await arrive();
      own.gateway.players.place(
        { userId: bob.userId, cohortId: COHORT },
        { x: 3, y: 3 },
      );

      await expect.poll(() => nearbyOf(ada)).toEqual([bob.userId]);
      await expect.poll(() => nearbyOf(bob)).toEqual([ada.userId]);

      publishedKey = 'campus';
      await own.gateway.mapPublished('campus');
      expect(start.version).toBe('v2');
      expect(
        own.gateway.players.get({ userId: bob.userId, cohortId: COHORT }),
      ).toMatchObject({ x: 2, y: 3 });

      await expect.poll(() => nearbyOf(ada), { timeout: 2_000 }).toEqual([]);
      await expect.poll(() => nearbyOf(bob), { timeout: 2_000 }).toEqual([]);
      await leave(ada, bob);
    });
  });

  /** The other direction: a nudge brings somebody within the radius. */
  it('adds somebody the new map moved into hearing range', async () => {
    // Ada stands at (2, 0). Cara's tile becomes a wall and every neighbour is
    // walled off, so the nearest floor is Ada's tile, two steps away.
    const start = mapWith('v1', { x: 4, y: 4 }, ALL_TILES);
    const next = mapWith('v2', { x: 4, y: 4 }, [
      { x: 2, y: 0 },
      { x: 4, y: 4 },
    ]);

    await withReloadableMap(start, next, async (own) => {
      const ada = await arrive();
      own.gateway.players.place(
        { userId: ada.userId, cohortId: COHORT },
        { x: 2, y: 0 },
      );
      const cara = await arrive();
      own.gateway.players.place(
        { userId: cara.userId, cohortId: COHORT },
        { x: 0, y: 0 },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(nearbyOf(ada)).toEqual([]);
      expect(nearbyOf(cara)).toEqual([]);

      publishedKey = 'campus';
      await own.gateway.mapPublished('campus');
      expect(start.version).toBe('v2');
      expect(
        own.gateway.players.get({ userId: cara.userId, cohortId: COHORT }),
      ).toMatchObject({ x: 2, y: 0 });

      await expect
        .poll(() => nearbyOf(ada), { timeout: 2_000 })
        .toEqual([cara.userId]);
      await expect
        .poll(() => nearbyOf(cara), { timeout: 2_000 })
        .toEqual([ada.userId]);
      await leave(ada, cara);
    });
  });
});
