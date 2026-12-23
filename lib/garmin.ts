import { GarminConnect } from "garmin-connect";
import { loadGarminTokens, saveGarminTokens } from "./garminTokens";
import { cacheGetOrSet, cacheGetOrSetSwr } from "./kv";
import { addDays, formatTrainingDay, garminLibDate, parseTrainingDay, pastDays, today } from "./trainingDay";

let _client: GarminConnect | null = null;
let _displayName: string | null = null;

async function getClient(): Promise<GarminConnect> {
  if (_client) return _client;
  const tokens = await loadGarminTokens();
  if (!tokens) throw new Error("Garmin not connected");
  const client = new GarminConnect({ username: "", password: "" });
  client.loadToken(tokens.oauth1, tokens.oauth2);
  _client = client;
  return client;
}

/**
 * Many Garmin endpoints accept the user's displayName in the path. Cache it
 * once per cold start to avoid an extra round-trip per call.
 */
async function displayName(c: GarminConnect): Promise<string | null> {
  if (_displayName) return _displayName;
  try {
    const profile = (await c.getUserProfile()) as { displayName?: string };
    _displayName = profile?.displayName ?? null;
  } catch {
    _displayName = null;
  }
  return _displayName;
}

/** Persist any token refresh that happened during use. */
async function persist(client: GarminConnect): Promise<void> {
  try {
    const fresh = client.exportToken();
    if (fresh?.oauth1 && fresh?.oauth2) await saveGarminTokens(fresh);
  } catch {
    // ignore
  }
}

export async function loginAndSaveGarmin(username: string, password: string): Promise<void> {
  const client = new GarminConnect({ username, password });
  await client.login(username, password);
  const tokens = client.exportToken();
  await saveGarminTokens(tokens);
  _client = client;
}

/** Shared, token-backed Garmin client for the activity adapter (lib/garminActivities.ts). */
export { getClient as getGarminClient, persist as persistGarminTokens };

export type GarminDailySummary = {
  date: string;
  steps: number | null;
  sleepHours: number | null;
  restingHR: number | null;
  /** Hora local (HH:MM) a la que empezó el sueño que termina este día (convención Garmin). */
  sleepStart?: string | null;
};

async function getGarminDailySummary(date: Date): Promise<GarminDailySummary> {
  const c = await getClient();
  const dateStr = formatTrainingDay(date);

  // getSteps() de la librería devuelve los pasos desplazados un día → se usa usersummary (correcto)
  const [steps, sleep, hr] = await Promise.allSettled([
    getGarminDailyFull(date).then((f) => f?.totalSteps ?? null),
    c.getSleepData(garminLibDate(date)),
    c.getHeartRate(garminLibDate(date)),
  ]);

  await persist(c);

  return {
    date: dateStr,
    steps: steps.status === "fulfilled" ? steps.value : null,
    sleepHours:
      sleep.status === "fulfilled" && (sleep.value as { dailySleepDTO?: { sleepTimeSeconds?: number } })?.dailySleepDTO?.sleepTimeSeconds
        ? Math.round(
            ((sleep.value as { dailySleepDTO: { sleepTimeSeconds: number } }).dailySleepDTO
              .sleepTimeSeconds /
              3600) *
              10
          ) / 10
        : null,
    restingHR:
      hr.status === "fulfilled" && (hr.value as { restingHeartRate?: number })?.restingHeartRate
        ? (hr.value as { restingHeartRate: number }).restingHeartRate
        : null,
    sleepStart: (() => {
      // sleepStartTimestampLocal: milisegundos de la hora local codificada como UTC
      const ms = sleep.status === "fulfilled"
        ? (sleep.value as { dailySleepDTO?: { sleepStartTimestampLocal?: number } })?.dailySleepDTO?.sleepStartTimestampLocal
        : undefined;
      return typeof ms === "number" ? new Date(ms).toISOString().slice(11, 16) : null;
    })(),
  };
}

export async function getGarminWeekSummary(): Promise<GarminDailySummary[]> {
  const end = today();
  return cacheGetOrSet(`garmin:week:v3:${formatTrainingDay(end)}`, 30 * 60, async () => {
    const dates = pastDays(7, end);
    const results = await Promise.allSettled(dates.map((d) => getGarminDailySummary(d)));
    return results.map((r, i) =>
      r.status === "fulfilled"
        ? r.value
        : {
            date: formatTrainingDay(dates[i]),
            steps: null,
            sleepHours: null,
            restingHR: null,
            sleepStart: null,
          }
    );
  });
}

/* -------------------------------------------------------------------------- */
/* Extended Garmin endpoints (unofficial — defensive, returns null on error). */
/* -------------------------------------------------------------------------- */

const GARMIN_API_BASE = "https://connectapi.garmin.com";

async function tryGet<T>(c: GarminConnect, path: string): Promise<T | null> {
  const url = path.startsWith("http") ? path : `${GARMIN_API_BASE}${path}`;
  try {
    return (await c.get<T>(url)) ?? null;
  } catch (e) {
    console.warn(`[garmin] GET ${url} failed:`, (e as Error).message);
    return null;
  }
}

type IntradayPoint = { ts: number; value: number };

function pairsToPoints(arr: unknown): IntradayPoint[] {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p) => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number")
    .map((p) => ({ ts: p[0] as number, value: p[1] as number }));
}

type StressDay = {
  date: string;
  avg: number | null;
  max: number | null;
  intraday: IntradayPoint[];
};

async function getGarminStress(date: Date): Promise<StressDay> {
  const c = await getClient();
  const dateStr = formatTrainingDay(date);
  const data = await tryGet<{
    avgStressLevel?: number;
    maxStressLevel?: number;
    stressValuesArray?: [number, number][];
  }>(c, `/wellness-service/wellness/dailyStress/${dateStr}`);
  await persist(c);
  return {
    date: dateStr,
    avg: data?.avgStressLevel ?? null,
    max: data?.maxStressLevel ?? null,
    intraday: pairsToPoints(data?.stressValuesArray).filter((p) => p.value >= 0),
  };
}

type BodyBatteryDay = {
  date: string;
  start: number | null;
  end: number | null;
  charged: number | null;
  drained: number | null;
  intraday: IntradayPoint[];
};

async function getGarminBodyBattery(date: Date): Promise<BodyBatteryDay> {
  const c = await getClient();
  const dateStr = formatTrainingDay(date);
  const data = await tryGet<{
    bodyBatteryValuesArray?: Array<[number, string | null, number | null, number | null]>;
    bodyBatteryValueDescriptorsDTOList?: Array<{ bodyBatteryValueDescriptorIndex: number; bodyBatteryValueDescriptorKey: string }>;
  }>(c, `/wellness-service/wellness/dailyStress/${dateStr}`);
  await persist(c);

  const descriptors = data?.bodyBatteryValueDescriptorsDTOList ?? [];
  const levelIdx = descriptors.find((d) => d.bodyBatteryValueDescriptorKey === "bodyBatteryLevel")?.bodyBatteryValueDescriptorIndex ?? 2;

  const rows = Array.isArray(data?.bodyBatteryValuesArray) ? data.bodyBatteryValuesArray : [];
  const points: IntradayPoint[] = rows
    .filter((row) => Array.isArray(row) && typeof row[0] === "number" && typeof row[levelIdx] === "number")
    .map((row) => ({ ts: row[0] as number, value: row[levelIdx] as number }));

  const charged = points.length
    ? points.reduce((sum, p, i) => (i === 0 ? 0 : sum + Math.max(0, p.value - points[i - 1].value)), 0)
    : null;
  const drained = points.length
    ? points.reduce((sum, p, i) => (i === 0 ? 0 : sum + Math.max(0, points[i - 1].value - p.value)), 0)
    : null;

  return {
    date: dateStr,
    start: points[0]?.value ?? null,
    end: points[points.length - 1]?.value ?? null,
    charged,
    drained,
    intraday: points,
  };
}

export type HRVDay = {
  date: string;
  lastNightAvg: number | null;
  weeklyAvg: number | null;
  status: string | null; // BALANCED, UNBALANCED, LOW, POOR, NONE
  baseline: { lowUpper: number | null; balancedLow: number | null; balancedUpper: number | null };
};

async function getGarminHRV(date: Date): Promise<HRVDay> {
  const c = await getClient();
  const dateStr = formatTrainingDay(date);
  const data = await tryGet<{
    hrvSummary?: {
      lastNightAvg?: number;
      weeklyAvg?: number;
      status?: string;
      baseline?: {
        lowUpper?: number;
        balancedLow?: number;
        balancedUpper?: number;
        markerValue?: number;
      };
    };
  }>(c, `/hrv-service/hrv/${dateStr}`);
  await persist(c);
  const s = data?.hrvSummary;
  return {
    date: dateStr,
    lastNightAvg: s?.lastNightAvg ?? null,
    weeklyAvg: s?.weeklyAvg ?? null,
    status: s?.status ?? null,
    baseline: {
      lowUpper: s?.baseline?.lowUpper ?? null,
      balancedLow: s?.baseline?.balancedLow ?? null,
      balancedUpper: s?.baseline?.balancedUpper ?? null,
    },
  };
}

type ReadinessDay = {
  date: string;
  score: number | null;
  level: string | null;
  feedbackLong: string | null;
  factors: { sleep: number | null; recovery: number | null; hrv: number | null; acuteLoad: number | null };
};

async function getGarminReadiness(date: Date): Promise<ReadinessDay> {
  const c = await getClient();
  const dateStr = formatTrainingDay(date);
  const data = await tryGet<
    Array<{
      score?: number;
      level?: string;
      feedbackLong?: string;
      sleepScore?: number;
      recoveryTime?: number;
      hrvWeeklyAverage?: number;
      acuteLoad?: number;
    }>
  >(c, `/metrics-service/metrics/trainingreadiness/${dateStr}`);
  await persist(c);
  const r = Array.isArray(data) ? data[0] : null;
  return {
    date: dateStr,
    score: r?.score ?? null,
    level: r?.level ?? null,
    feedbackLong: r?.feedbackLong ?? null,
    factors: {
      sleep: r?.sleepScore ?? null,
      recovery: r?.recoveryTime ?? null,
      hrv: r?.hrvWeeklyAverage ?? null,
      acuteLoad: r?.acuteLoad ?? null,
    },
  };
}

export type DailyFull = {
  date: string;
  totalSteps: number | null;
  stepGoal: number | null;
  totalDistanceMeters: number | null;
  activeKilocalories: number | null;
  bmrKilocalories: number | null;
  floorsAscended: number | null;
  intensityMinutes: number | null;
  vigorousIntensityMinutes: number | null;
  moderateIntensityMinutes: number | null;
  averageStressLevel: number | null;
  bodyBatteryHighestValue: number | null;
  bodyBatteryLowestValue: number | null;
  restingHeartRate: number | null;
  minHeartRate: number | null;
  maxHeartRate: number | null;
  averageSpo2: number | null;
  lowestSpo2: number | null;
  latestSpo2: number | null;
  bodyBatteryChargedValue: number | null;
  bodyBatteryDrainedValue: number | null;
};

async function getGarminDailyFull(date: Date): Promise<DailyFull> {
  const c = await getClient();
  const dateStr = formatTrainingDay(date);
  const name = await displayName(c);

  // Try displayName-scoped path first (current Garmin API), fall back to the
  // older path-less form if the profile lookup failed.
  const path = name
    ? `/usersummary-service/usersummary/daily/${name}?calendarDate=${dateStr}`
    : `/usersummary-service/usersummary/daily?calendarDate=${dateStr}`;
  const data = await tryGet<Record<string, unknown>>(c, path);
  await persist(c);
  const get = <T>(k: string): T | null => (data?.[k] as T | undefined) ?? null;
  return {
    date: dateStr,
    totalSteps: get<number>("totalSteps"),
    stepGoal: get<number>("dailyStepGoal"),
    totalDistanceMeters: get<number>("totalDistanceMeters"),
    activeKilocalories: get<number>("activeKilocalories"),
    bmrKilocalories: get<number>("bmrKilocalories"),
    floorsAscended: get<number>("floorsAscended"),
    intensityMinutes: get<number>("intensityMinutes"),
    vigorousIntensityMinutes: get<number>("vigorousIntensityMinutes"),
    moderateIntensityMinutes: get<number>("moderateIntensityMinutes"),
    averageStressLevel: get<number>("averageStressLevel"),
    bodyBatteryHighestValue: get<number>("bodyBatteryHighestValue"),
    bodyBatteryLowestValue: get<number>("bodyBatteryLowestValue"),
    restingHeartRate: get<number>("restingHeartRate"),
    minHeartRate: get<number>("minHeartRate"),
    maxHeartRate: get<number>("maxHeartRate"),
    averageSpo2: get<number>("averageSpo2"),
    lowestSpo2: get<number>("lowestSpo2"),
    latestSpo2: get<number>("latestSpo2"),
    bodyBatteryChargedValue: get<number>("bodyBatteryChargedValue"),
    bodyBatteryDrainedValue: get<number>("bodyBatteryDrainedValue"),
  };
}

export type SleepLevelPoint = {
  start: number;
  end: number;
  level: number;
};

export type SleepStages = {
  date: string;
  totalHours: number | null;
  deepHours: number | null;
  lightHours: number | null;
  remHours: number | null;
  awakeHours: number | null;
  sleepScore: number | null;
  avgSleepHR: number | null;
  avgRespiration: number | null;
  startTs: number | null;
  endTs: number | null;
  intraday: SleepLevelPoint[];
};

async function getGarminSleepStages(date: Date): Promise<SleepStages> {
  const c = await getClient();
  const sleep = await c.getSleepData(garminLibDate(date)).catch(() => null);
  await persist(c);
  const dateStr = formatTrainingDay(date);
  const empty: SleepStages = {
    date: dateStr,
    totalHours: null,
    deepHours: null,
    lightHours: null,
    remHours: null,
    awakeHours: null,
    sleepScore: null,
    avgSleepHR: null,
    avgRespiration: null,
    startTs: null,
    endTs: null,
    intraday: [],
  };
  if (!sleep) return empty;
  const dto = sleep.dailySleepDTO as unknown as {
    sleepTimeSeconds?: number;
    deepSleepSeconds?: number;
    lightSleepSeconds?: number;
    remSleepSeconds?: number;
    awakeSleepSeconds?: number;
    sleepStartTimestampGMT?: number;
    sleepEndTimestampGMT?: number;
    sleepScores?: { overall?: { value?: number } };
    averageRespirationValue?: number;
  };
  const toH = (s: number | undefined) =>
    s === undefined ? null : Math.round((s / 3600) * 10) / 10;
  const hr = sleep.sleepHeartRate as Array<{ value: number }> | undefined;
  const avgHR =
    hr && hr.length > 0
      ? Math.round(hr.reduce((sum, p) => sum + p.value, 0) / hr.length)
      : null;
  const levels = (sleep.sleepLevels as Array<{
    startGMT: string;
    endGMT: string;
    activityLevel: number;
  }> | undefined) ?? [];
  const intraday: SleepLevelPoint[] = levels
    .filter((l) => l && l.startGMT && l.endGMT)
    .map((l) => ({
      start: new Date(l.startGMT).getTime(),
      end: new Date(l.endGMT).getTime(),
      level: l.activityLevel,
    }));
  return {
    date: dateStr,
    totalHours: toH(dto?.sleepTimeSeconds),
    deepHours: toH(dto?.deepSleepSeconds),
    lightHours: toH(dto?.lightSleepSeconds),
    remHours: toH(dto?.remSleepSeconds),
    awakeHours: toH(dto?.awakeSleepSeconds),
    sleepScore: dto?.sleepScores?.overall?.value ?? null,
    avgSleepHR: avgHR,
    avgRespiration: dto?.averageRespirationValue ?? null,
    startTs: dto?.sleepStartTimestampGMT ?? null,
    endTs: dto?.sleepEndTimestampGMT ?? null,
    intraday,
  };
}

type HRDay = {
  date: string;
  resting: number | null;
  min: number | null;
  max: number | null;
  intraday: IntradayPoint[];
};

async function getGarminHRDetail(date: Date): Promise<HRDay> {
  const c = await getClient();
  const hr = (await c.getHeartRate(garminLibDate(date)).catch(() => null)) as
    | {
        restingHeartRate?: number;
        minHeartRate?: number;
        maxHeartRate?: number;
        heartRateValues?: [number, number | null][];
      }
    | null;
  await persist(c);
  const dateStr = formatTrainingDay(date);
  const intraday: IntradayPoint[] = Array.isArray(hr?.heartRateValues)
    ? hr!
        .heartRateValues!.filter((row) => row[1] !== null && row[1] !== undefined)
        .map((row) => ({ ts: row[0], value: row[1] as number }))
    : [];
  return {
    date: dateStr,
    resting: hr?.restingHeartRate ?? null,
    min: hr?.minHeartRate ?? null,
    max: hr?.maxHeartRate ?? null,
    intraday,
  };
}

type RestingHRPoint = { date: string; resting: number | null; min: number | null; max: number | null };

async function getGarminRestingHRTrend(days = 14): Promise<RestingHRPoint[]> {
  const dates = pastDays(days);
  const chunkSize = 20;
  const results: PromiseSettledResult<DailyFull>[] = [];
  for (let i = 0; i < dates.length; i += chunkSize) {
    const chunk = dates.slice(i, i + chunkSize);
    const settled = await Promise.allSettled(chunk.map((d) => getGarminDailyFull(d)));
    results.push(...settled);
  }
  return results.map((r, i) =>
    r.status === "fulfilled"
      ? {
          date: r.value.date,
          resting: r.value.restingHeartRate,
          min: r.value.minHeartRate,
          max: r.value.maxHeartRate,
        }
      : { date: formatTrainingDay(dates[i]), resting: null, min: null, max: null }
  );
}

async function fetchRestingHRDayPoint(date: Date): Promise<RestingHRPoint> {
  const dateStr = formatTrainingDay(date);
  const c = await getClient();
  const name = await displayName(c);
  const path = name
    ? `/usersummary-service/usersummary/daily/${name}?calendarDate=${dateStr}`
    : `/usersummary-service/usersummary/daily?calendarDate=${dateStr}`;
  const data = await tryGet<Record<string, unknown>>(c, path);
  return {
    date: dateStr,
    resting: (data?.restingHeartRate as number | undefined) ?? null,
    min: (data?.minHeartRate as number | undefined) ?? null,
    max: (data?.maxHeartRate as number | undefined) ?? null,
  };
}

async function cachedRestingHRDayPoint(date: Date): Promise<RestingHRPoint> {
  const ageDays = Math.floor((today().getTime() - date.getTime()) / (24 * 60 * 60 * 1000));
  // Last 2 days may still be settling on Garmin's side — use short TTL so
  // values backfill once available. Older days are immutable.
  const ttl = ageDays < 2 ? 60 * 60 : 30 * 24 * 60 * 60;
  const key = `garmin:resting-hr-day:${formatTrainingDay(date)}`;
  return cacheGetOrSet(key, ttl, () => fetchRestingHRDayPoint(date));
}

async function getGarminRestingHRYearTrend(): Promise<RestingHRPoint[]> {
  try {
    const dates = pastDays(365);
    const chunkSize = 10;
    const out: RestingHRPoint[] = [];
    for (let i = 0; i < dates.length; i += chunkSize) {
      const chunk = dates.slice(i, i + chunkSize);
      const settled = await Promise.allSettled(chunk.map((d) => cachedRestingHRDayPoint(d)));
      settled.forEach((r, idx) => {
        out.push(
          r.status === "fulfilled"
            ? r.value
            : { date: formatTrainingDay(chunk[idx]), resting: null, min: null, max: null }
        );
      });
    }
    try {
      await persist(await getClient());
    } catch {
      // ignore
    }
    return out;
  } catch (e) {
    console.warn("[garmin] year resting HR trend failed:", (e as Error).message);
    return [];
  }
}

export type RestingHRStats = {
  trend: RestingHRPoint[];
  avg: number | null;
  min: number | null;
  max: number | null;
};

export type PulseOxDay = {
  date: string;
  avg: number | null;
  lowest: number | null;
  latest: number | null;
};

function pulseOxFromDaily(daily: DailyFull): PulseOxDay {
  return {
    date: daily.date,
    avg: daily.averageSpo2,
    lowest: daily.lowestSpo2,
    latest: daily.latestSpo2,
  };
}

export type HRVHistoryPoint = {
  date: string;
  lastNightAvg: number | null;
  weeklyAvg: number | null;
  status: string | null;
};

async function getGarminHRVHistory(days = 28): Promise<HRVHistoryPoint[]> {
  const dates = pastDays(days);
  const results = await Promise.allSettled(dates.map((d) => getGarminHRV(d)));
  return results.map((r, i) =>
    r.status === "fulfilled"
      ? {
          date: r.value.date,
          lastNightAvg: r.value.lastNightAvg,
          weeklyAvg: r.value.weeklyAvg,
          status: r.value.status,
        }
      : { date: formatTrainingDay(dates[i]), lastNightAvg: null, weeklyAvg: null, status: null }
  );
}

export type WeekRollup = {
  steps: { avg: number | null; total: number | null };
  sleep: { scoreAvg: number | null; durationAvgHours: number | null };
  restingHR: { avg: number | null };
  stress: { avg: number | null };
  floors: { avg: number | null };
  pulseOx: { avg: number | null };
};

export type GarminDashboard = {
  date: string;
  daily: DailyFull;
  sleep: SleepStages;
  stress: StressDay;
  bodyBattery: BodyBatteryDay;
  hr: HRDay;
  hrv: HRVDay;
  hrvHistory: HRVHistoryPoint[];
  pulseOx: PulseOxDay;
  readiness: ReadinessDay;
  restingHRTrend: RestingHRPoint[];
  restingHRStats: RestingHRStats;
  restingHRYearTrend: RestingHRPoint[];
  restingHRYearStats: RestingHRStats;
  weekDaily: DailyFull[];
  weekSleep: SleepStages[];
  weekPulseOx: PulseOxDay[];
  weekRollup: WeekRollup;
};

function aggregateRestingHR(trend: RestingHRPoint[]): RestingHRStats {
  const valid = trend.filter((p) => p.resting !== null);
  if (valid.length === 0) {
    return { trend, avg: null, min: null, max: null };
  }
  const values = valid.map((p) => p.resting as number);
  return {
    trend,
    avg: Math.round(values.reduce((s, v) => s + v, 0) / values.length),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

export async function getGarminDashboard(date: Date = today()): Promise<GarminDashboard> {
  return cacheGetOrSet(`garmin:dash:${formatTrainingDay(date)}`, 10 * 60, () => buildGarminDashboard(date));
}

/* -------------------------------------------------------------------------- */
/* Per-tile cached fetchers — let each dashboard card stream independently.   */
/* Each is KV-cached at the tile level so a cache miss only re-fetches the    */
/* endpoints that tile needs.                                                  */
/* -------------------------------------------------------------------------- */

const TILE_TTL = 10 * 60;

export async function getSleepTile(date: Date = today()): Promise<SleepStages> {
  return cacheGetOrSetSwr(`garmin:tile:v2:sleep:${formatTrainingDay(date)}`, TILE_TTL, async () => {
    const todayData = await getGarminSleepStages(date);
    if (todayData.totalHours !== null) return todayData;
    return getGarminSleepStages(addDays(date, -1));
  });
}

export type HRTile = { resting: number | null; min: number | null; max: number | null };

export async function getHRTile(date: Date = today()): Promise<HRTile> {
  return cacheGetOrSetSwr(`garmin:tile:v2:hr:${formatTrainingDay(date)}`, TILE_TTL, async () => {
    const [hr, daily] = await Promise.all([getGarminHRDetail(date), getDailyTile(date)]);
    return {
      resting: hr.resting ?? daily.restingHeartRate,
      min: hr.min ?? daily.minHeartRate,
      max: hr.max ?? daily.maxHeartRate,
    };
  });
}

export async function getStressTile(date: Date = today()): Promise<StressDay> {
  return cacheGetOrSetSwr(`garmin:tile:v2:stress:${formatTrainingDay(date)}`, TILE_TTL, async () => {
    const todayData = await getGarminStress(date);
    if (todayData.avg !== null) return todayData;
    return getGarminStress(addDays(date, -1));
  });
}

export async function getDailyTile(date: Date = today()): Promise<DailyFull> {
  return cacheGetOrSetSwr(`garmin:tile:v2:daily:${formatTrainingDay(date)}`, TILE_TTL, async () => {
    const todayData = await getGarminDailyFull(date);
    const empty = todayData.totalSteps === null && todayData.restingHeartRate === null;
    if (!empty) return todayData;
    return getGarminDailyFull(addDays(date, -1));
  });
}

export async function getPulseOxTile(date: Date = today()): Promise<PulseOxDay> {
  const daily = await getDailyTile(date);
  return pulseOxFromDaily(daily);
}

export type HRVTile = { hrv: HRVDay; history: HRVHistoryPoint[] };

export async function getHRVTile(date: Date = today()): Promise<HRVTile> {
  return cacheGetOrSetSwr(`garmin:tile:v2:hrv:${formatTrainingDay(date)}`, TILE_TTL, async () => {
    const [hrvToday, history] = await Promise.all([
      getGarminHRV(date),
      getGarminHRVHistory(28),
    ]);
    const empty = hrvToday.lastNightAvg === null && hrvToday.weeklyAvg === null;
    const hrv = empty ? await getGarminHRV(addDays(date, -1)) : hrvToday;
    return { hrv, history };
  });
}

export type YesterdaySection = {
  daily: DailyFull;
  sleep: SleepStages;
  hrv: HRVDay;
  pulseOx: PulseOxDay;
  bodyBatteryDelta: { charged: number | null; drained: number | null };
  weekRollup: WeekRollup;
};

export async function getYesterdaySection(date: Date = today()): Promise<YesterdaySection> {
  return cacheGetOrSetSwr(
    `garmin:tile:v2:yesterday:${formatTrainingDay(date)}`,
    TILE_TTL,
    async () => {
      const weekDates = pastDays(7, date);
      const [weekDaily, weekSleep, hrvTile, bodyBattery] = await Promise.all([
        Promise.all(weekDates.map((d) => getGarminDailyFull(d))),
        Promise.all(weekDates.map((d) => getGarminSleepStages(d))),
        getHRVTile(date),
        getGarminBodyBattery(date),
      ]);
      const yesterdayDaily = weekDaily[5] ?? weekDaily[weekDaily.length - 1];
      const yesterdaySleep = weekSleep[5] ?? weekSleep[weekSleep.length - 1];
      const weekPulseOx = weekDaily.map(pulseOxFromDaily);
      const yesterdayPulseOx = weekPulseOx[5] ?? weekPulseOx[weekPulseOx.length - 1];
      return {
        daily: yesterdayDaily,
        sleep: yesterdaySleep,
        hrv: hrvTile.hrv,
        pulseOx: yesterdayPulseOx,
        bodyBatteryDelta: {
          charged: yesterdayDaily.bodyBatteryChargedValue ?? bodyBattery.charged,
          drained: yesterdayDaily.bodyBatteryDrainedValue ?? bodyBattery.drained,
        },
        weekRollup: buildWeekRollup(weekDaily, weekSleep, weekPulseOx),
      };
    },
  );
}

function avg(values: Array<number | null | undefined>): number | null {
  const valid = values.filter((v): v is number => typeof v === "number" && !Number.isNaN(v));
  if (valid.length === 0) return null;
  return Math.round(valid.reduce((s, v) => s + v, 0) / valid.length);
}

function avgFloat(values: Array<number | null | undefined>, decimals = 1): number | null {
  const valid = values.filter((v): v is number => typeof v === "number" && !Number.isNaN(v));
  if (valid.length === 0) return null;
  const m = Math.pow(10, decimals);
  return Math.round((valid.reduce((s, v) => s + v, 0) / valid.length) * m) / m;
}

function buildWeekRollup(
  daily: DailyFull[],
  sleep: SleepStages[],
  pulseOx: PulseOxDay[]
): WeekRollup {
  const stepValues = daily.map((d) => d.totalSteps);
  return {
    steps: {
      avg: avg(stepValues),
      total: stepValues.every((v) => v === null)
        ? null
        : stepValues.reduce<number>((s, v) => s + (v ?? 0), 0),
    },
    sleep: {
      scoreAvg: avg(sleep.map((d) => d.sleepScore)),
      durationAvgHours: avgFloat(sleep.map((d) => d.totalHours)),
    },
    restingHR: { avg: avg(daily.map((d) => d.restingHeartRate)) },
    stress: { avg: avg(daily.map((d) => d.averageStressLevel)) },
    floors: { avg: avg(daily.map((d) => d.floorsAscended)) },
    pulseOx: { avg: avg(pulseOx.map((d) => d.avg)) },
  };
}

async function buildGarminDashboard(date: Date): Promise<GarminDashboard> {
  const yesterday = addDays(date, -1);
  const weekDates = pastDays(7, date);
  const [
    dailyToday,
    sleepToday,
    stressToday,
    bodyBatteryToday,
    hr,
    hrvToday,
    readiness,
    restingHRTrend,
    restingHRYearTrend,
    hrvHistory,
    weekDaily,
    weekSleep,
  ] = await Promise.all([
    getGarminDailyFull(date),
    getGarminSleepStages(date),
    getGarminStress(date),
    getGarminBodyBattery(date),
    getGarminHRDetail(date),
    getGarminHRV(date),
    getGarminReadiness(date),
    getGarminRestingHRTrend(14),
    getGarminRestingHRYearTrend(),
    getGarminHRVHistory(28),
    Promise.all(weekDates.map((d) => getGarminDailyFull(d))),
    Promise.all(weekDates.map((d) => getGarminSleepStages(d))),
  ]);

  const dailyEmpty = dailyToday.totalSteps === null && dailyToday.restingHeartRate === null;
  const sleepEmpty = sleepToday.totalHours === null;
  const stressEmpty = stressToday.avg === null;
  const bodyBatteryEmpty = bodyBatteryToday.intraday.length === 0;
  const hrvEmpty = hrvToday.lastNightAvg === null && hrvToday.weeklyAvg === null;

  const [
    dailyFallback,
    sleepFallback,
    stressFallback,
    bodyBatteryFallback,
    hrvFallback,
  ] = await Promise.all([
    dailyEmpty ? getGarminDailyFull(yesterday) : Promise.resolve(dailyToday),
    sleepEmpty ? getGarminSleepStages(yesterday) : Promise.resolve(sleepToday),
    stressEmpty ? getGarminStress(yesterday) : Promise.resolve(stressToday),
    bodyBatteryEmpty ? getGarminBodyBattery(yesterday) : Promise.resolve(bodyBatteryToday),
    hrvEmpty ? getGarminHRV(yesterday) : Promise.resolve(hrvToday),
  ]);

  const daily = dailyFallback;
  const sleep = sleepFallback;
  const stress = stressFallback;
  const bodyBattery: BodyBatteryDay = {
    ...bodyBatteryFallback,
    charged: daily.bodyBatteryChargedValue ?? bodyBatteryFallback.charged,
    drained: daily.bodyBatteryDrainedValue ?? bodyBatteryFallback.drained,
  };
  const pulseOx = pulseOxFromDaily(daily);
  const hrv = hrvFallback;
  const weekPulseOx = weekDaily.map(pulseOxFromDaily);
  return {
    date: formatTrainingDay(date),
    daily,
    sleep,
    stress,
    bodyBattery,
    hr,
    hrv,
    hrvHistory,
    pulseOx,
    readiness,
    restingHRTrend,
    restingHRStats: aggregateRestingHR(restingHRTrend),
    restingHRYearTrend,
    restingHRYearStats: aggregateRestingHR(restingHRYearTrend),
    weekDaily,
    weekSleep,
    weekPulseOx,
    weekRollup: buildWeekRollup(weekDaily, weekSleep, weekPulseOx),
  };
}

/* -------------------------------------------------------------------------- */
/* Bitácora: historial completo por día (para el diario personal de Miguel).  */
/* -------------------------------------------------------------------------- */

export type BitacoraDay = {
  date: string;
  steps: number | null;
  distanceKm: number | null;
  activeKcal: number | null;
  intensityMin: number | null;
  restingHR: number | null;
  stressAvg: number | null;
  bodyBatteryMax: number | null;
  bodyBatteryMin: number | null;
  spo2Avg: number | null;
  sleepHours: number | null;
  sleepStart: string | null; // HH:MM local, inicio del sueño que termina este día
  sleepEnd: string | null;   // HH:MM local
  sleepScore: number | null;
  deepMin: number | null;
  remMin: number | null;
  awakeMin: number | null;
  hrv: number | null;        // media de la noche (ms)
  hrvStatus: string | null;
  failed: "sleep"[];         // peticiones que han fallado (ahí un null no significa «sin dato»)
};

const hhmm = (ms: unknown) => (typeof ms === "number" ? new Date(ms).toISOString().slice(11, 16) : null);
const mins = (s: unknown) => (typeof s === "number" ? Math.round(s / 60) : null);

async function getBitacoraDay(date: Date): Promise<BitacoraDay> {
  const c = await getClient();
  const dateStr = formatTrainingDay(date);
  const [full, sleep, hrv] = await Promise.all([
    getGarminDailyFull(date).catch(() => null),
    c.getSleepData(garminLibDate(date)).catch(() => null) as Promise<unknown>,
    getGarminHRV(date).catch(() => null),
  ]);
  await persist(c);
  const dto = (sleep as { dailySleepDTO?: Record<string, unknown> } | null)?.dailySleepDTO;
  const s = dto ?? {};
  // Garmin responde con dailySleepDTO aunque esa noche no haya sueño; si no viene, es que la petición ha fallado
  // y un null no significa «no durmió». El diario lo usa para no borrar datos buenos.
  const failed: BitacoraDay["failed"] = dto ? [] : ["sleep"];
  const score = (s.sleepScores as { overall?: { value?: number } } | undefined)?.overall?.value ?? null;
  return {
    date: dateStr,
    steps: full?.totalSteps ?? null,
    distanceKm: full?.totalDistanceMeters != null ? Math.round(full.totalDistanceMeters / 100) / 10 : null,
    activeKcal: full?.activeKilocalories ?? null,
    intensityMin: full?.intensityMinutes ?? null,
    restingHR: full?.restingHeartRate ?? null,
    stressAvg: full?.averageStressLevel != null && full.averageStressLevel >= 0 ? full.averageStressLevel : null,
    bodyBatteryMax: full?.bodyBatteryHighestValue ?? null,
    bodyBatteryMin: full?.bodyBatteryLowestValue ?? null,
    spo2Avg: full?.averageSpo2 ?? null,
    sleepHours: typeof s.sleepTimeSeconds === "number" ? Math.round((s.sleepTimeSeconds / 3600) * 10) / 10 : null,
    sleepStart: hhmm(s.sleepStartTimestampLocal),
    sleepEnd: hhmm(s.sleepEndTimestampLocal),
    sleepScore: score,
    deepMin: mins(s.deepSleepSeconds),
    remMin: mins(s.remSleepSeconds),
    awakeMin: mins(s.awakeSleepSeconds),
    hrv: hrv?.lastNightAvg ?? null,
    hrvStatus: hrv?.status ?? null,
    failed,
  };
}

/** Rango [from, to] (como mucho 14 días por llamada), de 3 en 3 para no saturar a Garmin. */
export async function getBitacoraRange(from: string, to: string): Promise<BitacoraDay[]> {
  const out: BitacoraDay[] = [];
  const dates: Date[] = [];
  // addDays (no +24 h): el día del cambio de hora dura 23 o 25 h y sumar 24 h repetía o saltaba un día
  for (let d = parseTrainingDay(from); formatTrainingDay(d) <= to && dates.length < 14; d = addDays(d, 1)) dates.push(d);
  for (let i = 0; i < dates.length; i += 3) {
    const chunk = await Promise.all(dates.slice(i, i + 3).map((d) => getBitacoraDay(d)));
    out.push(...chunk);
  }
  return out;
}

export type BitacoraIntraday = { date: string; stress: [number, number][]; bb: [number, number][]; hr: [number, number][]; high: [number, number][] };

/** Media por tramos de 15 min ([inicio del tramo en ms UTC, valor]) para no mandar miles de puntos al móvil. */
function bucket15(points: IntradayPoint[]): [number, number][] {
  const m = new Map<number, number[]>();
  for (const p of points) {
    const k = Math.floor(p.ts / 900_000) * 900_000;
    const arr = m.get(k);
    if (arr) arr.push(p.value); else m.set(k, [p.value]);
  }
  return [...m].sort((a, b) => a[0] - b[0]).map(([k, v]) => [k, Math.round(v.reduce((a, b) => a + b, 0) / v.length)]);
}

/** Minutos con estrés alto (≥ 76) en cada tramo de 15 min, contados sobre las muestras originales (la media del tramo esconde los picos). */
export function highStress15(points: IntradayPoint[]): [number, number][] {
  const gaps = points.slice(1).map((p, i) => p.ts - points[i].ts).filter((g) => g > 0).sort((a, b) => a - b);
  const step = Math.min(gaps[gaps.length >> 1] ?? 180_000, 900_000) / 60_000; // minutos por muestra (3 en Garmin)
  const m = new Map<number, number>();
  for (const p of points) {
    const k = Math.floor(p.ts / 900_000) * 900_000;
    m.set(k, (m.get(k) ?? 0) + (p.value >= 76 ? step : 0));
  }
  return [...m].sort((a, b) => a[0] - b[0]).map(([k, v]) => [k, Math.round(Math.min(15, v))]);
}

/** Curvas de estrés, Body Battery y pulso de 1–3 días seguidos, para el informe de guardia de Bitácora. */
export async function getBitacoraIntraday(from: string, to: string): Promise<BitacoraIntraday[]> {
  const dates: Date[] = [];
  for (let d = parseTrainingDay(from); formatTrainingDay(d) <= to && dates.length < 3; d = addDays(d, 1)) dates.push(d);
  return Promise.all(dates.map(async (d) => {
    const [st, bb, hr] = await Promise.all([
      getGarminStress(d).catch(() => null),
      getGarminBodyBattery(d).catch(() => null),
      getGarminHRDetail(d).catch(() => null),
    ]);
    return { date: formatTrainingDay(d), stress: bucket15(st?.intraday ?? []), bb: bucket15(bb?.intraday ?? []), hr: bucket15(hr?.intraday ?? []), high: highStress15(st?.intraday ?? []) };
  }));
}
