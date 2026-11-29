import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateCrashPoint, MAX_CRASH_POINT } from './src/data/mockRounds.ts';
import {
  flightSecForMultiplier,
  MAXBET_WAITING_MS,
  multiplierAtFlightSec,
} from './src/services/maxbetLive.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const RTDB_URL = 'https://mrwan-dd795-default-rtdb.firebaseio.com';
const ENGINE_CLIENT_ID = 'server-engine';
const CRASH_PAUSE_MS = 2200;
const GLOBAL_EPOCH_MS = Date.UTC(2026, 10, 15, 0, 0, 0);

type GamePhase = 'waiting' | 'flight' | 'crashed';

interface PredictionSignal {
  crashPoint: number;
  roundNumber?: number;
  token: string;
}

interface EngineState {
  roundNumber: number;
  phase: GamePhase;
  crashPoint: number;
  roundStartedAt: number;
  flightStartedAt: number;
  crashedAt: number;
  updatedAt: number;
}

let isDatabaseOpen = true;
let pendingOverride: PredictionSignal | null = null;
const consumedOverrideTokens = new Set<string>();
const MAX_TRACKED_TOKENS = 120;

let engineState: EngineState = (() => {
  const now = Date.now();
  const cycleMs = 20000;
  const sinceEpoch = Math.max(0, now - GLOBAL_EPOCH_MS);
  const estRound = 1320 + Math.floor(sinceEpoch / cycleMs);
  return {
    roundNumber: estRound,
    phase: 'waiting',
    crashPoint: generateCrashPoint(),
    roundStartedAt: now,
    flightStartedAt: now + MAXBET_WAITING_MS,
    crashedAt: 0,
    updatedAt: now,
  };
})();

function rememberToken(token: string) {
  consumedOverrideTokens.add(token);
  if (consumedOverrideTokens.size > MAX_TRACKED_TOKENS) {
    const first = consumedOverrideTokens.values().next().value;
    if (typeof first === 'string') {
      consumedOverrideTokens.delete(first);
    }
  }
}

function clampCrashPoint(val: number): number {
  if (!Number.isFinite(val)) return 1;
  return Number(Math.min(MAX_CRASH_POINT, Math.max(1, val)).toFixed(2));
}

function parsePredictionRaw(
  raw: unknown,
  sourcePath: string
): PredictionSignal | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'number' || typeof raw === 'string') {
    const val = Number(raw);
    if (Number.isFinite(val) && val >= 1 && val <= 10000) {
      const crashPoint = Number(val.toFixed(2));
      return { crashPoint, token: `${sourcePath}:${crashPoint}` };
    }
    return null;
  }

  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const candidate =
      obj.crashPoint ?? obj.multiplier ?? obj.value ?? obj.odd ?? obj.point;
    const val = Number(candidate);
    if (!Number.isFinite(val) || val < 1 || val > 10000) {
      return null;
    }
    const crashPoint = Number(val.toFixed(2));
    const roundCandidate = Number(obj.roundNumber ?? obj.round);
    const roundNumber =
      Number.isFinite(roundCandidate) && roundCandidate > 0
        ? Math.round(roundCandidate)
        : undefined;
    const updatedAt = obj.updatedAt ?? obj.timestamp ?? '';
    return {
      crashPoint,
      roundNumber,
      token: `${sourcePath}:${crashPoint}:${roundNumber ?? ''}:${String(updatedAt)}`,
    };
  }

  return null;
}

async function rtdbGet(
  dbPath: string
): Promise<{ status: number; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${RTDB_URL}/${dbPath}.json`, {
      signal: controller.signal,
    });
    if (!res.ok) {
      return { status: res.status, data: null };
    }
    const data = (await res.json()) as unknown;
    return { status: res.status, data };
  } catch {
    return { status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function rtdbPut(dbPath: string, payload: unknown): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${RTDB_URL}/${dbPath}.json`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return res.status;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

async function publishWaitingRound(state: EngineState): Promise<void> {
  if (!isDatabaseOpen) return;
  const now = Date.now();
  const [curStatus] = await Promise.all([
    rtdbPut('crash/current', {
      roundNumber: state.roundNumber,
      phase: 'waiting',
      crashPoint: state.crashPoint,
      roundStartedAt: state.roundStartedAt,
      flightStartedAt: state.flightStartedAt,
      updatedAt: now,
      clientId: ENGINE_CLIENT_ID,
    }),
    rtdbPut('crash/prediction', {
      roundNumber: state.roundNumber,
      crashPoint: state.crashPoint,
      updatedAt: now,
    }),
  ]);
  if (curStatus === 401 || curStatus === 403) {
    isDatabaseOpen = false;
  }
}

async function publishFlightRound(state: EngineState): Promise<void> {
  if (!isDatabaseOpen) return;
  const status = await rtdbPut('crash/current', {
    roundNumber: state.roundNumber,
    phase: 'flight',
    crashPoint: state.crashPoint,
    roundStartedAt: state.roundStartedAt,
    flightStartedAt: state.flightStartedAt,
    updatedAt: Date.now(),
    clientId: ENGINE_CLIENT_ID,
  });
  if (status === 401 || status === 403) {
    isDatabaseOpen = false;
  }
}

async function publishCrashedRound(state: EngineState): Promise<void> {
  if (!isDatabaseOpen) return;
  const now = Date.now();
  const [curStatus] = await Promise.all([
    rtdbPut('crash/current', {
      roundNumber: state.roundNumber,
      phase: 'crashed',
      crashPoint: state.crashPoint,
      roundStartedAt: state.roundStartedAt,
      flightStartedAt: state.flightStartedAt,
      updatedAt: now,
      clientId: ENGINE_CLIENT_ID,
    }),
    rtdbPut(`crash/history/${state.roundNumber}`, {
      roundNumber: state.roundNumber,
      crashPoint: state.crashPoint,
      crashedAt: now,
    }),
  ]);
  if (curStatus === 401 || curStatus === 403) {
    isDatabaseOpen = false;
  }
}

function consumeOverrideForRound(roundNumber: number): number | null {
  if (!pendingOverride) return null;
  if (consumedOverrideTokens.has(pendingOverride.token)) {
    pendingOverride = null;
    return null;
  }
  if (
    pendingOverride.roundNumber !== undefined &&
    pendingOverride.roundNumber !== roundNumber
  ) {
    return null;
  }
  const val = clampCrashPoint(pendingOverride.crashPoint);
  rememberToken(pendingOverride.token);
  pendingOverride = null;
  return val;
}

async function pollFirebaseControlAndOverrides(): Promise<void> {
  const crashRes = await rtdbGet('crash');
  if (crashRes.status === 401 || crashRes.status === 403) {
    isDatabaseOpen = false;
    return;
  }
  if (crashRes.status === 200) {
    const val = crashRes.data;
    const disabled =
      val === false ||
      (typeof val === 'object' &&
        val !== null &&
        ((val as Record<string, unknown>).enabled === false ||
          (val as Record<string, unknown>).active === false ||
          (val as Record<string, unknown>).predictionsEnabled === false));

    const wasClosed = !isDatabaseOpen;
    isDatabaseOpen = !disabled;
    if (disabled) return;

    if (wasClosed) {
      const now = Date.now();
      engineState = {
        ...engineState,
        roundNumber: engineState.roundNumber + 1,
        phase: 'waiting',
        crashPoint: generateCrashPoint(),
        roundStartedAt: now,
        flightStartedAt: now + MAXBET_WAITING_MS,
        crashedAt: 0,
        updatedAt: now,
      };
      void publishWaitingRound(engineState);
    }

    if (typeof val === 'object' && val !== null) {
      const obj = val as Record<string, unknown>;
      for (const subKey of ['override', 'nextPrediction'] as const) {
        const parsed = parsePredictionRaw(obj[subKey], `crash/${subKey}`);
        if (parsed && !consumedOverrideTokens.has(parsed.token)) {
          await handleIncomingSignal(parsed);
        }
      }
    }
  }

  for (const p of ['predictions/next', 'predictions/current'] as const) {
    const res = await rtdbGet(p);
    if (res.status === 200 && res.data !== null) {
      const parsed = parsePredictionRaw(res.data, p);
      if (parsed && !consumedOverrideTokens.has(parsed.token)) {
        await handleIncomingSignal(parsed);
      }
    }
  }
}

async function handleIncomingSignal(signal: PredictionSignal): Promise<void> {
  if (!isDatabaseOpen) return;
  if (
    signal.roundNumber !== undefined &&
    signal.roundNumber < engineState.roundNumber
  ) {
    return;
  }
  if (
    engineState.phase === 'waiting' &&
    (signal.roundNumber === undefined ||
      signal.roundNumber === engineState.roundNumber)
  ) {
    rememberToken(signal.token);
    const nextPoint = clampCrashPoint(signal.crashPoint);
    if (nextPoint !== engineState.crashPoint) {
      engineState.crashPoint = nextPoint;
      engineState.updatedAt = Date.now();
      await publishWaitingRound(engineState);
    }
    return;
  }
  pendingOverride = signal;
}

async function initializeRoundEngine(): Promise<void> {
  const crashRes = await rtdbGet('crash');
  if (crashRes.status === 401 || crashRes.status === 403) {
    isDatabaseOpen = false;
    return;
  }
  if (crashRes.status === 200 && crashRes.data !== null) {
    const val = crashRes.data;
    const disabled =
      val === false ||
      (typeof val === 'object' &&
        val !== null &&
        ((val as Record<string, unknown>).enabled === false ||
          (val as Record<string, unknown>).active === false ||
          (val as Record<string, unknown>).predictionsEnabled === false));
    isDatabaseOpen = !disabled;

    if (typeof val === 'object' && val !== null) {
      const cur = (val as Record<string, unknown>).current as
        | Record<string, unknown>
        | undefined;
      if (cur && typeof cur === 'object') {
        const rNum = Number(cur.roundNumber);
        const cp = Number(cur.crashPoint);
        const rStart = Number(cur.roundStartedAt);
        const now = Date.now();
        if (
          Number.isFinite(rNum) &&
          rNum >= 1 &&
          Number.isFinite(cp) &&
          cp >= 1 &&
          Number.isFinite(rStart) &&
          rStart > 0 &&
          now - rStart <= 15 * 60 * 1000
        ) {
          const nextRound = Math.round(rNum) + 1;
          engineState = {
            roundNumber: nextRound,
            phase: 'waiting',
            crashPoint: generateCrashPoint(),
            roundStartedAt: now,
            flightStartedAt: now + MAXBET_WAITING_MS,
            crashedAt: 0,
            updatedAt: now,
          };
          await publishWaitingRound(engineState);
          return;
        }
      }
    }
  }

  if (isDatabaseOpen) {
    await publishWaitingRound(engineState);
  }
}

function startRoundEngineLoop() {
  void initializeRoundEngine();

  let controlBusy = false;
  setInterval(() => {
    if (controlBusy) return;
    controlBusy = true;
    void pollFirebaseControlAndOverrides().finally(() => {
      controlBusy = false;
    });
  }, 2000);

  setInterval(() => {
    if (!isDatabaseOpen) return;
    const now = Date.now();

    if (engineState.phase === 'waiting') {
      if (now >= engineState.flightStartedAt) {
        const overridePoint = consumeOverrideForRound(engineState.roundNumber);
        if (overridePoint !== null) {
          engineState.crashPoint = overridePoint;
        }
        engineState.phase = 'flight';
        engineState.updatedAt = now;
        void publishFlightRound(engineState);
      }
      return;
    }

    if (engineState.phase === 'flight') {
      const flightDurationMs =
        flightSecForMultiplier(Math.max(1.01, engineState.crashPoint)) * 1000;
      if (now - engineState.flightStartedAt >= flightDurationMs) {
        engineState.phase = 'crashed';
        engineState.crashedAt = now;
        engineState.updatedAt = now;
        void publishCrashedRound(engineState);
      }
      return;
    }

    if (engineState.phase === 'crashed') {
      if (now - engineState.crashedAt >= CRASH_PAUSE_MS) {
        const nextRound = engineState.roundNumber + 1;
        const overridePoint = consumeOverrideForRound(nextRound);
        engineState = {
          roundNumber: nextRound,
          phase: 'waiting',
          crashPoint: overridePoint ?? generateCrashPoint(),
          roundStartedAt: now,
          flightStartedAt: now + MAXBET_WAITING_MS,
          crashedAt: 0,
          updatedAt: now,
        };
        void publishWaitingRound(engineState);
      }
    }
  }, 100);
}

async function startServer() {
  const app = express();
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      predictionsEnabled: isDatabaseOpen,
      roundNumber: engineState.roundNumber,
      phase: engineState.phase,
    });
  });

  app.get('/api/round', (_req, res) => {
    const now = Date.now();
    const liveMultiplier =
      engineState.phase === 'waiting'
        ? 1.0
        : engineState.phase === 'flight'
          ? Math.min(
              MAX_CRASH_POINT,
              Math.floor(
                multiplierAtFlightSec(
                  Math.max(0, (now - engineState.flightStartedAt) / 1000)
                ) * 100
              ) / 100
            )
          : engineState.crashPoint;

    res.json({
      predictionsEnabled: isDatabaseOpen,
      roundNumber: engineState.roundNumber,
      phase: engineState.phase,
      crashPoint: isDatabaseOpen ? engineState.crashPoint : null,
      roundStartedAt: engineState.roundStartedAt,
      flightStartedAt: engineState.flightStartedAt,
      liveMultiplier,
      serverNow: now,
    });
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found');
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MaxBet server listening on http://0.0.0.0:${PORT}`);
    startRoundEngineLoop();
  });
}

void startServer();
