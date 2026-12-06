/**
 * PickleVision Official Pickleball Scoring Engine
 * Pure ES module with zero DOM dependencies (runs in Browser & Node.js).
 *
 * Implements USA Pickleball official rules:
 * - Doubles 3-number callout (Serving-Receiving-Server#), starting at 0-0-2
 * - Singles 2-number callout (Serving-Receiving), starting at 0-0
 * - Side-out scoring (only serving team scores points)
 * - Target scores 11 / 15 / 21 with configurable Win by 2
 * - Game point / Deuce detection & Even (Right) / Odd (Left) service court indicator
 * - Court side swap (maps camera Left/Right to logical Team A/B)
 * - Full immutable Undo history stack
 */

export const VALID_MODES = ['doubles', 'singles'];
export const VALID_TARGETS = [11, 15, 21];
export const PRESET_TARGETS = [7, 11, 15, 21];
export const MIN_TARGET_SCORE = 1;
export const MAX_TARGET_SCORE = 99;

export function normalizeTargetScore(value, fallback = 11) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num < MIN_TARGET_SCORE) return fallback;
  return Math.min(MAX_TARGET_SCORE, num);
}

const MAX_HISTORY = 200;
const MAX_LOGS = 80;

function cloneState(state) {
  return {
    mode: state.mode,
    targetScore: state.targetScore,
    winByTwo: state.winByTwo,
    scores: { A: state.scores.A, B: state.scores.B },
    servingTeam: state.servingTeam,
    serverNumber: state.serverNumber,
    sides: { left: state.sides.left, right: state.sides.right },
    teams: {
      A: { ...state.teams.A },
      B: { ...state.teams.B },
    },
    winner: state.winner,
    rallyCount: state.rallyCount,
    logs: state.logs.map((entry) => ({ ...entry })),
  };
}

export function oppositeTeam(teamId) {
  return teamId === 'A' ? 'B' : 'A';
}

export function oppositeSide(side) {
  return side === 'left' ? 'right' : 'left';
}

export class PickleballScoringEngine {
  constructor(options = {}) {
    const mode = VALID_MODES.includes(options.mode) ? options.mode : 'doubles';
    const targetScore = normalizeTargetScore(options.targetScore, 11);
    const winByTwo = options.winByTwo !== undefined ? Boolean(options.winByTwo) : true;
    const startingServer = options.startingServer === 'B' ? 'B' : 'A';

    this.state = {
      mode,
      targetScore,
      winByTwo,
      scores: { A: 0, B: 0 },
      servingTeam: startingServer,
      serverNumber: mode === 'doubles' ? 2 : 1,
      sides: { left: 'A', right: 'B' },
      teams: {
        A: { id: 'A', name: options.teamAName || '藍隊', color: '#3b9eff' },
        B: { id: 'B', name: options.teamBName || '橘隊', color: '#ff7a2f' },
      },
      winner: null,
      rallyCount: 0,
      logs: [],
    };

    this.history = [];
    this.listeners = new Set();

    this._appendLog({
      type: 'match_start',
      summary: `開局（${mode === 'doubles' ? '雙打 0-0-2' : '單打 0-0'}，${targetScore}分制）`,
      source: 'system',
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _emit(event) {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot, event);
    }
  }

  _pushHistory() {
    this.history.push(cloneState(this.state));
    if (this.history.length > MAX_HISTORY) {
      this.history.shift();
    }
  }

  _appendLog({ type, summary, source = 'manual', teamId = null, side = null }) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    this.state.logs.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: `${hh}:${mm}:${ss}`,
      type,
      summary,
      source,
      teamId,
      side,
      callout: this.getCallout(),
    });
    if (this.state.logs.length > MAX_LOGS) {
      this.state.logs.length = MAX_LOGS;
    }
  }

  _checkWinner() {
    const { scores, targetScore, winByTwo } = this.state;
    const diff = Math.abs(scores.A - scores.B);
    const minLead = winByTwo ? 2 : 1;

    if (scores.A >= targetScore && scores.A > scores.B && diff >= minLead) {
      return 'A';
    }
    if (scores.B >= targetScore && scores.B > scores.A && diff >= minLead) {
      return 'B';
    }
    return null;
  }

  getTeamOnSide(side) {
    return this.state.sides[side === 'right' ? 'right' : 'left'];
  }

  getSideOfTeam(teamId) {
    return this.state.sides.left === teamId ? 'left' : 'right';
  }

  getCallout() {
    const servingScore = this.state.scores[this.state.servingTeam];
    const receivingScore = this.state.scores[oppositeTeam(this.state.servingTeam)];
    if (this.state.mode === 'doubles') {
      return `${servingScore}-${receivingScore}-${this.state.serverNumber}`;
    }
    return `${servingScore}-${receivingScore}`;
  }

  getServiceCourt() {
    const servingScore = this.state.scores[this.state.servingTeam];
    const isEven = servingScore % 2 === 0;
    return {
      parity: isEven ? 'even' : 'odd',
      courtSide: isEven ? 'right' : 'left',
      label: isEven ? '右發球區（偶數）' : '左發球區（奇數）',
      shortLabel: isEven ? '右區 · 偶數' : '左區 · 奇數',
    };
  }

  getGamePointInfo() {
    const { scores, servingTeam, targetScore, winByTwo, winner } = this.state;
    if (winner) {
      return {
        isGamePoint: false,
        isDeuce: false,
        teamId: null,
        label: '',
      };
    }

    const receivingTeam = oppositeTeam(servingTeam);
    const sScore = scores[servingTeam];
    const rScore = scores[receivingTeam];
    const minLead = winByTwo ? 2 : 1;

    const isDeuce =
      winByTwo && sScore >= targetScore - 1 && rScore >= targetScore - 1 && sScore === rScore;

    const nextServingScore = sScore + 1;
    const isGamePoint =
      nextServingScore >= targetScore && nextServingScore - rScore >= minLead;

    let label = '';
    if (isGamePoint) {
      label = `局末點 · ${this.state.teams[servingTeam].name}`;
    } else if (isDeuce) {
      label = '平分延長（Deuce）';
    }

    return {
      isGamePoint,
      isDeuce,
      teamId: isGamePoint ? servingTeam : null,
      label,
    };
  }

  buildSpeechAnnouncement(event) {
    const { teams, servingTeam, serverNumber, mode, scores, winner } = this.state;
    const sScore = scores[servingTeam];
    const rScore = scores[oppositeTeam(servingTeam)];
    const court = this.getServiceCourt();
    const gp = this.getGamePointInfo();
    const serveText =
      mode === 'doubles' ? `，第${serverNumber === 1 ? '一' : '二'}發球手` : '';
    const courtText = court.parity === 'even' ? '，右發球區' : '，左發球區';

    if (winner) {
      const wName = teams[winner].name;
      const lScore = scores[oppositeTeam(winner)];
      return `比賽結束，${wName}獲勝，${scores[winner]}比${lScore}`;
    }

    if (event?.type === 'side_out') {
      const prefix = gp.isGamePoint ? '換發球，局末點！' : '換發球，';
      return `${prefix}${teams[servingTeam].name}發球，${sScore}比${rScore}${serveText}${courtText}`;
    }

    if (event?.type === 'second_server') {
      const prefix = gp.isGamePoint ? '換第二發球手，局末點！' : '第二發球手，';
      return `${prefix}${sScore}比${rScore}${courtText}`;
    }

    if (event?.type === 'point') {
      const prefix = gp.isGamePoint ? '局末點！' : '';
      return `${prefix}${sScore}比${rScore}${serveText}${courtText}`;
    }

    if (event?.type === 'swap_sides') {
      return `雙方換場，左側${teams[this.state.sides.left].name}，右側${teams[this.state.sides.right].name}`;
    }

    if (event?.type === 'undo') {
      return `已復原，目前比數${sScore}比${rScore}${serveText}`;
    }

    return `${sScore}比${rScore}${serveText}${courtText}`;
  }

  getSnapshot() {
    const cloned = cloneState(this.state);
    return {
      ...cloned,
      callout: this.getCallout(),
      serviceCourt: this.getServiceCourt(),
      gamePoint: this.getGamePointInfo(),
      canUndo: this.history.length > 0,
      historyLength: this.history.length,
      leftTeam: cloned.teams[cloned.sides.left],
      rightTeam: cloned.teams[cloned.sides.right],
      leftScore: cloned.scores[cloned.sides.left],
      rightScore: cloned.scores[cloned.sides.right],
    };
  }

  /**
   * Official rally resolution:
   * - If rallyWinner === servingTeam: serving team scores +1 (and may win the match).
   * - If rallyWinner !== servingTeam:
   *     - Doubles & serverNumber === 1 -> serverNumber becomes 2.
   *     - Doubles & serverNumber === 2 -> Side-out (serve switches, serverNumber = 1).
   *     - Singles -> Side-out (serve switches).
   */
  awardRallyToTeam(teamId, { reason = '', source = 'manual' } = {}) {
    if (teamId !== 'A' && teamId !== 'B') {
      throw new Error(`Invalid teamId: ${teamId}`);
    }
    if (this.state.winner) {
      return { changed: false, event: null, snapshot: this.getSnapshot() };
    }

    this._pushHistory();
    this.state.rallyCount += 1;

    const winnerName = this.state.teams[teamId].name;
    const side = this.getSideOfTeam(teamId);
    const reasonSuffix = reason ? `（${reason}）` : '';
    let event;

    if (teamId === this.state.servingTeam) {
      this.state.scores[teamId] += 1;
      const matchWinner = this._checkWinner();
      if (matchWinner) {
        this.state.winner = matchWinner;
        event = {
          type: 'match_win',
          teamId: matchWinner,
          side,
          reason,
          source,
          summary: `${winnerName} 贏得比賽！最終比數 ${this.state.scores[matchWinner]}:${this.state.scores[oppositeTeam(matchWinner)]}${reasonSuffix}`,
        };
      } else {
        const gp = this.getGamePointInfo();
        event = {
          type: 'point',
          teamId,
          side,
          reason,
          source,
          isGamePoint: gp.isGamePoint,
          summary: `${winnerName} 得分 → ${this.getCallout()}${gp.isGamePoint ? '（局末點）' : ''}${reasonSuffix}`,
        };
      }
    } else if (this.state.mode === 'doubles' && this.state.serverNumber === 1) {
      this.state.serverNumber = 2;
      event = {
        type: 'second_server',
        teamId,
        side,
        reason,
        source,
        summary: `${winnerName} 擋下發球 → 換第二發球手 ${this.getCallout()}${reasonSuffix}`,
      };
    } else {
      const nextServer = oppositeTeam(this.state.servingTeam);
      this.state.servingTeam = nextServer;
      this.state.serverNumber = 1;
      event = {
        type: 'side_out',
        teamId: nextServer,
        side: this.getSideOfTeam(nextServer),
        reason,
        source,
        summary: `換發球（Side-out）→ ${this.state.teams[nextServer].name} 發球 ${this.getCallout()}${reasonSuffix}`,
      };
    }

    event.speech = this.buildSpeechAnnouncement(event);
    this._appendLog({
      type: event.type,
      summary: event.summary,
      source,
      teamId: event.teamId,
      side: event.side,
    });
    this._emit(event);
    return { changed: true, event, snapshot: this.getSnapshot() };
  }

  awardRallyToSide(side, meta = {}) {
    if (side !== 'left' && side !== 'right') {
      throw new Error(`Invalid side: ${side}`);
    }
    const teamId = this.getTeamOnSide(side);
    return this.awardRallyToTeam(teamId, meta);
  }

  faultOnSide(side, meta = {}) {
    if (side !== 'left' && side !== 'right') {
      throw new Error(`Invalid side: ${side}`);
    }
    return this.awardRallyToSide(oppositeSide(side), meta);
  }

  adjustScore(teamId, delta, { source = 'manual' } = {}) {
    if (teamId !== 'A' && teamId !== 'B') {
      throw new Error(`Invalid teamId: ${teamId}`);
    }
    const nextScore = Math.max(0, this.state.scores[teamId] + delta);
    if (nextScore === this.state.scores[teamId]) {
      return { changed: false, event: null, snapshot: this.getSnapshot() };
    }

    this._pushHistory();
    this.state.scores[teamId] = nextScore;
    this.state.winner = this._checkWinner();

    const sign = delta > 0 ? `+${delta}` : `${delta}`;
    const event = {
      type: this.state.winner ? 'match_win' : 'manual_adjust',
      teamId,
      side: this.getSideOfTeam(teamId),
      source,
      summary: `手動微調 ${this.state.teams[teamId].name} ${sign} → ${this.state.scores.A}:${this.state.scores.B}（報分 ${this.getCallout()}）`,
    };
    event.speech = this.buildSpeechAnnouncement(event);
    this._appendLog({ type: event.type, summary: event.summary, source, teamId });
    this._emit(event);
    return { changed: true, event, snapshot: this.getSnapshot() };
  }

  switchServe({ source = 'manual' } = {}) {
    this._pushHistory();
    this.state.servingTeam = oppositeTeam(this.state.servingTeam);
    this.state.serverNumber = 1;
    const event = {
      type: 'side_out',
      teamId: this.state.servingTeam,
      side: this.getSideOfTeam(this.state.servingTeam),
      source,
      summary: `手動切換發球權 → ${this.state.teams[this.state.servingTeam].name} 發球 ${this.getCallout()}`,
    };
    event.speech = this.buildSpeechAnnouncement(event);
    this._appendLog({ type: event.type, summary: event.summary, source, teamId: this.state.servingTeam });
    this._emit(event);
    return { changed: true, event, snapshot: this.getSnapshot() };
  }

  cycleServerNumber({ source = 'manual' } = {}) {
    if (this.state.mode !== 'doubles') {
      return { changed: false, event: null, snapshot: this.getSnapshot() };
    }
    this._pushHistory();
    this.state.serverNumber = this.state.serverNumber === 1 ? 2 : 1;
    const event = {
      type: 'second_server',
      teamId: this.state.servingTeam,
      side: this.getSideOfTeam(this.state.servingTeam),
      source,
      summary: `手動切換為第 ${this.state.serverNumber} 發球手（${this.getCallout()}）`,
    };
    event.speech = this.buildSpeechAnnouncement(event);
    this._appendLog({ type: event.type, summary: event.summary, source, teamId: this.state.servingTeam });
    this._emit(event);
    return { changed: true, event, snapshot: this.getSnapshot() };
  }

  swapSides({ source = 'manual' } = {}) {
    this._pushHistory();
    const prevLeft = this.state.sides.left;
    this.state.sides.left = this.state.sides.right;
    this.state.sides.right = prevLeft;

    const event = {
      type: 'swap_sides',
      source,
      summary: `左右換場：左側 ${this.state.teams[this.state.sides.left].name} / 右側 ${this.state.teams[this.state.sides.right].name}`,
    };
    event.speech = this.buildSpeechAnnouncement(event);
    this._appendLog({ type: event.type, summary: event.summary, source });
    this._emit(event);
    return { changed: true, event, snapshot: this.getSnapshot() };
  }

  setTeamName(teamId, name) {
    if (teamId !== 'A' && teamId !== 'B') return;
    const trimmed = String(name || '').trim().slice(0, 28);
    if (!trimmed || trimmed === this.state.teams[teamId].name) return;
    this.state.teams[teamId].name = trimmed;
    this._emit({ type: 'rename', teamId, summary: `隊伍更名為 ${trimmed}` });
  }

  configure({ mode, targetScore, winByTwo } = {}) {
    const nextMode = VALID_MODES.includes(mode) ? mode : this.state.mode;
    const nextTarget =
      targetScore !== undefined
        ? normalizeTargetScore(targetScore, this.state.targetScore)
        : this.state.targetScore;
    const nextWinByTwo = winByTwo !== undefined ? Boolean(winByTwo) : this.state.winByTwo;

    const modeChanged = nextMode !== this.state.mode;
    const targetChanged = nextTarget !== this.state.targetScore;
    const winByTwoChanged = nextWinByTwo !== this.state.winByTwo;

    if (!modeChanged && !targetChanged && !winByTwoChanged) {
      return { changed: false, snapshot: this.getSnapshot() };
    }

    this._pushHistory();
    this.state.mode = nextMode;
    this.state.targetScore = nextTarget;
    this.state.winByTwo = nextWinByTwo;

    if (modeChanged) {
      // Reset scores to clean official starting state when switching Doubles <-> Singles
      this.state.scores = { A: 0, B: 0 };
      this.state.servingTeam = 'A';
      this.state.serverNumber = nextMode === 'doubles' ? 2 : 1;
      this.state.winner = null;
      this.state.rallyCount = 0;
    } else {
      this.state.winner = this._checkWinner();
    }

    const summary = `規則更新：${nextMode === 'doubles' ? '雙打' : '單打'} · ${nextTarget}分制 · ${nextWinByTwo ? '領先2分獲勝' : '先達標獲勝'}`;
    const event = { type: 'config', summary, source: 'manual' };
    this._appendLog({ type: event.type, summary, source: 'manual' });
    this._emit(event);
    return { changed: true, event, snapshot: this.getSnapshot() };
  }

  resetMatch({ startingServer = 'A', keepSides = true, teamAName = null, teamBName = null } = {}) {
    this._pushHistory();
    this.state.scores = { A: 0, B: 0 };
    this.state.servingTeam = startingServer === 'B' ? 'B' : 'A';
    this.state.serverNumber = this.state.mode === 'doubles' ? 2 : 1;
    this.state.winner = null;
    this.state.rallyCount = 0;
    if (!keepSides) {
      this.state.sides = { left: 'A', right: 'B' };
    }
    if (teamAName) {
      const a = String(teamAName).trim().slice(0, 28);
      if (a) this.state.teams.A.name = a;
    }
    if (teamBName) {
      const b = String(teamBName).trim().slice(0, 28);
      if (b) this.state.teams.B.name = b;
    }

    const matchupNote =
      teamAName && teamBName
        ? ` ${this.state.teams.A.name} vs ${this.state.teams.B.name}`
        : '';
    const summary = `重新開局${matchupNote}（${this.state.mode === 'doubles' ? '雙打 ' + this.getCallout() : '單打 ' + this.getCallout()}，${this.state.targetScore}分制）`;
    const event = { type: 'reset', summary, source: 'manual' };
    event.speech =
      teamAName && teamBName
        ? `新對戰開始，${this.state.teams.A.name}對決${this.state.teams.B.name}，${this.buildSpeechAnnouncement(event)}`
        : `重新開局，${this.buildSpeechAnnouncement(event)}`;
    this._appendLog({ type: event.type, summary, source: 'manual' });
    this._emit(event);
    return { changed: true, event, snapshot: this.getSnapshot() };
  }

  undo({ source = 'manual' } = {}) {
    if (this.history.length === 0) {
      return { undone: false, event: null, snapshot: this.getSnapshot() };
    }
    this.state = this.history.pop();
    const event = {
      type: 'undo',
      source,
      summary: `復原上一步 → 目前報分 ${this.getCallout()}`,
    };
    event.speech = this.buildSpeechAnnouncement(event);
    this._emit(event);
    return { undone: true, event, snapshot: this.getSnapshot() };
  }
}
