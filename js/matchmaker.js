/**
 * PickleVision Open-Play Fair Rotation & Win-Rate Balanced Matchmaker
 * Pure ES module with zero DOM dependencies (runs in Browser & Node.js).
 *
 * Features:
 * 1. Fair Play-Count Selection:
 *    - Strictly prioritizes players with the fewest games played so everyone plays equal rounds (spread <= 1).
 *    - Tie-breaks by longest rest duration + lowest partner/opponent repetition + randomness.
 * 2. Partner & Opponent Variety Optimization:
 *    - Tracks symmetric partner & opponent matrices so everyone teams up with and faces as many distinct players as possible.
 * 3. Optional Win-Rate Balanced Mode ("高勝率搭低勝率"):
 *    - Uses Laplace/Bayesian smoothed win rate `(wins + 0.5) / (gamesPlayed + 1)` so 4-0 outranks 1-0 and 0-0 sits at 50%.
 *    - In Doubles: pairs high-win-rate players with low-win-rate players while minimizing inter-team strength gap,
 *      AND still rotates partners across rounds instead of locking the same pair forever.
 *    - In Singles: matches players with closer win rates while rotating opponents.
 * 4. Full Match History, Undo Last Record, and JSON Serialization for localStorage persistence.
 */

function pairKey(idA, idB) {
  return idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`;
}

/**
 * Generate combinations of size `k` from `items`.
 * If total combinations would be large, returns a randomized sample capped at `maxSamples`.
 */
function sampleCombinations(items, k, rng, maxSamples = 64) {
  const n = items.length;
  if (k <= 0) return [[]];
  if (k >= n) return [items.slice()];

  // Compute exact C(n, k) to decide exhaustive vs sampled
  let total = 1;
  for (let i = 1; i <= k; i++) {
    total = (total * (n - k + i)) / i;
    if (total > maxSamples) break;
  }

  if (total <= maxSamples) {
    const out = [];
    const cur = [];
    const dfs = (start) => {
      if (cur.length === k) {
        out.push(cur.slice());
        return;
      }
      for (let i = start; i <= n - (k - cur.length); i++) {
        cur.push(items[i]);
        dfs(i + 1);
        cur.pop();
      }
    };
    dfs(0);
    return out;
  }

  // Deterministic/randomized unique subset sampling biased slightly toward earlier (more-rested) entries
  const seen = new Set();
  const out = [];
  let attempts = 0;
  while (out.length < maxSamples && attempts < maxSamples * 4) {
    attempts += 1;
    const pool = items.slice();
    // Fisher-Yates partial shuffle
    for (let i = 0; i < k; i++) {
      const j = i + Math.floor(rng() * (pool.length - i));
      const tmp = pool[i];
      pool[i] = pool[j];
      pool[j] = tmp;
    }
    const chosen = pool.slice(0, k);
    const sig = chosen
      .map((p) => p.id)
      .sort()
      .join(',');
    if (!seen.has(sig)) {
      seen.add(sig);
      out.push(chosen);
    }
  }
  return out;
}

/**
 * Split raw name input string by newlines, commas, Chinese commas/pauses, semicolons, or whitespace.
 */
export function parsePlayerNames(rawInput) {
  return String(rawInput || '')
    .split(/[\r\n,，、;；\s]+/)
    .map((s) => s.trim().slice(0, 14))
    .filter(Boolean);
}

/**
 * Bayesian smoothed win rate in (0, 1):
 * - 0W-0L -> 0.500
 * - 1W-0L -> 0.750, 4W-0L -> 0.900
 * - 0W-1L -> 0.250, 0W-4L -> 0.100
 */
export function getEffectiveWinRate(player) {
  return (player.wins + 0.5) / (player.gamesPlayed + 1);
}

/**
 * Exact raw win rate in [0, 1], or null if 0 games played.
 */
export function getRawWinRate(player) {
  if (!player.gamesPlayed) return null;
  return player.wins / player.gamesPlayed;
}

export class MatchmakerEngine {
  constructor(initialData = null) {
    this.players = [];
    this.partnerCounts = {};
    this.opponentCounts = {};
    this.history = [];
    this.roundCount = 0;
    this.balanceByWinRate = false;
    this.autoRecordOnFinish = true;
    this.currentMatch = null;
    this._undoStack = [];
    this._idSeq = 1;

    if (initialData) {
      this.loadFromJSON(initialData);
    }
  }

  _nextId() {
    this._idSeq += 1;
    return `p${Date.now().toString(36)}_${this._idSeq}`;
  }

  _getPartnerCount(idA, idB) {
    return this.partnerCounts[pairKey(idA, idB)] || 0;
  }

  _getOpponentCount(idA, idB) {
    return this.opponentCounts[pairKey(idA, idB)] || 0;
  }

  _incPartnerCount(idA, idB) {
    const k = pairKey(idA, idB);
    this.partnerCounts[k] = (this.partnerCounts[k] || 0) + 1;
  }

  _incOpponentCount(idA, idB) {
    const k = pairKey(idA, idB);
    this.opponentCounts[k] = (this.opponentCounts[k] || 0) + 1;
  }

  getPlayerById(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  addPlayers(rawInput) {
    const names = Array.isArray(rawInput) ? rawInput : parsePlayerNames(rawInput);
    const existingLower = new Set(this.players.map((p) => p.name.toLowerCase()));
    const added = [];
    const skipped = [];

    for (const raw of names) {
      const name = String(raw || '').trim().slice(0, 14);
      if (!name) continue;
      if (existingLower.has(name.toLowerCase())) {
        skipped.push(name);
        continue;
      }
      existingLower.add(name.toLowerCase());
      const player = {
        id: this._nextId(),
        name,
        active: true,
        gamesPlayed: 0,
        wins: 0,
        losses: 0,
        consecutiveRest: 0,
        lastPlayedRound: -1,
      };
      this.players.push(player);
      added.push(player);
    }

    return { added, skipped };
  }

  removePlayer(id) {
    const idx = this.players.findIndex((p) => p.id === id);
    if (idx === -1) return false;
    this.players.splice(idx, 1);

    // Clear unrecorded preview if it references removed player
    if (
      this.currentMatch &&
      !this.currentMatch.recorded &&
      (this.currentMatch.teamA.includes(id) || this.currentMatch.teamB.includes(id))
    ) {
      this.currentMatch = null;
    }
    return true;
  }

  togglePlayerActive(id) {
    const player = this.getPlayerById(id);
    if (!player) return null;
    player.active = !player.active;
    return player.active;
  }

  setBalanceByWinRate(enabled) {
    this.balanceByWinRate = Boolean(enabled);
  }

  setAutoRecordOnFinish(enabled) {
    this.autoRecordOnFinish = Boolean(enabled);
  }

  resetStatsKeepPlayers() {
    for (const p of this.players) {
      p.gamesPlayed = 0;
      p.wins = 0;
      p.losses = 0;
      p.consecutiveRest = 0;
      p.lastPlayedRound = -1;
    }
    this.partnerCounts = {};
    this.opponentCounts = {};
    this.history = [];
    this.roundCount = 0;
    this.currentMatch = null;
    this._undoStack = [];
  }

  clearAllPlayers() {
    this.players = [];
    this.resetStatsKeepPlayers();
  }

  /**
   * Evaluate one doubles partition Team A = [a1, a2] vs Team B = [b1, b2].
   * Lower cost = better match.
   */
  _scoreDoublesPartition(a1, a2, b1, b2, { balanceByWinRate, rng }) {
    const pA = this._getPartnerCount(a1.id, a2.id);
    const pB = this._getPartnerCount(b1.id, b2.id);
    const opps = [
      this._getOpponentCount(a1.id, b1.id),
      this._getOpponentCount(a1.id, b2.id),
      this._getOpponentCount(a2.id, b1.id),
      this._getOpponentCount(a2.id, b2.id),
    ];

    if (!balanceByWinRate) {
      // Primary: partner novelty; Secondary: opponent novelty; Tertiary: random tie-break
      const partnerCost = (pA + pB) * 100 + (pA * pA + pB * pB) * 20;
      const opponentCost = opps.reduce((sum, c) => sum + c * 18 + c * c * 4, 0);
      return partnerCost + opponentCost + rng() * 6;
    }

    // Win-Rate Balanced Mode ("高勝率搭低勝率"):
    // 1. Minimize inter-team average win-rate gap
    // 2. Maximize intra-team spread (pair highest win-rate with lowest win-rate)
    // 3. Still penalize repeated partners so teammates rotate among balanced options
    const wA1 = getEffectiveWinRate(a1);
    const wA2 = getEffectiveWinRate(a2);
    const wB1 = getEffectiveWinRate(b1);
    const wB2 = getEffectiveWinRate(b2);

    const avgA = (wA1 + wA2) * 0.5;
    const avgB = (wB1 + wB2) * 0.5;
    const teamGap = Math.abs(avgA - avgB);

    const spreadA = Math.abs(wA1 - wA2);
    const spreadB = Math.abs(wB1 - wB2);
    const highLowBonus = (spreadA + spreadB) * 75 + Math.max(spreadA, spreadB) * 35;

    const balanceCost = teamGap * 260 - highLowBonus;
    const partnerCost = (pA + pB) * 32 + (pA * pA + pB * pB) * 8;
    const opponentCost = opps.reduce((sum, c) => sum + c * 6, 0);
    return balanceCost + partnerCost + opponentCost + rng() * 4;
  }

  /**
   * Evaluate one singles matchup Team A = [p1] vs Team B = [p2].
   */
  _scoreSinglesMatch(p1, p2, { balanceByWinRate, rng }) {
    const opp = this._getOpponentCount(p1.id, p2.id);
    const noveltyCost = opp * 80 + opp * opp * 15;
    if (!balanceByWinRate) {
      return noveltyCost + rng() * 6;
    }
    const gap = Math.abs(getEffectiveWinRate(p1) - getEffectiveWinRate(p2));
    return gap * 200 + opp * 35 + rng() * 4;
  }

  /**
   * Select players with fewest games played (strictly enforcing fair play count)
   * and compute the optimal teammate/opponent pairing.
   */
  generateNextMatch({
    mode = 'doubles',
    balanceByWinRate = this.balanceByWinRate,
    rng = Math.random,
    avoidSameAsCurrent = false,
  } = {}) {
    const validMode = mode === 'singles' ? 'singles' : 'doubles';
    const needed = validMode === 'doubles' ? 4 : 2;
    const active = this.players.filter((p) => p.active);

    if (active.length < needed) {
      return {
        ok: false,
        error: `目前僅有 ${active.length} 位上場中球員，${validMode === 'doubles' ? '雙打需要至少 4 人' : '單打需要至少 2 人'}`,
      };
    }

    // Group active players by gamesPlayed ascending (hard fairness constraint!)
    const byGames = new Map();
    for (const p of active) {
      if (!byGames.has(p.gamesPlayed)) byGames.set(p.gamesPlayed, []);
      byGames.get(p.gamesPlayed).push(p);
    }
    const sortedCounts = Array.from(byGames.keys()).sort((a, b) => a - b);

    const locked = [];
    let boundaryGroup = [];
    for (const cnt of sortedCounts) {
      const grp = byGames.get(cnt);
      if (locked.length + grp.length <= needed) {
        locked.push(...grp);
      } else {
        boundaryGroup = grp.slice();
        break;
      }
    }

    const slotsLeft = needed - locked.length;
    // Order boundaryGroup by longest rest first, with random shuffle inside ties
    boundaryGroup.sort((a, b) => {
      if (b.consecutiveRest !== a.consecutiveRest) return b.consecutiveRest - a.consecutiveRest;
      if (a.lastPlayedRound !== b.lastPlayedRound) return a.lastPlayedRound - b.lastPlayedRound;
      return rng() - 0.5;
    });

    const maxRestInBoundary = boundaryGroup.length > 0 ? boundaryGroup[0].consecutiveRest : 0;
    const candidateSubsets =
      slotsLeft === 0
        ? [[]]
        : sampleCombinations(boundaryGroup, slotsLeft, rng, 64);

    // Signature of previous unrecorded match if user clicked "重抽"
    const prevSig =
      avoidSameAsCurrent && this.currentMatch && !this.currentMatch.recorded
        ? this._matchSignature(this.currentMatch.teamA, this.currentMatch.teamB)
        : null;

    let bestChoice = null;
    let bestCost = Infinity;

    for (const extra of candidateSubsets) {
      const selected = [...locked, ...extra];

      // Rest fairness penalty: slightly penalize skipping players who have waited longer in the same gamesPlayed tier
      let restPenalty = 0;
      for (const p of extra) {
        restPenalty += (maxRestInBoundary - p.consecutiveRest) * 28;
      }

      const partitions =
        validMode === 'doubles'
          ? [
              { a: [selected[0], selected[1]], b: [selected[2], selected[3]] },
              { a: [selected[0], selected[2]], b: [selected[1], selected[3]] },
              { a: [selected[0], selected[3]], b: [selected[1], selected[2]] },
            ]
          : [{ a: [selected[0]], b: [selected[1]] }];

      for (const part of partitions) {
        const partCost =
          validMode === 'doubles'
            ? this._scoreDoublesPartition(part.a[0], part.a[1], part.b[0], part.b[1], {
                balanceByWinRate,
                rng,
              })
            : this._scoreSinglesMatch(part.a[0], part.b[0], { balanceByWinRate, rng });

        const sig = this._matchSignature(
          part.a.map((p) => p.id),
          part.b.map((p) => p.id)
        );
        const rerollPenalty = prevSig && sig === prevSig ? 55 : 0;
        const totalCost = restPenalty + partCost + rerollPenalty;

        if (totalCost < bestCost) {
          bestCost = totalCost;
          bestChoice = part;
        }
      }
    }

    // Randomly orient Team A vs Team B 50/50
    let teamAPlayers = bestChoice.a;
    let teamBPlayers = bestChoice.b;
    if (rng() < 0.5) {
      const tmp = teamAPlayers;
      teamAPlayers = teamBPlayers;
      teamBPlayers = tmp;
    }

    const playingIds = new Set([...teamAPlayers, ...teamBPlayers].map((p) => p.id));
    const restingPlayers = active.filter((p) => !playingIds.has(p.id));

    const avgRate = (arr) =>
      arr.reduce((sum, p) => sum + getEffectiveWinRate(p), 0) / Math.max(1, arr.length);

    const match = {
      id: `m_${Date.now().toString(36)}_${Math.floor(rng() * 1e5)}`,
      mode: validMode,
      balanceByWinRate: Boolean(balanceByWinRate),
      teamA: teamAPlayers.map((p) => p.id),
      teamB: teamBPlayers.map((p) => p.id),
      teamANames: teamAPlayers.map((p) => p.name),
      teamBNames: teamBPlayers.map((p) => p.name),
      teamALabel: teamAPlayers.map((p) => p.name).join(' & '),
      teamBLabel: teamBPlayers.map((p) => p.name).join(' & '),
      teamAAvgWinRate: Number(avgRate(teamAPlayers).toFixed(3)),
      teamBAvgWinRate: Number(avgRate(teamBPlayers).toFixed(3)),
      resting: restingPlayers.map((p) => p.id),
      restingNames: restingPlayers.map((p) => p.name),
      recorded: false,
      appliedToScoreboard: false,
    };

    this.currentMatch = match;
    return { ok: true, match };
  }

  _matchSignature(teamAIds, teamBIds) {
    const a = [...teamAIds].sort().join('+');
    const b = [...teamBIds].sort().join('+');
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  markCurrentApplied() {
    if (this.currentMatch) {
      this.currentMatch.appliedToScoreboard = true;
    }
  }

  /**
   * Record the outcome of `currentMatch`, updating gamesPlayed, wins, losses,
   * consecutiveRest, and partner/opponent matrices.
   */
  recordMatchResult(winnerTeam, { scoreA = null, scoreB = null } = {}) {
    if (!this.currentMatch) {
      return { ok: false, error: '目前沒有待結算的配對場次' };
    }
    if (this.currentMatch.recorded) {
      return { ok: false, error: '此場次已記錄過戰績' };
    }
    if (winnerTeam !== 'A' && winnerTeam !== 'B') {
      throw new Error(`Invalid winnerTeam: ${winnerTeam}`);
    }

    // Save snapshot for Undo
    this._undoStack.push(this.toJSON());
    if (this._undoStack.length > 30) this._undoStack.shift();

    const m = this.currentMatch;
    this.roundCount += 1;
    const playingIds = new Set([...m.teamA, ...m.teamB]);

    for (const p of this.players) {
      if (playingIds.has(p.id)) {
        p.gamesPlayed += 1;
        const onWinner = (winnerTeam === 'A' ? m.teamA : m.teamB).includes(p.id);
        if (onWinner) p.wins += 1;
        else p.losses += 1;
        p.consecutiveRest = 0;
        p.lastPlayedRound = this.roundCount;
      } else if (p.active) {
        p.consecutiveRest += 1;
      }
    }

    // Update teammate matrix
    if (m.teamA.length === 2) this._incPartnerCount(m.teamA[0], m.teamA[1]);
    if (m.teamB.length === 2) this._incPartnerCount(m.teamB[0], m.teamB[1]);

    // Update opponent matrix
    for (const aId of m.teamA) {
      for (const bId of m.teamB) {
        this._incOpponentCount(aId, bId);
      }
    }

    m.recorded = true;
    m.winner = winnerTeam;

    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const record = {
      id: m.id,
      round: this.roundCount,
      time,
      mode: m.mode,
      balanceByWinRate: m.balanceByWinRate,
      teamA: [...m.teamA],
      teamB: [...m.teamB],
      teamALabel: m.teamALabel,
      teamBLabel: m.teamBLabel,
      winner: winnerTeam,
      scoreA,
      scoreB,
    };
    this.history.unshift(record);
    if (this.history.length > 100) this.history.length = 100;

    return { ok: true, record };
  }

  undoLastMatchRecord() {
    if (this._undoStack.length === 0) return false;
    const prev = this._undoStack.pop();
    this.loadFromJSON(prev);
    return true;
  }

  get canUndoRecord() {
    return this._undoStack.length > 0;
  }

  getStatsSummary() {
    const active = this.players.filter((p) => p.active);
    const games = active.map((p) => p.gamesPlayed);
    const minGames = games.length ? Math.min(...games) : 0;
    const maxGames = games.length ? Math.max(...games) : 0;

    // Partner coverage among active players
    let totalPairs = 0;
    let partneredPairs = 0;
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        totalPairs += 1;
        if (this._getPartnerCount(active[i].id, active[j].id) > 0) {
          partneredPairs += 1;
        }
      }
    }
    const partnerCoveragePct =
      totalPairs > 0 ? Math.round((partneredPairs / totalPairs) * 100) : 0;

    const playerStats = this.players.map((p) => {
      const rawWr = getRawWinRate(p);
      return {
        ...p,
        rawWinRate: rawWr,
        winRatePct: rawWr === null ? null : Math.round(rawWr * 100),
        effectiveWinRate: Number(getEffectiveWinRate(p).toFixed(3)),
      };
    });

    return {
      totalPlayers: this.players.length,
      activeCount: active.length,
      totalMatches: this.history.length,
      minGames,
      maxGames,
      gameSpread: maxGames - minGames,
      partnerCoveragePct,
      players: playerStats,
      currentMatch: this.currentMatch,
      history: this.history,
      balanceByWinRate: this.balanceByWinRate,
      autoRecordOnFinish: this.autoRecordOnFinish,
      canUndoRecord: this.canUndoRecord,
    };
  }

  toJSON() {
    return {
      players: this.players.map((p) => ({ ...p })),
      partnerCounts: { ...this.partnerCounts },
      opponentCounts: { ...this.opponentCounts },
      history: this.history.map((h) => ({ ...h })),
      roundCount: this.roundCount,
      balanceByWinRate: this.balanceByWinRate,
      autoRecordOnFinish: this.autoRecordOnFinish,
      currentMatch: this.currentMatch
        ? {
            ...this.currentMatch,
            teamA: [...this.currentMatch.teamA],
            teamB: [...this.currentMatch.teamB],
            teamANames: [...this.currentMatch.teamANames],
            teamBNames: [...this.currentMatch.teamBNames],
            resting: [...this.currentMatch.resting],
            restingNames: [...this.currentMatch.restingNames],
          }
        : null,
    };
  }

  loadFromJSON(data) {
    if (!data || typeof data !== 'object') return;
    this.players = Array.isArray(data.players)
      ? data.players.map((p) => ({
          id: String(p.id || this._nextId()),
          name: String(p.name || '').slice(0, 14),
          active: p.active !== false,
          gamesPlayed: Number(p.gamesPlayed) || 0,
          wins: Number(p.wins) || 0,
          losses: Number(p.losses) || 0,
          consecutiveRest: Number(p.consecutiveRest) || 0,
          lastPlayedRound: typeof p.lastPlayedRound === 'number' ? p.lastPlayedRound : -1,
        }))
      : [];
    this.partnerCounts = data.partnerCounts && typeof data.partnerCounts === 'object'
      ? { ...data.partnerCounts }
      : {};
    this.opponentCounts = data.opponentCounts && typeof data.opponentCounts === 'object'
      ? { ...data.opponentCounts }
      : {};
    this.history = Array.isArray(data.history) ? data.history.map((h) => ({ ...h })) : [];
    this.roundCount = Number(data.roundCount) || 0;
    this.balanceByWinRate = Boolean(data.balanceByWinRate);
    this.autoRecordOnFinish = data.autoRecordOnFinish !== false;
    this.currentMatch = data.currentMatch ? { ...data.currentMatch } : null;
  }
}
