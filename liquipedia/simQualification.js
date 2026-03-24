"use strict";

const fs = require("fs");
const path = require("path");
const Ranking = require("../model/ranking");

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;

    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function toTimestamp(value) {
  if (!value) return -1;
  if (/^\d+$/.test(String(value))) return Number(value);

  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return -1;
  return Math.floor(dt.getTime() / 1000);
}

function normalizeText(value) {
  return String(value || "").trim().toLowerCase();
}

function cloneJson(data) {
  return JSON.parse(JSON.stringify(data));
}

function rankByTeamId(teams) {
  const out = {};
  teams.forEach((team) => {
    if (team.globalRank > 0) {
      out[normalizeText(team.teamId)] = team;
    }
  });
  return out;
}

function pickClosestTeam(teams, needle) {
  const normalizedNeedle = normalizeText(needle);

  const exactById = teams.find((team) => normalizeText(team.teamId) === normalizedNeedle);
  if (exactById) return exactById;

  const exactByName = teams.find((team) => normalizeText(team.name) === normalizedNeedle);
  if (exactByName) return exactByName;

  const fuzzyById = teams.find((team) => normalizeText(team.teamId).includes(normalizedNeedle));
  if (fuzzyById) return fuzzyById;

  const fuzzyByName = teams.find((team) => normalizeText(team.name).includes(normalizedNeedle));
  if (fuzzyByName) return fuzzyByName;

  return null;
}

function ensureEventFinished(events, eventId, ts) {
  const event = events.find((ev) => String(ev.eventId) === String(eventId));
  if (!event) return;

  event.finished = true;
  event.fmt = Math.min(event.fmt || ts, ts);
  event.lmt = Math.max(event.lmt || ts, ts);
}

function pickOpponentsFromEvent(data, eventId, targetTeamId, allTeams, winsRequested) {
  const event = data.events.find((ev) => String(ev.eventId) === String(eventId));
  if (!event) return [];

  const participantIds = (event.prizeDistribution || [])
    .map((entry) => entry.teamId)
    .filter((id) => id && normalizeText(id) !== normalizeText(targetTeamId));

  const seen = new Set();
  const ordered = [];
  participantIds.forEach((id) => {
    const key = normalizeText(id);
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(id);
    }
  });

  return ordered
    .map((id) => allTeams.find((team) => normalizeText(team.teamId) === normalizeText(id)))
    .filter(Boolean)
    .slice(0, winsRequested);
}

function createSyntheticWinMatch({
  eventId,
  eventPage,
  targetTeam,
  opponentTeam,
  matchStartTime,
  idx,
}) {
  return {
    matchStartTime,
    match2id: `sim_${eventId}_${idx}`,
    match2bracketdata: "Simulation",
    match2bracketid: `sim_${eventId}`,
    eventId,
    pagename: eventPage,
    matchId: `sim_${eventId}_${idx}`,
    parentEventPage: eventPage,
    team1Id: targetTeam.teamId,
    team1Name: targetTeam.name,
    team2Id: opponentTeam.teamId,
    team2Name: opponentTeam.name,
    team1Players: targetTeam.activeRoster.map((p) => ({
      playerId: p.playerId,
      nick: p.nick,
      country: p.countryIso,
      countryIso: p.countryIso,
      steamIds: [],
    })),
    team2Players: opponentTeam.activeRoster.map((p) => ({
      playerId: p.playerId,
      nick: p.nick,
      country: p.countryIso,
      countryIso: p.countryIso,
      steamIds: [],
    })),
    team1Source: null,
    team2Source: null,
    maps: [
      {
        mapName: "inferno",
        team1Score: 13,
        team2Score: 9,
      },
    ],
    winningTeam: 1,
    forfeited: false,
    valveRanked: true,
    lan: true,
  };
}

function listEvents(rawData, targetTeam, cutoffTimestamp) {
  return rawData.events
    .filter((ev) => {
      const inCutoff = Number(ev.fmt || 0) <= cutoffTimestamp;
      const includesTeam = (ev.prizeDistribution || []).some(
        (entry) => normalizeText(entry.teamId) === normalizeText(targetTeam.teamId),
      );
      return inCutoff && includesTeam;
    })
    .sort((a, b) => Number(a.fmt || 0) - Number(b.fmt || 0))
    .map((ev) => ({
      eventId: String(ev.eventId),
      eventName: ev.eventName,
      finished: Boolean(ev.finished),
      fmt: ev.fmt,
      lmt: ev.lmt,
    }));
}

function parseCsv(value) {
  if (!value) return [];
  return String(value)
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function matchHasFullRoster(match) {
  return Array.isArray(match.team1Players)
    && Array.isArray(match.team2Players)
    && match.team1Players.length === 5
    && match.team2Players.length === 5;
}

function isPendingMatch(match) {
  return !(match.winningTeam === 1 || match.winningTeam === 2);
}

function teamSide(match, teamId) {
  const norm = normalizeText(teamId);
  if (normalizeText(match.team1Id) === norm) return 1;
  if (normalizeText(match.team2Id) === norm) return 2;
  return 0;
}

function resolvePendingMatchesForProbability({
  rawData,
  targetTeamId,
  cutoffTimestamp,
  primaryEventId,
  primaryEventWins,
  includeEvents,
}) {
  const includeEventSet = new Set(includeEvents.map((e) => String(e)));

  const candidates = rawData.matches
    .filter((m) => m.matchStartTime <= cutoffTimestamp)
    .filter((m) => isPendingMatch(m))
    .filter((m) => matchHasFullRoster(m))
    .filter((m) => includeEventSet.size === 0 || includeEventSet.has(String(m.eventId)));

  const targetMatches = candidates
    .filter((m) => teamSide(m, targetTeamId) !== 0)
    .sort((a, b) => a.matchStartTime - b.matchStartTime);

  const forced = [];
  if (primaryEventId) {
    const targetInPrimary = targetMatches
      .filter((m) => String(m.eventId) === String(primaryEventId))
      .sort((a, b) => a.matchStartTime - b.matchStartTime);

    const wins = Math.max(0, primaryEventWins);
    targetInPrimary.forEach((match, idx) => {
      const side = teamSide(match, targetTeamId);
      const targetWins = idx < wins;
      const winningTeam = targetWins ? side : (side === 1 ? 2 : 1);
      forced.push({
        matchId: match.matchId,
        winningTeam,
      });
    });

    targetMatches
      .filter((m) => String(m.eventId) !== String(primaryEventId))
      .forEach((match) => {
        const side = teamSide(match, targetTeamId);
        forced.push({
          matchId: match.matchId,
          winningTeam: side === 1 ? 2 : 1,
        });
      });
  }

  const forcedByMatch = new Map(forced.map((f) => [String(f.matchId), f.winningTeam]));
  const variableMatches = candidates.filter((m) => !forcedByMatch.has(String(m.matchId)));

  return {
    candidates,
    variableMatches,
    forcedByMatch,
    targetMatches,
  };
}

function applyResolvedMatches(rawData, resolvedByMatchId) {
  const simData = cloneJson(rawData);
  simData.matches.forEach((m) => {
    const forcedWinner = resolvedByMatchId.get(String(m.matchId));
    if (forcedWinner === 1 || forcedWinner === 2) {
      m.winningTeam = forcedWinner;
      m.forfeited = false;
      m.valveRanked = true;
      ensureEventFinished(simData.events, m.eventId, m.matchStartTime);
    }
  });

  return simData;
}

function evaluateOneScenario(simData, cutoffTimestamp, simPath, targetTeamId) {
  fs.writeFileSync(simPath, JSON.stringify(simData));
  const [, teams] = Ranking.generateRanking(cutoffTimestamp, simPath);
  const team = rankByTeamId(teams)[normalizeText(targetTeamId)];
  if (!team) return null;

  return {
    rank: team.globalRank,
    points: team.rankValue,
  };
}

function percentile(values, pct) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((pct / 100) * (sorted.length - 1))));
  return sorted[idx];
}

function runSingleScenario({
  rawData,
  targetTeam,
  cutoffTimestamp,
  eventId,
  winsRequested,
  targetRank,
  resolvedMatchFile,
}) {
  const [, baseTeams] = Ranking.generateRanking(cutoffTimestamp, resolvedMatchFile);
  const opponents = pickOpponentsFromEvent(rawData, eventId, targetTeam.teamId, baseTeams, winsRequested);

  if (opponents.length < winsRequested) {
    console.error(
      `Not enough opponents with known active roster in event ${eventId}. Requested ${winsRequested}, found ${opponents.length}.`,
    );
    process.exit(1);
  }

  const event = rawData.events.find((ev) => String(ev.eventId) === String(eventId));
  if (!event) {
    console.error(`Event not found for --event '${eventId}'`);
    process.exit(1);
  }

  const simData = cloneJson(rawData);
  const baseMaxTs = simData.matches.reduce((max, m) => Math.max(max, m.matchStartTime), 0);
  const startTs = Math.max(baseMaxTs + 60, Number(event.fmt || 0) || baseMaxTs + 60);

  const syntheticMatches = [];
  for (let i = 0; i < winsRequested; i += 1) {
    const ts = Math.min(startTs + i * 3600, cutoffTimestamp);
    const synthetic = createSyntheticWinMatch({
      eventId: event.eventId,
      eventPage: event.eventPage || event.parent || event.eventName || `sim/${event.eventId}`,
      targetTeam,
      opponentTeam: opponents[i],
      matchStartTime: ts,
      idx: i + 1,
    });
    syntheticMatches.push(synthetic);
  }

  simData.matches.push(...syntheticMatches);
  ensureEventFinished(simData.events, event.eventId, syntheticMatches[syntheticMatches.length - 1].matchStartTime);

  const simPath = path.resolve(__dirname, "../data/sim_qualification.json");
  fs.writeFileSync(simPath, JSON.stringify(simData, null, 2));

  const [, simulatedTeams] = Ranking.generateRanking(cutoffTimestamp, simPath);

  const baseTeamById = rankByTeamId(baseTeams)[normalizeText(targetTeam.teamId)];
  const simTeamById = rankByTeamId(simulatedTeams)[normalizeText(targetTeam.teamId)];

  if (!baseTeamById || !simTeamById) {
    console.error("Could not resolve team ranking in base or simulated snapshot");
    process.exit(1);
  }

  const summary = {
    mode: "single_scenario",
    team: {
      teamId: targetTeam.teamId,
      name: targetTeam.name,
    },
    cutoffTimestamp,
    event: {
      eventId: String(event.eventId),
      eventName: event.eventName,
    },
    winsRequested,
    opponents: opponents.map((o) => ({ teamId: o.teamId, name: o.name })),
    base: {
      globalRank: baseTeamById.globalRank,
      points: Number(baseTeamById.rankValue.toFixed(2)),
    },
    simulated: {
      globalRank: simTeamById.globalRank,
      points: Number(simTeamById.rankValue.toFixed(2)),
    },
    delta: {
      rankImprovement: baseTeamById.globalRank - simTeamById.globalRank,
      points: Number((simTeamById.rankValue - baseTeamById.rankValue).toFixed(2)),
    },
    reachesTargetRank: targetRank > 0 ? simTeamById.globalRank <= targetRank : null,
    targetRank,
    assumption:
      "Only synthetic wins for the selected team were added. Competitors' future results were left unchanged.",
    outputSimDataset: simPath,
  };

  console.log(JSON.stringify(summary, null, 2));
}

function runProbabilityScenario({
  rawData,
  targetTeam,
  cutoffTimestamp,
  targetRank,
  primaryEventId,
  primaryEventWins,
  includeEvents,
  maxExact,
  samples,
}) {
  if (!Number.isFinite(targetRank) || targetRank <= 0) {
    console.error("--target-rank is required in --probability mode");
    process.exit(1);
  }

  const preparation = resolvePendingMatchesForProbability({
    rawData,
    targetTeamId: targetTeam.teamId,
    cutoffTimestamp,
    primaryEventId,
    primaryEventWins,
    includeEvents,
  });

  const variableMatches = preparation.variableMatches;
  const forcedByMatch = preparation.forcedByMatch;
  const totalExactScenarios = 2 ** variableMatches.length;
  const exhaustive = variableMatches.length <= maxExact;
  const runs = exhaustive ? totalExactScenarios : samples;

  if (runs <= 0) {
    console.error("No scenarios available to evaluate in --probability mode");
    process.exit(1);
  }

  const simPath = path.resolve(__dirname, "../data/sim_qualification_probability.json");
  let qualifiedCount = 0;
  const ranks = [];
  const points = [];

  for (let runIdx = 0; runIdx < runs; runIdx += 1) {
    const resolvedByMatch = new Map(forcedByMatch);

    variableMatches.forEach((match, idx) => {
      let winner;
      if (exhaustive) {
        const bit = (runIdx >> idx) & 1;
        winner = bit === 0 ? 1 : 2;
      } else {
        winner = Math.random() < 0.5 ? 1 : 2;
      }
      resolvedByMatch.set(String(match.matchId), winner);
    });

    const simData = applyResolvedMatches(rawData, resolvedByMatch);
    const evaluated = evaluateOneScenario(simData, cutoffTimestamp, simPath, targetTeam.teamId);

    if (!evaluated) continue;
    ranks.push(evaluated.rank);
    points.push(evaluated.points);

    if (evaluated.rank <= targetRank) {
      qualifiedCount += 1;
    }
  }

  const completedRuns = ranks.length;
  const summary = {
    mode: "probability",
    team: {
      teamId: targetTeam.teamId,
      name: targetTeam.name,
    },
    cutoffTimestamp,
    targetRank,
    model: {
      primaryEventId: primaryEventId || null,
      primaryEventWins,
      forceLossesOutsidePrimaryEvent: Boolean(primaryEventId),
      includeEvents: includeEvents,
    },
    scenarioSpace: {
      pendingMatchesConsidered: preparation.candidates.length,
      targetTeamPendingMatches: preparation.targetMatches.length,
      variableMatches: variableMatches.length,
      forcedMatches: forcedByMatch.size,
      exhaustive,
      maxExact,
      totalExactScenarios,
      simulatedRuns: completedRuns,
    },
    qualification: {
      qualifiedRuns: qualifiedCount,
      probability: Number((qualifiedCount / Math.max(1, completedRuns)).toFixed(6)),
    },
    rankDistribution: {
      best: completedRuns > 0 ? Math.min(...ranks) : null,
      p10: percentile(ranks, 10),
      p50: percentile(ranks, 50),
      p90: percentile(ranks, 90),
      worst: completedRuns > 0 ? Math.max(...ranks) : null,
    },
    pointsDistribution: {
      min: completedRuns > 0 ? Number(Math.min(...points).toFixed(2)) : null,
      p50: percentile(points, 50) === null ? null : Number(percentile(points, 50).toFixed(2)),
      max: completedRuns > 0 ? Number(Math.max(...points).toFixed(2)) : null,
    },
    assumptions: [
      "Se resolvieron todos los partidos pendientes antes del cutoff con probabilidad 50/50 por lado (o exhaustivo si el espacio era pequeño).",
      "El equipo objetivo se forzó a ganar N partidos en el evento primario y perder el resto de sus pendientes fuera de ese evento.",
      "La estructura de emparejamientos futuros es la que ya existe en el dataset; no se crean cruces nuevos.",
    ],
  };

  console.log(JSON.stringify(summary, null, 2));
}

function run() {
  const args = parseArgs(process.argv);

  const matchFile = args.file || "../data/matchdata.json";
  const resolvedMatchFile = path.resolve(__dirname, matchFile);
  const teamNeedle = args.team || "gentle mates";
  const eventId = args.event;
  const winsRequested = Number(args.wins || 0);
  const cutoffTimestamp = toTimestamp(args.cutoff || "2026-04-06T23:59:59Z");
  const targetRank = Number(args["target-rank"] || 0);
  const listEventsMode = Boolean(args["list-events"]);
  const probabilityMode = Boolean(args.probability);
  const primaryEventId = args["primary-event"] || eventId || null;
  const primaryEventWins = Number(args["primary-wins"] || args.wins || 0);
  const includeEvents = parseCsv(args["include-events"]);
  const maxExact = Number(args["max-exact"] || 18);
  const samples = Number(args.samples || 5000);

  if (!fs.existsSync(resolvedMatchFile)) {
    console.error(`Input file not found: ${resolvedMatchFile}`);
    process.exit(1);
  }
  if (!Number.isFinite(cutoffTimestamp) || cutoffTimestamp <= 0) {
    console.error("Invalid --cutoff, expected unix timestamp or ISO date");
    process.exit(1);
  }
  if (!listEventsMode && !probabilityMode && !eventId) {
    console.error("Missing required --event <eventId>");
    process.exit(1);
  }
  if (!listEventsMode && !probabilityMode && (!Number.isFinite(winsRequested) || winsRequested <= 0)) {
    console.error("--wins must be a positive integer");
    process.exit(1);
  }

  const rawData = JSON.parse(fs.readFileSync(resolvedMatchFile, "utf-8"));

  const [, baseTeams] = Ranking.generateRanking(cutoffTimestamp, resolvedMatchFile);
  const targetTeam = pickClosestTeam(baseTeams, teamNeedle);

  if (!targetTeam) {
    console.error(`Team not found for --team '${teamNeedle}'`);
    process.exit(1);
  }

  if (listEventsMode) {
    const events = listEvents(rawData, targetTeam, cutoffTimestamp);
    console.log(
      JSON.stringify(
        {
          team: { teamId: targetTeam.teamId, name: targetTeam.name },
          cutoffTimestamp,
          events,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (probabilityMode) {
    runProbabilityScenario({
      rawData,
      targetTeam,
      cutoffTimestamp,
      targetRank,
      primaryEventId,
      primaryEventWins,
      includeEvents,
      maxExact,
      samples,
    });
    return;
  }

  runSingleScenario({
    rawData,
    targetTeam,
    cutoffTimestamp,
    eventId,
    winsRequested,
    targetRank,
    resolvedMatchFile,
  });
}

run();
