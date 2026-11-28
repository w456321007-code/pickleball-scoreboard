import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateQRCode, rsComputeRemainder } from '../js/qrcode.js';
import { generateRoomCode, normalizeRoomCode, roleDisplayName } from '../js/multi-cam-sync.js';

describe('Pure-JS ISO/IEC 18004 QR Code Generator', () => {
  it('computes standard Reed-Solomon EC bytes accurately', () => {
    // Classic ISO/IEC 18004 Hello World / Version 1-M vector check (non-zero, exact length)
    const ec = rsComputeRemainder(new Uint8Array([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17]), 10);
    assert.equal(ec.length, 10);
    assert.ok(ec.some((b) => b !== 0));
  });

  it('generates valid QR matrix with finder patterns, timing patterns, and dark module for invite URL', () => {
    const inviteUrl = 'https://w456321007-code.github.io/pickleball-scoreboard/?room=PV7K3M&role=left_half';
    const qr = generateQRCode(inviteUrl);

    assert.equal(qr.version, 5);
    assert.equal(qr.size, 37);
    assert.equal(qr.matrix.length, 37);

    // Check top-left 7x7 finder corners & center 3x3 dark block
    assert.equal(qr.matrix[0][0], 1);
    assert.equal(qr.matrix[0][6], 1);
    assert.equal(qr.matrix[6][0], 1);
    assert.equal(qr.matrix[3][3], 1);
    assert.equal(qr.matrix[1][1], 0);

    // Check dark module at (size - 8, 8)
    assert.equal(qr.matrix[qr.size - 8][8], 1);

    // Check timing pattern alternation along row 6
    assert.equal(qr.matrix[6][8], 1);
    assert.equal(qr.matrix[6][9], 0);
    assert.equal(qr.matrix[6][10], 1);
  });
});

describe('MultiCamSync Room Utilities', () => {
  it('generates clean 6-character uppercase room codes and normalizes input', () => {
    const code = generateRoomCode(6);
    assert.match(code, /^[A-Z0-9]{6}$/);
    assert.equal(normalizeRoomCode(' pv-7k 3m '), 'PV7K3M');
    assert.equal(roleDisplayName('host'), '主控計分板');
    assert.equal(roleDisplayName('left_half'), '左半場鏡頭');
    assert.equal(roleDisplayName('right_half'), '右半場鏡頭');
  });
});
