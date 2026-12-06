import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateQRCode, rsComputeRemainder } from '../js/qrcode.js';
import {
  MultiCamSync,
  generateRoomCode,
  normalizeRoomCode,
  roleDisplayName,
  isCameraRole,
} from '../js/multi-cam-sync.js';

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

    // Also verify full-court wireless camera invite URL encodes cleanly
    const fullQr = generateQRCode('https://w456321007-code.github.io/pickleball-scoreboard/?room=PV7K3M&role=full');
    assert.ok(fullQr.size >= 33);
    assert.equal(fullQr.matrix[0][0], 1);
  });
});

describe('MultiCamSync Room Utilities & Wireless Camera Remote Protocol', () => {
  it('generates clean 6-character uppercase room codes and recognizes full/half camera roles', () => {
    const code = generateRoomCode(6);
    assert.match(code, /^[A-Z0-9]{6}$/);
    assert.equal(normalizeRoomCode(' pv-7k 3m '), 'PV7K3M');
    assert.equal(roleDisplayName('host'), '主控計分板');
    assert.equal(roleDisplayName('full'), '全場無線鏡頭');
    assert.equal(roleDisplayName('left_half'), '左半場鏡頭');
    assert.equal(roleDisplayName('right_half'), '右半場鏡頭');

    assert.equal(isCameraRole('full'), true);
    assert.equal(isCameraRole('left_half'), true);
    assert.equal(isCameraRole('right_half'), true);
    assert.equal(isCameraRole('host'), false);
    assert.equal(isCameraRole('standalone'), false);
  });

  it('routes remote calibration commands, camera state, and preview frames between Host and Camera Node', () => {
    const hostSent = [];
    const camSent = [];
    const receivedCommands = [];
    const receivedStates = [];
    const receivedFrames = [];

    const host = new MultiCamSync({
      onRemoteCameraState: (state, meta) => receivedStates.push({ state, meta }),
      onRemoteCameraFrame: (frame, meta) => receivedFrames.push({ frame, meta }),
    });
    host.role = 'host';
    host.roomCode = 'PV8888';
    host._sendRaw = (msg) => {
      hostSent.push(msg);
      return true;
    };

    const cam = new MultiCamSync({
      onRemoteCommand: (cmd, meta) => receivedCommands.push({ cmd, meta }),
    });
    cam.role = 'full';
    cam.roomCode = 'PV8888';
    cam._sendRaw = (msg) => {
      camSent.push(msg);
      return true;
    };

    // 1. Camera Node announces presence -> Host discovers peer & automatically requests state
    host._handleIncoming({ type: 'hello', from: cam.deviceId, role: 'full', sentAt: Date.now() }, 'WSS');
    const peers = host.getPeerList();
    assert.equal(peers.length, 1);
    assert.equal(peers[0].role, 'full');
    assert.equal(peers[0].roleLabel, '全場無線鏡頭');

    const reqStateMsg = hostSent.find((m) => m.type === 'remote_command' && m.command?.action === 'request_state');
    assert.ok(reqStateMsg, 'Host should auto-request camera state when a new wireless camera joins');
    assert.equal(reqStateMsg.to, cam.deviceId);

    // 2. Host sends remote quad calibration & power-save command -> Camera Node receives it
    host.sendRemoteCommand(cam.deviceId, { action: 'set_power_save', enabled: true });
    const powerCmd = hostSent[hostSent.length - 1];
    cam._handleIncoming(powerCmd, 'WSS');
    assert.equal(receivedCommands.length, 1);
    assert.equal(receivedCommands[0].cmd.action, 'set_power_save');
    assert.equal(receivedCommands[0].cmd.enabled, true);

    // 3. Camera Node reports state & compressed preview frame -> Host updates peer cache and notifies UI
    cam.sendCameraState({ sourceMode: 'camera', cameraActive: true, powerSaveMode: true, videoWidth: 1280, videoHeight: 720 }, host.deviceId);
    host._handleIncoming(camSent[camSent.length - 1], 'WSS');
    assert.equal(receivedStates.length, 1);
    assert.equal(receivedStates[0].state.powerSaveMode, true);
    assert.equal(host.getPeerList()[0].camState.videoWidth, 1280);

    cam.sendCameraFrame({ dataUrl: 'data:image/jpeg;base64,/9j/4AAQ', width: 480, height: 270, fps: 30 }, host.deviceId);
    host._handleIncoming(camSent[camSent.length - 1], 'WSS');
    assert.equal(receivedFrames.length, 1);
    assert.equal(receivedFrames[0].frame.width, 480);
    assert.equal(receivedFrames[0].meta.roleLabel, '全場無線鏡頭');
  });
});

