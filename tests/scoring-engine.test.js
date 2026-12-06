import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PickleballScoringEngine } from '../js/scoring-engine.js';

describe('PickleballScoringEngine — Doubles Official Rules', () => {
  it('starts doubles at official 0-0-2 with Team A serving from right (even) court', () => {
    const engine = new PickleballScoringEngine({ mode: 'doubles', targetScore: 11 });
    const snap = engine.getSnapshot();

    assert.equal(snap.mode, 'doubles');
    assert.equal(snap.callout, '0-0-2');
    assert.equal(snap.servingTeam, 'A');
    assert.equal(snap.serverNumber, 2);
    assert.equal(snap.scores.A, 0);
    assert.equal(snap.scores.B, 0);
    assert.equal(snap.serviceCourt.parity, 'even');
    assert.equal(snap.serviceCourt.courtSide, 'right');
    assert.equal(snap.canUndo, false);
  });

  it('handles 0-0-2 opening side-out directly to opponent server #1', () => {
    const engine = new PickleballScoringEngine({ mode: 'doubles' });

    // Team A scores one point while still on opening server #2
    let res = engine.awardRallyToTeam('A');
    assert.equal(res.event.type, 'point');
    assert.equal(res.snapshot.callout, '1-0-2');
    assert.equal(res.snapshot.serviceCourt.parity, 'odd');
    assert.equal(res.snapshot.serviceCourt.courtSide, 'left');

    // Team B wins rally -> immediate Side-out (since A was on server #2)
    res = engine.awardRallyToTeam('B');
    assert.equal(res.event.type, 'side_out');
    assert.equal(res.snapshot.servingTeam, 'B');
    assert.equal(res.snapshot.serverNumber, 1);
    assert.equal(res.snapshot.callout, '0-1-1');
    assert.equal(res.snapshot.scores.B, 0);
  });

  it('progresses server 1 -> server 2 -> side-out accurately in doubles', () => {
    const engine = new PickleballScoringEngine({ mode: 'doubles' });

    // Side-out from opening 0-0-2 to B (0-0-1)
    engine.awardRallyToTeam('B');
    assert.equal(engine.getCallout(), '0-0-1');

    // B scores 4 points: 4-0-1
    for (let i = 0; i < 4; i++) engine.awardRallyToTeam('B');
    assert.equal(engine.getCallout(), '4-0-1');

    // A wins rally -> B moves to server 2 (4-0-2), no point added
    let res = engine.awardRallyToTeam('A');
    assert.equal(res.event.type, 'second_server');
    assert.equal(res.snapshot.servingTeam, 'B');
    assert.equal(res.snapshot.serverNumber, 2);
    assert.equal(res.snapshot.callout, '4-0-2');

    // A wins rally again -> Side-out to A (0-4-1)
    res = engine.awardRallyToTeam('A');
    assert.equal(res.event.type, 'side_out');
    assert.equal(res.snapshot.servingTeam, 'A');
    assert.equal(res.snapshot.serverNumber, 1);
    assert.equal(res.snapshot.callout, '0-4-1');
  });

  it('enforces Win by 2, detects Game Point & Deuce across 11 / 15 / 21 target scores', () => {
    for (const target of [11, 15, 21]) {
      const engine = new PickleballScoringEngine({ mode: 'doubles', targetScore: target, winByTwo: true });

      // Bring A to target - 1 while serving
      for (let i = 0; i < target - 1; i++) {
        engine.awardRallyToTeam('A');
      }
      let snap = engine.getSnapshot();
      assert.equal(snap.scores.A, target - 1);
      assert.equal(snap.gamePoint.isGamePoint, true);
      assert.equal(snap.gamePoint.teamId, 'A');
      assert.equal(snap.winner, null);

      // Side-out to B and bring B to target - 1 -> Deuce!
      engine.awardRallyToTeam('B'); // Side-out (A was server 2)
      for (let i = 0; i < target - 1; i++) {
        engine.awardRallyToTeam('B');
      }
      snap = engine.getSnapshot();
      assert.equal(snap.scores.A, target - 1);
      assert.equal(snap.scores.B, target - 1);
      assert.equal(snap.gamePoint.isDeuce, true);
      assert.equal(snap.gamePoint.isGamePoint, false);

      // B scores 1 -> leads by 1 (target : target-1), still NOT won because Win by 2!
      let res = engine.awardRallyToTeam('B');
      assert.equal(res.snapshot.winner, null);
      assert.equal(res.snapshot.scores.B, target);
      assert.equal(res.snapshot.gamePoint.isGamePoint, true);
      assert.equal(res.snapshot.gamePoint.teamId, 'B');

      // B scores again -> wins by 2 (target+1 : target-1)!
      res = engine.awardRallyToTeam('B');
      assert.equal(res.event.type, 'match_win');
      assert.equal(res.snapshot.winner, 'B');
      assert.equal(res.snapshot.scores.B, target + 1);

      // Further rally awards after match win are ignored
      const afterWin = engine.awardRallyToTeam('B');
      assert.equal(afterWin.changed, false);
    }
  });

  it('supports Win-by-1 mode when winByTwo is false', () => {
    const engine = new PickleballScoringEngine({ mode: 'doubles', targetScore: 11, winByTwo: false });
    engine.adjustScore('A', 10);
    engine.adjustScore('B', 10);
    assert.equal(engine.getSnapshot().gamePoint.isGamePoint, true);

    const res = engine.awardRallyToTeam('A');
    assert.equal(res.event.type, 'match_win');
    assert.equal(res.snapshot.winner, 'A');
    assert.equal(res.snapshot.scores.A, 11);
  });

  it('supports arbitrary custom target scores (1-99) and paired team names on resetMatch', () => {
    const engine = new PickleballScoringEngine({ mode: 'doubles', targetScore: 7, winByTwo: true });
    assert.equal(engine.getSnapshot().targetScore, 7);

    // Score to 6-0 -> Game Point at 7-point game
    for (let i = 0; i < 6; i++) engine.awardRallyToTeam('A');
    assert.equal(engine.getSnapshot().gamePoint.isGamePoint, true);

    // Score 7th point -> match won at 7-0!
    const winRes = engine.awardRallyToTeam('A');
    assert.equal(winRes.event.type, 'match_win');
    assert.equal(winRes.snapshot.winner, 'A');
    assert.equal(winRes.snapshot.scores.A, 7);

    // Reconfigure to custom 5-point game & reset with paired team names
    engine.configure({ targetScore: 5, winByTwo: false });
    assert.equal(engine.getSnapshot().targetScore, 5);
    engine.resetMatch({ teamAName: '小明 & 大雄', teamBName: '小美 & 阿華' });
    assert.equal(engine.getSnapshot().teams.A.name, '小明 & 大雄');
    assert.equal(engine.getSnapshot().teams.B.name, '小美 & 阿華');
    assert.equal(engine.getSnapshot().scores.A, 0);
  });
});

describe('PickleballScoringEngine — Singles Official Rules', () => {
  it('starts singles at 0-0 and switches serve immediately on rally loss', () => {
    const engine = new PickleballScoringEngine({ mode: 'singles', targetScore: 11 });
    assert.equal(engine.getCallout(), '0-0');

    // A scores -> 1-0 (odd -> left service court)
    engine.awardRallyToTeam('A');
    assert.equal(engine.getCallout(), '1-0');
    assert.equal(engine.getSnapshot().serviceCourt.parity, 'odd');

    // B wins rally -> immediate side-out, B serves at 0-1 (even -> right service court)
    const res = engine.awardRallyToTeam('B');
    assert.equal(res.event.type, 'side_out');
    assert.equal(res.snapshot.servingTeam, 'B');
    assert.equal(res.snapshot.callout, '0-1');
    assert.equal(res.snapshot.serviceCourt.parity, 'even');
  });
});

describe('PickleballScoringEngine — Court Swap, Manual Controls & Full Undo', () => {
  it('maps left/right court sides dynamically after swapSides()', () => {
    const engine = new PickleballScoringEngine({ mode: 'doubles' });
    assert.equal(engine.getTeamOnSide('left'), 'A');
    assert.equal(engine.getTeamOnSide('right'), 'B');

    // Left wins rally -> Team A scores (1-0-2)
    engine.awardRallyToSide('left', { reason: '右區兩跳死球' });
    assert.equal(engine.getSnapshot().scores.A, 1);

    // Swap court sides: now Left = B, Right = A
    engine.swapSides();
    assert.equal(engine.getTeamOnSide('left'), 'B');
    assert.equal(engine.getTeamOnSide('right'), 'A');

    // Right side wins rally -> Team A (now on right) scores (2-0-2)
    engine.awardRallyToSide('right', { reason: '左區出界' });
    assert.equal(engine.getSnapshot().scores.A, 2);

    // Fault on right side (Team A) -> Left side (Team B) wins rally -> Side-out to B (0-2-1)
    const res = engine.faultOnSide('right', { reason: '右區兩跳死球' });
    assert.equal(res.event.type, 'side_out');
    assert.equal(res.snapshot.servingTeam, 'B');
    assert.equal(res.snapshot.callout, '0-2-1');
  });

  it('restores exact state across multiple mutations with undo()', () => {
    const engine = new PickleballScoringEngine({ mode: 'doubles' });

    engine.awardRallyToTeam('A'); // 1-0-2
    engine.swapSides();           // left=B, right=A
    engine.adjustScore('B', 3);   // A=1, B=3
    engine.switchServe();         // B serving 3-1-1
    engine.resetMatch();          // 0-0-2

    assert.equal(engine.getCallout(), '0-0-2');
    assert.equal(engine.getSnapshot().scores.B, 0);

    // Undo reset -> back to B serving 3-1-1
    engine.undo();
    assert.equal(engine.getCallout(), '3-1-1');
    assert.equal(engine.getSnapshot().servingTeam, 'B');

    // Undo switchServe -> back to A serving 1-3-2
    engine.undo();
    assert.equal(engine.getSnapshot().servingTeam, 'A');
    assert.equal(engine.getSnapshot().scores.B, 3);

    // Undo adjustScore -> B back to 0
    engine.undo();
    assert.equal(engine.getSnapshot().scores.B, 0);

    // Undo swapSides -> left=A, right=B
    engine.undo();
    assert.equal(engine.getTeamOnSide('left'), 'A');

    // Undo first rally -> back to 0-0-2
    engine.undo();
    assert.equal(engine.getCallout(), '0-0-2');
    assert.equal(engine.getSnapshot().canUndo, false);
    assert.equal(engine.undo().undone, false);
  });
});
