import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MatchmakerEngine,
  parsePlayerNames,
  getEffectiveWinRate,
} from '../js/matchmaker.js';

function makeSeededRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

describe('MatchmakerEngine — Name Parsing & Roster Management', () => {
  it('parses names separated by spaces, newlines, Chinese/English commas and deduplicates', () => {
    const names = parsePlayerNames('小明, 小美、阿華\n大雄  小玉；小明');
    assert.deepEqual(names, ['小明', '小美', '阿華', '大雄', '小玉', '小明']);

    const mm = new MatchmakerEngine();
    const res = mm.addPlayers('小明, 小美、阿華\n大雄  小玉；小明');
    assert.equal(res.added.length, 5);
    assert.deepEqual(res.skipped, ['小明']);
    assert.equal(mm.players.length, 5);
  });

  it('requires at least 4 active players for doubles and 2 for singles', () => {
    const mm = new MatchmakerEngine();
    mm.addPlayers('A B C');
    assert.equal(mm.generateNextMatch({ mode: 'doubles' }).ok, false);
    assert.equal(mm.generateNextMatch({ mode: 'singles' }).ok, true);

    mm.addPlayers('D');
    assert.equal(mm.generateNextMatch({ mode: 'doubles' }).ok, true);

    // Pausing one player drops active count to 3 -> doubles blocked
    mm.togglePlayerActive(mm.players[0].id);
    assert.equal(mm.generateNextMatch({ mode: 'doubles' }).ok, false);
  });
});

describe('MatchmakerEngine — Fair Play-Count & Partner Variety Rotation', () => {
  it('keeps gamesPlayed spread <= 1 on every single round and achieves high partner coverage for 6 players', () => {
    const mm = new MatchmakerEngine();
    mm.addPlayers('小明 小美 阿華 大雄 小玉 阿傑');
    const rng = makeSeededRng(2026);

    for (let round = 1; round <= 12; round++) {
      const gen = mm.generateNextMatch({ mode: 'doubles', balanceByWinRate: false, rng });
      assert.equal(gen.ok, true);
      assert.equal(gen.match.teamA.length, 2);
      assert.equal(gen.match.teamB.length, 2);
      assert.equal(gen.match.resting.length, 2);

      // Record alternating winners
      const rec = mm.recordMatchResult(round % 2 === 0 ? 'A' : 'B');
      assert.equal(rec.ok, true);

      const summary = mm.getStatsSummary();
      assert.ok(
        summary.gameSpread <= 1,
        `Round ${round}: expected gameSpread <= 1, got ${summary.gameSpread} (min=${summary.minGames}, max=${summary.maxGames})`
      );
    }

    const finalSummary = mm.getStatsSummary();
    // 12 games * 4 players / 6 players = exactly 8 games each!
    assert.equal(finalSummary.minGames, 8);
    assert.equal(finalSummary.maxGames, 8);
    assert.equal(finalSummary.gameSpread, 0);
    // Out of C(6,2)=15 pairs, 12 rounds (24 team slots) should cover nearly all or all 15 pairs!
    assert.ok(
      finalSummary.partnerCoveragePct >= 90,
      `Expected partnerCoveragePct >= 90%, got ${finalSummary.partnerCoveragePct}%`
    );
  });

  it('prioritizes a latecomer with 0 games until they catch up fairly', () => {
    const mm = new MatchmakerEngine();
    mm.addPlayers('P1 P2 P3 P4 P5');
    const rng = makeSeededRng(7);

    // Play 5 rounds with original 5 players (everyone reaches 4 games)
    for (let i = 0; i < 5; i++) {
      mm.generateNextMatch({ mode: 'doubles', rng });
      mm.recordMatchResult('A');
    }

    // Latecomer P6 joins with 0 games -> MUST be picked for next 4 consecutive rounds!
    const { added } = mm.addPlayers('P6');
    const lateId = added[0].id;
    for (let i = 0; i < 4; i++) {
      const gen = mm.generateNextMatch({ mode: 'doubles', rng });
      assert.equal(gen.ok, true);
      const playing = [...gen.match.teamA, ...gen.match.teamB];
      assert.ok(playing.includes(lateId), `Latecomer should be selected on catch-up round ${i + 1}`);
      mm.recordMatchResult('A');
    }
  });
});

describe('MatchmakerEngine — Win-Rate Balanced Pairing (High + Low Teammates)', () => {
  it('pairs highest win-rate player with lowest win-rate player when balanceByWinRate is enabled', () => {
    const mm = new MatchmakerEngine();
    mm.addPlayers('王者 高手 新手A 新手B');
    const [ace, strong, midLow, rookie] = mm.players;

    // Seed explicit win/loss histories (all equal gamesPlayed = 4 so all 4 play)
    ace.gamesPlayed = 4; ace.wins = 4; ace.losses = 0;       // 100% (effective 0.90)
    strong.gamesPlayed = 4; strong.wins = 3; strong.losses = 1; // 75% (effective 0.70)
    midLow.gamesPlayed = 4; midLow.wins = 1; midLow.losses = 3; // 25% (effective 0.30)
    rookie.gamesPlayed = 4; rookie.wins = 0; rookie.losses = 4; // 0%  (effective 0.10)

    assert.ok(getEffectiveWinRate(ace) > getEffectiveWinRate(strong));
    assert.ok(getEffectiveWinRate(midLow) > getEffectiveWinRate(rookie));

    const rng = makeSeededRng(101);
    const res = mm.generateNextMatch({ mode: 'doubles', balanceByWinRate: true, rng });
    assert.equal(res.ok, true);

    const { teamA, teamB } = res.match;
    const isAceWithRookie =
      (teamA.includes(ace.id) && teamA.includes(rookie.id)) ||
      (teamB.includes(ace.id) && teamB.includes(rookie.id));
    assert.equal(isAceWithRookie, true, 'Expected highest win-rate (王者) paired with lowest win-rate (新手B)');

    // Inter-team average win rate gap should be 0.00!
    assert.ok(
      Math.abs(res.match.teamAAvgWinRate - res.match.teamBAvgWinRate) < 0.01,
      `Expected balanced team avg win rates, got ${res.match.teamAAvgWinRate} vs ${res.match.teamBAvgWinRate}`
    );

    // Record Round 1 and draw Round 2 -> should still NEVER pair 王者 + 高手 together!
    mm.recordMatchResult('A');
    const res2 = mm.generateNextMatch({ mode: 'doubles', balanceByWinRate: true, rng });
    const lopsided =
      (res2.match.teamA.includes(ace.id) && res2.match.teamA.includes(strong.id)) ||
      (res2.match.teamB.includes(ace.id) && res2.match.teamB.includes(strong.id));
    assert.equal(lopsided, false, 'Must never pair top two win-rate players together in balanced mode');
  });

  it('supports undoing last match record and JSON round-trip persistence', () => {
    const mm = new MatchmakerEngine();
    mm.addPlayers('甲 乙 丙 丁 戊');
    mm.setBalanceByWinRate(true);
    const rng = makeSeededRng(99);

    mm.generateNextMatch({ mode: 'doubles', rng });
    mm.recordMatchResult('A', { scoreA: 11, scoreB: 7 });
    assert.equal(mm.history.length, 1);
    assert.equal(mm.canUndoRecord, true);

    // Serialize and restore into a brand new engine instance
    const restored = new MatchmakerEngine(mm.toJSON());
    assert.equal(restored.players.length, 5);
    assert.equal(restored.history.length, 1);
    assert.equal(restored.balanceByWinRate, true);

    // Undo on original engine
    assert.equal(mm.undoLastMatchRecord(), true);
    assert.equal(mm.history.length, 0);
    assert.equal(mm.players.every((p) => p.gamesPlayed === 0), true);
  });
});
