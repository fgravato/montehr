import express from 'express';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.BDL_API_KEY || process.env.BALLDONTLIE_API;
const BASE_URL = 'https://api.balldontlie.io/mlb/v1';
const CACHE_FILE = join(__dirname, '.cache.json');
const CACHE_TTL = 60 * 60 * 1000; // 1 hour

let cache = loadCache();
let loadingState = { status: 'idle', progress: 0, message: '', total: 0, loaded: 0 };

function loadCache() {
  if (existsSync(CACHE_FILE)) {
    try { return JSON.parse(readFileSync(CACHE_FILE, 'utf8')); } catch {}
  }
  return { games: {}, stats: {}, plateAppearances: {}, players: {}, savant: {}, meta: {} };
}

function saveCache() {
  try { writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch (e) {
    console.error('Cache write failed:', e.message);
  }
}

async function api(path, params = {}, retries = 3) {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.forEach(x => url.searchParams.append(`${k}[]`, x));
    else if (v != null) url.searchParams.set(k, v);
  }

  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url.toString(), { headers: { Authorization: API_KEY } });
      if (res.status === 429) {
        await sleep(3000 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new Error(`API ${res.status} on ${path}: ${await res.text()}`);
      return res.json();
    } catch (e) {
      if (attempt === retries - 1) throw e;
      await sleep(1000 * (attempt + 1));
    }
  }
}

async function paginate(path, params = {}) {
  const all = [];
  let cursor = null;
  do {
    const data = await api(path, { ...params, per_page: 100, ...(cursor ? { cursor } : {}) });
    if (!data?.data) break;
    all.push(...data.data);
    cursor = data.meta?.next_cursor ?? null;
  } while (cursor);
  return all;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function dateRange(days) {
  const end = new Date();
  const start = new Date(Date.now() - days * 86400000);
  const fmt = d => d.toISOString().split('T')[0];
  const dates = [];
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1))
    dates.push(fmt(new Date(d)));
  return { start: fmt(start), end: fmt(end), dates };
}

function isHR(result) {
  if (!result) return false;
  const r = result.toLowerCase();
  return r.includes('home run') || r === 'hr' || r.includes('homer') || r === 'home_run';
}

async function fetchSavantEV(gamePk, ttl = 5 * 60 * 1000) {
  if (!cache.savant) cache.savant = {};
  const c = cache.savant[gamePk];
  if (c && Date.now() - c.ts < ttl) return c.data;
  try {
    const res = await fetch(`https://baseballsavant.mlb.com/gf?game_pk=${gamePk}`);
    if (!res.ok) return c?.data || [];
    const d = await res.json();
    const data = d.exit_velocity || [];
    cache.savant[gamePk] = { data, ts: Date.now() };
    return data;
  } catch {
    return c?.data || [];
  }
}

function matchSavantHR(evData, batterName, inning, halfInning) {
  return evData.find(r =>
    (r.result === 'Home Run' || r.events === 'home_run') &&
    r.batter_name === batterName &&
    Number(r.inning) === Number(inning) &&
    (!halfInning || !r.half_inning || r.half_inning === halfInning)
  ) ?? null;
}

async function buildHRDataset(dates) {

  loadingState = { status: 'loading', progress: 5, message: 'Fetching games…', total: 0, loaded: 0 };

  // 1. Games — BDL MLB uses dates[] array (not start_date/end_date)
  const games = await paginate('/games', { dates });
  const gameMap = Object.fromEntries(games.map(g => [g.id, g]));
  const gameIds = games.map(g => g.id);
  loadingState.message = `${games.length} games found. Loading stats…`;
  loadingState.progress = 12;

  // 2. Stats in batches of 30
  const SBATCH = 30;
  for (let i = 0; i < gameIds.length; i += SBATCH) {
    const batch = gameIds.slice(i, i + SBATCH);
    const uncached = batch.filter(id => !cache.stats[id]);
    if (uncached.length) {
      // Stats endpoint may paginate; load all pages
      const statRows = await paginate('/stats', { game_ids: uncached });
      for (const s of statRows) {
        if (!cache.stats[s.game_id]) cache.stats[s.game_id] = [];
        cache.stats[s.game_id].push(s);
      }
      if (i % 90 === 0) saveCache();
      if (i + SBATCH < gameIds.length) await sleep(200);
    }
    loadingState.progress = 12 + Math.round((i / gameIds.length) * 33);
  }
  saveCache();

  // Find HR-containing games
  const hrStats = gameIds.flatMap(id => (cache.stats[id] || []).filter(s => s.hr > 0));
  const hrGameIds = [...new Set(hrStats.map(s => s.game_id))];
  const totalHRCount = hrStats.reduce((n, s) => n + (s.hr || 0), 0);
  loadingState.message = `~${totalHRCount} HRs across ${hrGameIds.length} games. Loading plate appearances…`;
  loadingState.progress = 45;
  loadingState.total = hrGameIds.length;

  // 3. Plate appearances for HR games
  const homeRuns = [];
  for (let i = 0; i < hrGameIds.length; i++) {
    const gid = hrGameIds[i];
    if (!cache.plateAppearances[gid]) {
      const data = await api('/plate_appearances', { game_id: gid });
      cache.plateAppearances[gid] = data?.data || [];
      if (i % 10 === 0) saveCache();
      if (i + 1 < hrGameIds.length) await sleep(120);
    }

    const pas = cache.plateAppearances[gid];
    for (const pa of pas.filter(pa => isHR(pa.result))) {
      const hitPitch = pa.pitches?.find(p => p.exit_velocity != null)
        ?? pa.pitches?.at(-1);
      const g = gameMap[gid] || {};
      homeRuns.push({
        game_id: gid,
        game_date: g.date ?? g.game_date ?? g.datetime ?? '',
        venue: g.venue ?? '',
        home_team: g.home_team_name ?? '',
        away_team: g.away_team_name ?? '',
        inning: pa.inning,
        half_inning: pa.half_inning,
        batter_id: pa.batter_id,
        pitcher_id: pa.pitcher_id,
        batter_side: pa.batter_side,
        pitcher_hand: pa.pitcher_hand,
        exit_velocity: hitPitch?.exit_velocity ?? null,
        launch_angle: hitPitch?.launch_angle ?? null,
        hit_distance: hitPitch?.hit_distance ?? null,
        pitch_type: hitPitch?.pitch_type ?? null,
        pitch_speed: hitPitch?.release_speed ?? null,
        bat_speed: hitPitch?.bat_speed ?? null,
        is_barrel: hitPitch?.is_barrel ?? null,
        expected_woba: hitPitch?.expected_woba ?? null,
        result: pa.result,
      });
    }

    loadingState.loaded = i + 1;
    loadingState.progress = 45 + Math.round(((i + 1) / hrGameIds.length) * 40);
  }
  saveCache();

  // 4. Player names
  const pids = [...new Set([...homeRuns.map(h => h.batter_id), ...homeRuns.map(h => h.pitcher_id)].filter(Boolean))];
  const uncachedPids = pids.filter(id => !cache.players[id]);
  loadingState.message = `Loading ${uncachedPids.length} player profiles…`;

  for (let i = 0; i < uncachedPids.length; i += 10) {
    const batch = uncachedPids.slice(i, i + 10);
    await Promise.all(batch.map(async id => {
      try {
        const d = await api(`/players/${id}`);
        if (d?.data) cache.players[id] = d.data;
      } catch {}
    }));
    if (i + 10 < uncachedPids.length) await sleep(100);
  }
  saveCache();

  // 5. Map BDL games → MLB gamePks via schedule (for Savant links + EV enrichment)
  loadingState.message = 'Matching schedule for Statcast lookup…';
  const gamePkMap = {};
  try {
    const sc = await fetch(
      `${MLB_BASE}/schedule?sportId=1&startDate=${dates[0]}&endDate=${dates[dates.length - 1]}`
    );
    if (sc.ok) {
      const sd = await sc.json();
      const mlbGames = (sd.dates || []).flatMap(d => d.games || []);
      for (const bg of games) {
        const bdlDate = (bg.date || '').substring(0, 10);
        const bdlHome = (bg.home_team_name || '').toLowerCase().trim();
        const hit = mlbGames.find(g => {
          const gDate = (g.officialDate || g.gameDate || '').substring(0, 10);
          if (gDate !== bdlDate) return false;
          const mlbHome = (g.teams?.home?.team?.name || '').toLowerCase().trim();
          return mlbHome === bdlHome || mlbHome.includes(bdlHome) || bdlHome.includes(mlbHome);
        });
        if (hit) gamePkMap[bg.id] = hit.gamePk;
      }
    }
  } catch {}

  // 6. Fetch Savant Statcast data for each HR game
  const savantPks = [...new Set(hrGameIds.map(id => gamePkMap[id]).filter(Boolean))];
  if (savantPks.length) {
    loadingState.message = `Fetching Statcast data (${savantPks.length} games)…`;
    loadingState.progress = 88;
    for (let i = 0; i < savantPks.length; i++) {
      await fetchSavantEV(savantPks[i], 24 * 60 * 60 * 1000);
      if (i + 1 < savantPks.length) await sleep(150);
    }
    saveCache();
  }

  // Enrich with player names + Savant EV
  const result = homeRuns.map(hr => {
    const b = cache.players[hr.batter_id];
    const p = cache.players[hr.pitcher_id];
    const batter_name = b ? `${b.first_name} ${b.last_name}` : `#${hr.batter_id}`;
    const pitcher_name = p ? `${p.first_name} ${p.last_name}` : `#${hr.pitcher_id}`;
    const gamePk = gamePkMap[hr.game_id] ?? null;
    const svRows = gamePk ? (cache.savant?.[gamePk]?.data || []) : [];
    const sv = matchSavantHR(svRows, batter_name, hr.inning, hr.half_inning);
    return {
      ...hr,
      batter_name,
      batter_team: b?.team?.display_name ?? b?.team?.name ?? b?.team_name ?? '',
      pitcher_name,
      pitcher_team: p?.team?.display_name ?? p?.team?.name ?? p?.team_name ?? '',
      savant_game_pk: gamePk,
      exit_velocity: sv?.launch_speed ?? sv?.hit_speed ?? hr.exit_velocity,
      launch_angle:  sv?.hit_angle ?? sv?.launch_angle ?? hr.launch_angle,
      hit_distance:  sv?.hit_distance ?? hr.hit_distance,
      is_barrel:     sv != null ? sv.is_barrel === 1 : hr.is_barrel,
      bat_speed:     sv?.batSpeed ?? hr.bat_speed,
      pitch_speed:   sv?.start_speed ?? hr.pitch_speed,
      pitch_type:    sv?.pitch_name ?? hr.pitch_type,
    };
  }).sort((a, b) => (b.game_date ?? '').localeCompare(a.game_date ?? ''));

  loadingState = { status: 'done', progress: 100, message: 'Complete', total: hrGameIds.length, loaded: hrGameIds.length };
  return result;
}

// In-flight request dedup keyed by days to avoid cross-contamination
const activeLoads = new Map();

async function getHomeRuns(opts, forceRefresh) {
  // opts: { days: N } or { date: 'YYYY-MM-DD' }
  const key = opts.date ? `hr_date_${opts.date}` : `hr_${opts.days}`;
  const cached = cache.meta[key];
  if (!forceRefresh && cached && Date.now() - cached.ts < CACHE_TTL) {
    return cached.data;
  }
  if (activeLoads.has(key)) return activeLoads.get(key);
  const dates = opts.date ? [opts.date] : dateRange(opts.days).dates;
  const p = buildHRDataset(dates)
    .then(data => {
      cache.meta[key] = { ts: Date.now(), data };
      saveCache();
      activeLoads.delete(key);
      return data;
    })
    .catch(e => { activeLoads.delete(key); throw e; });
  activeLoads.set(key, p);
  return p;
}

// ── Live HR poller (MLB Stats API — no key required) ─────────────────────────

const MLB_BASE = 'https://statsapi.mlb.com/api/v1';
// Fields param trims live feed from ~5MB to ~20KB
const LIVE_FIELDS = [
  'liveData,plays,allPlays,result,event,description',
  'about,inning,halfInning,atBatIndex,isComplete',
  'matchup,batter,id,fullName,pitcher,batSide,pitchHand,code',
  'hitData,launchSpeed,launchAngle,totalDistance,trajectory',
  'playEvents,pitchData,startSpeed,details,type,isPitch',
  'gameData,venue,name,teams,home,away,datetime,dateTime,status,detailedState',
].join(',');

const sseClients = new Set();
let liveHRs = [];
const seenPlays = new Set();
let liveGamesActive = 0;
let lastPollDate = '';

function todayET() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

async function pollLiveGames() {
  try {
    const today = todayET();

    // Reset at day boundary
    if (today !== lastPollDate) {
      liveHRs = [];
      seenPlays.clear();
      lastPollDate = today;
    }

    const schedRes = await fetch(`${MLB_BASE}/schedule?sportId=1&date=${today}`);
    if (!schedRes.ok) return;
    const sched = await schedRes.json();
    const games = (sched.dates?.[0]?.games ?? []);

    const relevant = games.filter(g => {
      const s = g.status?.detailedState ?? '';
      return ['In Progress', 'Final', 'Game Over', 'Completed Early'].includes(s);
    });
    liveGamesActive = relevant.filter(g => g.status?.detailedState === 'In Progress').length;

    for (const game of relevant) {
      const pk = game.gamePk;
      const feedRes = await fetch(
        `https://statsapi.mlb.com/api/v1.1/game/${pk}/feed/live?fields=${LIVE_FIELDS}`
      );
      if (!feedRes.ok) continue;
      const feed = await feedRes.json();

      const allPlays = feed.liveData?.plays?.allPlays ?? [];
      const venue    = feed.gameData?.venue?.name ?? '';
      const homeTeam = feed.gameData?.teams?.home?.name ?? '';
      const awayTeam = feed.gameData?.teams?.away?.name ?? '';
      const gameDate = feed.gameData?.datetime?.dateTime ?? today;
      const status   = feed.gameData?.status?.detailedState ?? '';

      for (const play of allPlays) {
        if (play.result?.event !== 'Home Run') continue;
        if (!play.about?.isComplete) continue;
        const key = `${pk}_${play.about.atBatIndex}`;
        if (seenPlays.has(key)) continue;
        seenPlays.add(key);

        const hd = play.hitData ?? {};
        // Pitch data from last playEvent (the ball-in-play pitch)
        const pitchEvents = (play.playEvents ?? []).filter(e => e.isPitch);
        const lastPitch = pitchEvents.at(-1) ?? {};
        const hr = {
          source: 'live',
          game_pk: pk,
          savant_game_pk: pk,
          game_date: gameDate,
          game_status: status,
          venue,
          home_team: homeTeam,
          away_team: awayTeam,
          inning: play.about?.inning,
          half_inning: play.about?.halfInning,
          batter_name: play.matchup?.batter?.fullName ?? '',
          pitcher_name: play.matchup?.pitcher?.fullName ?? '',
          batter_side: play.matchup?.batSide?.code ?? null,
          pitcher_hand: play.matchup?.pitchHand?.code ?? null,
          exit_velocity: hd.launchSpeed  != null ? +hd.launchSpeed  : null,
          launch_angle:  hd.launchAngle  != null ? +hd.launchAngle  : null,
          hit_distance:  hd.totalDistance != null ? +hd.totalDistance : null,
          trajectory: hd.trajectory ?? null,
          pitch_type: lastPitch.details?.type?.description ?? null,
          pitch_speed: lastPitch.pitchData?.startSpeed != null ? +lastPitch.pitchData.startSpeed : null,
          description: play.result?.description ?? '',
          polled_at: new Date().toISOString(),
        };

        liveHRs.unshift(hr);
        broadcastSSE({ type: 'hr', data: hr });
        console.log(`⚾ LIVE HR: ${hr.batter_name} | EV=${hr.exit_velocity} | ${hr.venue}`);
      }

      // Enrich any null-EV HRs for this game from Savant
      const nullEvHRs = liveHRs.filter(h => h.game_pk === pk && h.exit_velocity == null);
      if (nullEvHRs.length) {
        try {
          const evData = await fetchSavantEV(pk);
          const updates = [];
          for (const lhr of nullEvHRs) {
            const sv = matchSavantHR(evData, lhr.batter_name, lhr.inning, lhr.half_inning);
            if (sv?.launch_speed != null) {
              lhr.exit_velocity = sv.launch_speed;
              lhr.launch_angle  = sv.hit_angle ?? sv.launch_angle ?? null;
              lhr.hit_distance  = sv.hit_distance ?? null;
              lhr.is_barrel     = sv.is_barrel === 1;
              lhr.bat_speed     = sv.batSpeed ?? null;
              updates.push({ game_pk: pk, batter_name: lhr.batter_name, inning: lhr.inning,
                exit_velocity: lhr.exit_velocity, launch_angle: lhr.launch_angle,
                hit_distance: lhr.hit_distance, is_barrel: lhr.is_barrel, bat_speed: lhr.bat_speed });
            }
          }
          if (updates.length) {
            broadcastSSE({ type: 'ev_update', updates });
            console.log(`📊 EV from Savant: ${updates.map(u => `${u.batter_name} ${u.exit_velocity}`).join(', ')}`);
          }
        } catch {}
      }
    }

    broadcastSSE({
      type: 'ping',
      live_games: liveGamesActive,
      total_games: games.length,
      live_hr_count: liveHRs.length,
      ts: Date.now(),
    });
  } catch (e) {
    console.error('Live poll error:', e.message);
  }
}

function broadcastSSE(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try { client.write(msg); } catch { sseClients.delete(client); }
  }
}

// Start poller immediately, then every 60s
pollLiveGames();
setInterval(pollLiveGames, 45_000);

// ── Routes ────────────────────────────────────────────────────────────────────

app.use(express.static(join(__dirname, 'public')));

app.get('/api/home-runs', async (req, res) => {
  if (!API_KEY) return res.status(401).json({ error: 'API key not set. Run: export BDL_API_KEY=your_key or BALLDONTLIE_API=your_key' });
  try {
    const rawDate = req.query.date || '';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
    const days = Math.max(1, Math.min(parseInt(req.query.days, 10) || 30, 60));
    const refresh = req.query.refresh === 'true';
    const data = await getHomeRuns(date ? { date } : { days }, refresh);
    res.json({ data, count: data.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/status', (_req, res) => res.json(loadingState));

app.get('/api/live', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  sseClients.add(res);
  // Send current state on connect
  res.write(`data: ${JSON.stringify({ type: 'init', hrs: liveHRs, live_games: liveGamesActive })}\n\n`);
  req.on('close', () => sseClients.delete(res));
});

app.get('/api/live-hrs', (_req, res) => res.json({ data: liveHRs, count: liveHRs.length, live_games: liveGamesActive }));

app.get('/api/clear-cache', (_req, res) => {
  cache = { games: {}, stats: {}, plateAppearances: {}, players: {}, savant: {}, meta: {} };
  saveCache();
  loadingState = { status: 'idle', progress: 0, message: '', total: 0, loaded: 0 };
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`⚾ Only Runs → http://localhost:${PORT}`);
  if (!API_KEY) console.warn('⚠  No API key — set BDL_API_KEY or BALLDONTLIE_API env var');
});
