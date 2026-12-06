/**
 * PickleVision Main Application Controller
 * Connects ScoringEngine, VisionEngine, CourtSimulator, AudioFeedback,
 * MultiCamSync (QR Code + Left/Right Half-Court split), Bounce Snapshot Replay,
 * Camera/Video streams, Screen Wake Lock API, Pointer 4-corner calibration, and LED Mode.
 */

import { PickleballScoringEngine, normalizeTargetScore } from './scoring-engine.js';
import { AudioFeedback } from './audio-feedback.js';
import { VisionEngine } from './vision-engine.js';
import { CourtSimulator } from './simulator.js';
import { renderQRCodeToCanvas } from './qrcode.js';
import { MultiCamSync, normalizeRoomCode, roleDisplayName } from './multi-cam-sync.js';
import { MatchmakerEngine } from './matchmaker.js';

const STORAGE_KEY = 'picklevision_prefs_v1';

class PickleVisionApp {
  constructor() {
    this.prefs = this._loadPrefs();

    this.engine = new PickleballScoringEngine({
      mode: this.prefs.mode || 'doubles',
      targetScore: this.prefs.targetScore || 11,
      winByTwo: this.prefs.winByTwo !== undefined ? this.prefs.winByTwo : true,
      teamAName: this.prefs.teamAName || '藍隊',
      teamBName: this.prefs.teamBName || '橘隊',
    });

    this.matchmaker = new MatchmakerEngine(this.prefs.matchmaker || null);

    this.audio = new AudioFeedback();
    this.audio.soundEnabled = this.prefs.soundEnabled !== false;
    this.audio.voiceEnabled = this.prefs.voiceEnabled !== false;

    this.vision = new VisionEngine({
      onVisionEvent: (ev) => this._handleLocalVisionEvent(ev),
    });
    if (this.prefs.visionConfig) {
      this.vision.updateConfig(this.prefs.visionConfig);
    }
    if (this.prefs.courtQuad) {
      this.vision.courtQuad = this.prefs.courtQuad;
    }
    if (this.prefs.innerLines) {
      this.vision.setInnerLines(this.prefs.innerLines);
    }

    this.simulator = new CourtSimulator(640, 360);
    this.simulator.setCoverageMode(this.vision.config.coverageMode || 'full');

    // Multi-Phone Sync Hub
    this.lastRemoteSnap = null;
    this.sync = new MultiCamSync({
      onStatusChange: (status) => {
        if (status.role === 'standalone') this.lastRemoteSnap = null;
        this._renderSyncStatus(status);
      },
      onRemoteVisionEvent: (ev, meta) => this._handleRemoteVisionEvent(ev, meta),
      onRemoteScoreSync: (snap) => {
        this.lastRemoteSnap = snap;
        this._renderScoreboard(snap, true);
      },
      onHostStateRequest: () => this.engine.getSnapshot(),
    });

    // App runtime state
    this.sourceMode = 'sim'; // 'sim' | 'camera' | 'video'
    this.actionMode = this.prefs.actionMode || 'auto'; // 'auto' | 'confirm'
    this.borderlineConfirm = this.prefs.borderlineConfirm !== false;
    this.autoLandscape = this.prefs.autoLandscape !== false;
    this.theaterMode = false;
    this.theaterAutoEntered = false;
    this.landscapeDismissed = false;
    this.facingMode = 'environment'; // 'environment' | 'user'
    this.selectedCameraDeviceId = null;
    this.ultraWideDeviceId = null;
    this.cameraZoomRange = null;
    this._orientReloadTimer = null;
    this.cameraStream = null;
    this.videoObjectUrl = null;
    this.calibrationLocked = false;
    this.editInnerLines = false;
    this.showServiceHighlight = this.prefs.showServiceHighlight !== false;
    this.eyedropperMode = false;
    this.activeDragHandle = null;
    this.pendingConfirmEvent = null;
    this.confirmTimeout = null;
    this.toastTimeout = null;

    // Multi-cam modal state
    this.hostQrRole = 'left_half';
    this.joinSelectedRole = 'left_half';
    this.qrScanStream = null;
    this.qrScanTimer = null;

    // Instant Line-Call Snapshot history (max 12)
    this.snapshots = [];

    // Screen Wake Lock API
    this.wakeLockSentinel = null;
    this.wakeLockDesired = false;

    this._cacheElements();
    this._bindEvents();
    this._syncControlsFromState();
    this._renderMatchmaker();
    this._renderScoreboard(this.engine.getSnapshot());
    this._setSourceMode('sim');
    this._checkUrlAutoJoin();
    this._handleViewportOrientationChange();
    this._startLoop();
  }

  _loadPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  _savePrefs() {
    try {
      const snap = this.engine.getSnapshot();
      const payload = {
        mode: snap.mode,
        targetScore: snap.targetScore,
        winByTwo: snap.winByTwo,
        teamAName: snap.teams.A.name,
        teamBName: snap.teams.B.name,
        soundEnabled: this.audio.soundEnabled,
        voiceEnabled: this.audio.voiceEnabled,
        actionMode: this.actionMode,
        borderlineConfirm: this.borderlineConfirm,
        autoLandscape: this.autoLandscape,
        showServiceHighlight: this.showServiceHighlight,
        courtQuad: this.vision.courtQuad,
        innerLines: this.vision.innerLines,
        matchmaker: this.matchmaker.toJSON(),
        visionConfig: {
          coverageMode: this.vision.config.coverageMode,
          ballTrackingEnabled: this.vision.config.ballTrackingEnabled,
          gestureEnabled: this.vision.config.gestureEnabled,
          highResRoiEnabled: this.vision.config.highResRoiEnabled,
          paddleHitFilterEnabled: this.vision.config.paddleHitFilterEnabled,
          hueCenter: this.vision.config.hueCenter,
          hueTolerance: this.vision.config.hueTolerance,
          motionThreshold: this.vision.config.motionThreshold,
          gestureHoldSec: this.vision.config.gestureHoldSec,
          gestureCooldownSec: this.vision.config.gestureCooldownSec,
          netOffset: this.vision.config.netOffset,
        },
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors
    }
  }

  _cacheElements() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      // Topbar
      btnJumpMatchmaker: $('btnJumpMatchmaker'),
      btnMultiCam: $('btnMultiCam'),
      multiCamBtnText: $('multiCamBtnText'),
      btnWakeLock: $('btnWakeLock'),
      btnVoiceToggle: $('btnVoiceToggle'),
      btnSoundToggle: $('btnSoundToggle'),
      btnLedMode: $('btnLedMode'),

      // Sync Strip
      syncStrip: $('syncStrip'),
      syncRolePill: $('syncRolePill'),
      syncSummaryText: $('syncSummaryText'),
      btnSyncShowQr: $('btnSyncShowQr'),
      btnSyncLeaveBar: $('btnSyncLeaveBar'),

      // Scoreboard
      leftTeamCard: $('leftTeamCard'),
      rightTeamCard: $('rightTeamCard'),
      leftServeBadge: $('leftServeBadge'),
      rightServeBadge: $('rightServeBadge'),
      leftServeText: $('leftServeText'),
      rightServeText: $('rightServeText'),
      leftTeamName: $('leftTeamName'),
      rightTeamName: $('rightTeamName'),
      leftScoreValue: $('leftScoreValue'),
      rightScoreValue: $('rightScoreValue'),
      btnLeftRally: $('btnLeftRally'),
      btnRightRally: $('btnRightRally'),
      btnLeftMinus: $('btnLeftMinus'),
      btnLeftPlus: $('btnLeftPlus'),
      btnRightMinus: $('btnRightMinus'),
      btnRightPlus: $('btnRightPlus'),
      ruleMetaLabel: $('ruleMetaLabel'),
      officialCallout: $('officialCallout'),
      serviceCourtBadge: $('serviceCourtBadge'),
      matchStatusBanner: $('matchStatusBanner'),
      btnQuickNextMatch: $('btnQuickNextMatch'),
      btnSwapSides: $('btnSwapSides'),
      btnSwitchServe: $('btnSwitchServe'),
      btnCycleServer: $('btnCycleServer'),
      btnUndo: $('btnUndo'),
      btnSpeakNow: $('btnSpeakNow'),
      btnResetMatch: $('btnResetMatch'),

      // Stage
      visionStagePanel: $('visionStagePanel'),
      viewportStageShell: $('viewportStageShell'),
      viewportWrap: $('viewportWrap'),
      chkAutoLandscape: $('chkAutoLandscape'),
      btnTheaterMode: $('btnTheaterMode'),
      theaterHud: $('theaterHud'),
      hudLeftTeam: $('hudLeftTeam'),
      hudRightTeam: $('hudRightTeam'),
      hudLeftScore: $('hudLeftScore'),
      hudRightScore: $('hudRightScore'),
      hudCallout: $('hudCallout'),
      btnHudLeftWin: $('btnHudLeftWin'),
      btnHudRightWin: $('btnHudRightWin'),
      btnHudUndo: $('btnHudUndo'),
      btnHudUltraWide: $('btnHudUltraWide'),
      btnHudEditInner: $('btnHudEditInner'),
      btnHudLockQuad: $('btnHudLockQuad'),
      btnExitTheater: $('btnExitTheater'),
      sourceTabs: Array.from(document.querySelectorAll('.seg-tab[data-source]')),
      coverageButtons: Array.from(document.querySelectorAll('[data-coverage]')),
      telemetryFps: $('telemetryFps'),
      telemetryBall: $('telemetryBall'),
      telemetryLastEvent: $('telemetryLastEvent'),
      sourceVideo: $('sourceVideo'),
      simCanvas: $('simCanvas'),
      overlayCanvas: $('overlayCanvas'),
      stagePlaceholder: $('stagePlaceholder'),
      placeholderText: $('placeholderText'),
      btnPlaceholderAction: $('btnPlaceholderAction'),
      confirmBar: $('confirmBar'),
      confirmBadge: $('confirmBadge'),
      confirmText: $('confirmText'),
      btnConfirmApply: $('btnConfirmApply'),
      btnConfirmDismiss: $('btnConfirmDismiss'),
      undoToast: $('undoToast'),
      undoToastText: $('undoToastText'),
      btnToastUndo: $('btnToastUndo'),

      // Toolbars
      toolbarSim: $('toolbarSim'),
      toolbarCamera: $('toolbarCamera'),
      toolbarVideo: $('toolbarVideo'),
      simButtons: Array.from(document.querySelectorAll('[data-sim]')),
      btnAutoDemo: $('btnAutoDemo'),
      btnCameraToggle: $('btnCameraToggle'),
      btnFlipCamera: $('btnFlipCamera'),
      btnUltraWide: $('btnUltraWide'),
      selectCameraLens: $('selectCameraLens'),
      zoomControlWrap: $('zoomControlWrap'),
      sliderCamZoom: $('sliderCamZoom'),
      valCamZoom: $('valCamZoom'),
      btnRecalBgCam: $('btnRecalBgCam'),
      cameraStatusText: $('cameraStatusText'),
      videoFileInput: $('videoFileInput'),
      btnVideoPlayPause: $('btnVideoPlayPause'),
      btnVideoRestart: $('btnVideoRestart'),
      videoStatusText: $('videoStatusText'),

      // Calibration & Snapshots
      btnEyedropper: $('btnEyedropper'),
      colorSwatch: $('colorSwatch'),
      btnEditInnerLines: $('btnEditInnerLines'),
      btnResetInnerLines: $('btnResetInnerLines'),
      btnLockQuad: $('btnLockQuad'),
      btnResetQuad: $('btnResetQuad'),
      chkServiceHighlight: $('chkServiceHighlight'),
      btnRecalBg: $('btnRecalBg'),
      btnShowMask: $('btnShowMask'),
      snapshotStrip: $('snapshotStrip'),
      snapshotList: $('snapshotList'),
      btnClearSnapshots: $('btnClearSnapshots'),

      // Vision settings
      btnActionAuto: $('btnActionAuto'),
      btnActionConfirm: $('btnActionConfirm'),
      chkBallTrack: $('chkBallTrack'),
      chkGesture: $('chkGesture'),
      chkHighResRoi: $('chkHighResRoi'),
      chkPaddleFilter: $('chkPaddleFilter'),
      chkBorderlineConfirm: $('chkBorderlineConfirm'),
      sliderHue: $('sliderHue'),
      valHue: $('valHue'),
      sliderHueTol: $('sliderHueTol'),
      valHueTol: $('valHueTol'),
      sliderMotion: $('sliderMotion'),
      valMotion: $('valMotion'),
      sliderNetOffset: $('sliderNetOffset'),
      valNetOffset: $('valNetOffset'),
      sliderGestureHold: $('sliderGestureHold'),
      valGestureHold: $('valGestureHold'),
      sliderGestureCooldown: $('sliderGestureCooldown'),
      valGestureCooldown: $('valGestureCooldown'),

      // Rules & Log
      btnModeDoubles: $('btnModeDoubles'),
      btnModeSingles: $('btnModeSingles'),
      targetButtons: Array.from(document.querySelectorAll('[data-target]')),
      inputCustomTarget: $('inputCustomTarget'),
      chkWinByTwo: $('chkWinByTwo'),
      logCount: $('logCount'),
      eventLog: $('eventLog'),

      // Open-Play Matchmaker
      matchmakerPanel: $('matchmakerPanel'),
      mmStatActive: $('mmStatActive'),
      mmStatSpread: $('mmStatSpread'),
      mmStatCoverage: $('mmStatCoverage'),
      mmCustomTarget: $('mmCustomTarget'),
      inputPlayerNames: $('inputPlayerNames'),
      btnAddPlayers: $('btnAddPlayers'),
      btnDemoPlayers: $('btnDemoPlayers'),
      chkWinRateBalance: $('chkWinRateBalance'),
      chkAutoRecord: $('chkAutoRecord'),
      btnDrawMatch: $('btnDrawMatch'),
      btnApplyMatch: $('btnApplyMatch'),
      btnUndoRecord: $('btnUndoRecord'),
      mmModeHint: $('mmModeHint'),
      currentMatchCard: $('currentMatchCard'),
      mmMatchBadge: $('mmMatchBadge'),
      mmMatchState: $('mmMatchState'),
      mmTeamAPlayers: $('mmTeamAPlayers'),
      mmTeamBPlayers: $('mmTeamBPlayers'),
      mmTeamAWinRate: $('mmTeamAWinRate'),
      mmTeamBWinRate: $('mmTeamBWinRate'),
      mmRestingText: $('mmRestingText'),
      btnRerollMatch: $('btnRerollMatch'),
      btnRecordWinA: $('btnRecordWinA'),
      btnRecordWinB: $('btnRecordWinB'),
      btnResetStats: $('btnResetStats'),
      btnClearRoster: $('btnClearRoster'),
      mmRosterEmpty: $('mmRosterEmpty'),
      mmRosterList: $('mmRosterList'),
      mmHistoryCount: $('mmHistoryCount'),
      mmHistoryList: $('mmHistoryList'),

      // LED Overlay
      ledOverlay: $('ledOverlay'),
      ledModeTag: $('ledModeTag'),
      ledCallout: $('ledCallout'),
      ledCourtTag: $('ledCourtTag'),
      ledStatusBanner: $('ledStatusBanner'),
      btnExitLed: $('btnExitLed'),
      ledLeftPanel: $('ledLeftPanel'),
      ledRightPanel: $('ledRightPanel'),
      ledLeftName: $('ledLeftName'),
      ledRightName: $('ledRightName'),
      ledLeftServe: $('ledLeftServe'),
      ledRightServe: $('ledRightServe'),
      ledLeftScore: $('ledLeftScore'),
      ledRightScore: $('ledRightScore'),
      btnLedLeftWin: $('btnLedLeftWin'),
      btnLedRightWin: $('btnLedRightWin'),
      btnLedUndo: $('btnLedUndo'),
      btnLedSwap: $('btnLedSwap'),

      // Multi-Cam Modal
      multiCamModal: $('multiCamModal'),
      btnCloseMultiCam: $('btnCloseMultiCam'),
      tabMcHost: $('tabMcHost'),
      tabMcJoin: $('tabMcJoin'),
      panelMcHost: $('panelMcHost'),
      panelMcJoin: $('panelMcJoin'),
      hostRoomCode: $('hostRoomCode'),
      btnStartHost: $('btnStartHost'),
      btnStopHost: $('btnStopHost'),
      hostQrArea: $('hostQrArea'),
      btnQrRoleLeft: $('btnQrRoleLeft'),
      btnQrRoleRight: $('btnQrRoleRight'),
      qrCanvas: $('qrCanvas'),
      qrHintText: $('qrHintText'),
      btnCopyInvite: $('btnCopyInvite'),
      btnOpenTestLeft: $('btnOpenTestLeft'),
      btnOpenTestRight: $('btnOpenTestRight'),
      hostPeerCount: $('hostPeerCount'),
      hostPeerList: $('hostPeerList'),
      btnJoinRoleLeft: $('btnJoinRoleLeft'),
      btnJoinRoleRight: $('btnJoinRoleRight'),
      inputJoinCode: $('inputJoinCode'),
      btnJoinRoom: $('btnJoinRoom'),
      btnScanQr: $('btnScanQr'),
      scanQrStatus: $('scanQrStatus'),
      qrScannerWrap: $('qrScannerWrap'),
      qrScanVideo: $('qrScanVideo'),
      btnStopScanQr: $('btnStopScanQr'),
      joinActiveBox: $('joinActiveBox'),
      joinStatusText: $('joinStatusText'),
      btnLeaveJoin: $('btnLeaveJoin'),

      // Snapshot Lightbox Modal
      snapshotModal: $('snapshotModal'),
      btnCloseSnapshot: $('btnCloseSnapshot'),
      snapshotModalTitle: $('snapshotModalTitle'),
      snapshotModalImg: $('snapshotModalImg'),
      snapshotModalMeta: $('snapshotModalMeta'),
    };

    this.overlayCtx = this.el.overlayCanvas.getContext('2d');
    this.simDisplayCtx = this.el.simCanvas.getContext('2d');
  }

  _bindEvents() {
    const unlockOnce = () => {
      this.audio.unlock();
      window.removeEventListener('pointerdown', unlockOnce);
    };
    window.addEventListener('pointerdown', unlockOnce, { passive: true });

    // Subscribe to scoring engine updates
    this.engine.subscribe((snapshot, event) => {
      if (
        event?.type === 'match_win' &&
        snapshot.winner &&
        this.matchmaker.autoRecordOnFinish &&
        this.matchmaker.currentMatch &&
        !this.matchmaker.currentMatch.recorded &&
        this.matchmaker.currentMatch.appliedToScoreboard
      ) {
        const rec = this.matchmaker.recordMatchResult(snapshot.winner, {
          scoreA: snapshot.scores.A,
          scoreB: snapshot.scores.B,
        });
        if (rec.ok) {
          this._renderMatchmaker();
          this._showToast('🏆 已自動記錄本場戰績與勝率！可一鍵配對下一場', false);
        }
      }

      this._renderScoreboard(snapshot);
      if (this.sync.role === 'host') {
        this.sync.broadcastScoreSnapshot(snapshot);
      }
      if (event) {
        this.audio.playForEvent(event);
        if (event.speech && event.type !== 'rename' && event.type !== 'config') {
          this.audio.speak(event.speech);
        }
      }
      this._savePrefs();
    });

    // Topbar toggles
    this.el.btnJumpMatchmaker.addEventListener('click', () => {
      this.el.matchmakerPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (this.matchmaker.players.length === 0) {
        setTimeout(() => this.el.inputPlayerNames.focus(), 350);
      }
    });
    this.el.btnQuickNextMatch.addEventListener('click', () => this._quickNextMatchedGame());
    this.el.btnMultiCam.addEventListener('click', () => this._openMultiCamModal());
    this.el.btnSyncShowQr.addEventListener('click', () => this._openMultiCamModal());
    this.el.btnSyncLeaveBar.addEventListener('click', () => this.sync.leave());

    this.el.btnWakeLock.addEventListener('click', () => this._toggleWakeLock());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.wakeLockDesired) {
        this._acquireWakeLock();
      }
    });

    this.el.btnVoiceToggle.addEventListener('click', () => {
      this.audio.voiceEnabled = !this.audio.voiceEnabled;
      this.el.btnVoiceToggle.classList.toggle('active', this.audio.voiceEnabled);
      if (this.audio.voiceEnabled) this.audio.speak('語音報分已開啟');
      this._savePrefs();
    });

    this.el.btnSoundToggle.addEventListener('click', () => {
      this.audio.soundEnabled = !this.audio.soundEnabled;
      this.el.btnSoundToggle.classList.toggle('active', this.audio.soundEnabled);
      if (this.audio.soundEnabled) this.audio.playPoint();
      this._savePrefs();
    });

    this.el.btnLedMode.addEventListener('click', () => this._enterLedMode());
    this.el.btnExitLed.addEventListener('click', () => this._exitLedMode());

    // Scoreboard buttons
    this.el.btnLeftRally.addEventListener('click', () => this.engine.awardRallyToSide('left'));
    this.el.btnRightRally.addEventListener('click', () => this.engine.awardRallyToSide('right'));
    this.el.btnLeftPlus.addEventListener('click', () =>
      this.engine.adjustScore(this.engine.getTeamOnSide('left'), 1)
    );
    this.el.btnLeftMinus.addEventListener('click', () =>
      this.engine.adjustScore(this.engine.getTeamOnSide('left'), -1)
    );
    this.el.btnRightPlus.addEventListener('click', () =>
      this.engine.adjustScore(this.engine.getTeamOnSide('right'), 1)
    );
    this.el.btnRightMinus.addEventListener('click', () =>
      this.engine.adjustScore(this.engine.getTeamOnSide('right'), -1)
    );

    this.el.leftTeamName.addEventListener('change', (e) => {
      this.engine.setTeamName(this.engine.getTeamOnSide('left'), e.target.value);
    });
    this.el.rightTeamName.addEventListener('change', (e) => {
      this.engine.setTeamName(this.engine.getTeamOnSide('right'), e.target.value);
    });

    this.el.btnSwapSides.addEventListener('click', () => this.engine.swapSides());
    this.el.btnSwitchServe.addEventListener('click', () => this.engine.switchServe());
    this.el.btnCycleServer.addEventListener('click', () => this.engine.cycleServerNumber());
    this.el.btnUndo.addEventListener('click', () => this.engine.undo());
    this.el.btnSpeakNow.addEventListener('click', () => {
      const text = this.engine.buildSpeechAnnouncement(null);
      this.audio.speak(text);
    });
    this.el.btnResetMatch.addEventListener('click', () => this.engine.resetMatch());

    // LED controls
    this.el.btnLedLeftWin.addEventListener('click', () => this.engine.awardRallyToSide('left'));
    this.el.btnLedRightWin.addEventListener('click', () => this.engine.awardRallyToSide('right'));
    this.el.btnLedUndo.addEventListener('click', () => this.engine.undo());
    this.el.btnLedSwap.addEventListener('click', () => this.engine.swapSides());

    // Source tabs
    for (const tab of this.el.sourceTabs) {
      tab.addEventListener('click', () => this._setSourceMode(tab.dataset.source));
    }

    // Split-Court Coverage Mode buttons
    for (const btn of this.el.coverageButtons) {
      btn.addEventListener('click', () => this._setCoverageMode(btn.dataset.coverage, true));
    }

    // Simulator scenario triggers
    for (const btn of this.el.simButtons) {
      btn.addEventListener('click', () => {
        const scenario = btn.dataset.sim;
        if (scenario === 'gesture_undo') {
          this.simulator.triggerGestureScenario('undo', this.vision.config.gestureHoldSec);
        } else {
          this.simulator.triggerBallScenario(scenario);
        }
      });
    }

    this.el.btnAutoDemo.addEventListener('click', () => {
      const next = !this.simulator.autoDemo;
      this.simulator.setAutoDemo(next);
      this.el.btnAutoDemo.classList.toggle('active', next);
      this.el.btnAutoDemo.textContent = next ? '⏹ 停止演示' : '▶ 自動演示';
    });

    // Camera controls
    this.el.btnCameraToggle.addEventListener('click', () => {
      if (this.cameraStream) this._stopCamera();
      else this._startCamera();
    });
    this.el.btnFlipCamera.addEventListener('click', () => this._flipCamera());
    this.el.btnRecalBgCam.addEventListener('click', () => this._recalibrateBackground());
    this.el.btnPlaceholderAction.addEventListener('click', () => {
      if (this.sourceMode === 'camera') this._startCamera();
      else if (this.sourceMode === 'video') this.el.videoFileInput.click();
    });

    // Video upload controls
    this.el.videoFileInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) this._loadVideoFile(file);
    });
    this.el.btnVideoPlayPause.addEventListener('click', () => {
      const vid = this.el.sourceVideo;
      if (vid.paused) {
        vid.play().catch(() => {});
        this.el.btnVideoPlayPause.textContent = '暫停';
      } else {
        vid.pause();
        this.el.btnVideoPlayPause.textContent = '播放';
      }
    });
    this.el.btnVideoRestart.addEventListener('click', () => {
      const vid = this.el.sourceVideo;
      vid.currentTime = 0;
      vid.play().catch(() => {});
      this.vision.resetTrackingState();
      this.vision.resetBackgroundModel();
    });

    // Calibration & Eyedropper
    this.el.btnEyedropper.addEventListener('click', () => {
      this.eyedropperMode = !this.eyedropperMode;
      this.el.btnEyedropper.classList.toggle('active', this.eyedropperMode);
      this.el.overlayCanvas.classList.toggle('eyedropper-cursor', this.eyedropperMode);
    });
    this.el.btnEditInnerLines.addEventListener('click', () => {
      this._setEditInnerLines(!this.editInnerLines, true);
    });
    this.el.btnResetInnerLines.addEventListener('click', () => {
      this.vision.resetInnerLines();
      this.el.sliderNetOffset.value = '0';
      this.el.valNetOffset.textContent = '0%';
      this._savePrefs();
      this._showToast('已還原標準內線比例（廚房線 7/22、發球中線 50%）', false);
    });
    this.el.chkServiceHighlight.addEventListener('change', (e) => {
      this.showServiceHighlight = e.target.checked;
      this._savePrefs();
    });
    this.el.btnLockQuad.addEventListener('click', () => {
      this.calibrationLocked = !this.calibrationLocked;
      this.el.btnLockQuad.classList.toggle('active', this.calibrationLocked);
      this.el.btnLockQuad.textContent = this.calibrationLocked ? '🔒 球場框已鎖定' : '🔓 拖曳校準球場 4 角';
      this.el.btnHudLockQuad.textContent = this.calibrationLocked ? '🔒' : '🔓';
      if (this.calibrationLocked && this.editInnerLines) {
        this._setEditInnerLines(false, false);
      }
    });
    this.el.btnResetQuad.addEventListener('click', () => {
      this.vision.resetCourtQuad();
      this.el.sliderNetOffset.value = '0';
      this.el.valNetOffset.textContent = '0%';
      this._savePrefs();
    });
    this.el.btnRecalBg.addEventListener('click', () => this._recalibrateBackground());
    this.el.btnShowMask.addEventListener('click', () => {
      this.vision.config.showMask = !this.vision.config.showMask;
      this.el.btnShowMask.classList.toggle('active', this.vision.config.showMask);
    });

    // Snapshots clear & modal close
    this.el.btnClearSnapshots.addEventListener('click', () => {
      this.snapshots = [];
      this._renderSnapshots();
    });
    this.el.btnCloseSnapshot.addEventListener('click', () => {
      this.el.snapshotModal.hidden = true;
    });
    this.el.snapshotModal.addEventListener('click', (e) => {
      if (e.target === this.el.snapshotModal) this.el.snapshotModal.hidden = true;
    });

    // Overlay Pointer Events
    this._bindOverlayPointerEvents();

    // Confirm bar & Toast actions
    this.el.btnConfirmApply.addEventListener('click', () => {
      if (this.pendingConfirmEvent) {
        const ev = this.pendingConfirmEvent;
        this._clearConfirmBar();
        this._applyVisionEvent(ev, false);
      }
    });
    this.el.btnConfirmDismiss.addEventListener('click', () => this._clearConfirmBar());
    this.el.btnToastUndo.addEventListener('click', () => {
      this._hideToast();
      this.engine.undo({ source: 'manual' });
    });

    // Vision parameter controls
    this.el.btnActionAuto.addEventListener('click', () => this._setActionMode('auto'));
    this.el.btnActionConfirm.addEventListener('click', () => this._setActionMode('confirm'));

    this.el.chkBallTrack.addEventListener('change', (e) => {
      this.vision.updateConfig({ ballTrackingEnabled: e.target.checked });
      this._savePrefs();
    });
    this.el.chkGesture.addEventListener('change', (e) => {
      this.vision.updateConfig({ gestureEnabled: e.target.checked });
      if (e.target.checked) this.vision.resetBackgroundModel();
      this._savePrefs();
    });
    this.el.chkHighResRoi.addEventListener('change', (e) => {
      this.vision.updateConfig({ highResRoiEnabled: e.target.checked });
      this._savePrefs();
    });
    this.el.chkPaddleFilter.addEventListener('change', (e) => {
      this.vision.updateConfig({ paddleHitFilterEnabled: e.target.checked });
      this._savePrefs();
    });
    this.el.chkBorderlineConfirm.addEventListener('change', (e) => {
      this.borderlineConfirm = e.target.checked;
      this._savePrefs();
    });

    this.el.sliderHue.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      this.vision.updateConfig({ hueCenter: v });
      this.el.valHue.textContent = `${v}°`;
      this.el.colorSwatch.style.background = `hsl(${v}, 88%, 55%)`;
      this._savePrefs();
    });

    this.el.sliderHueTol.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      this.vision.updateConfig({ hueTolerance: v });
      this.el.valHueTol.textContent = `±${v}°`;
      this._savePrefs();
    });

    this.el.sliderMotion.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      this.vision.updateConfig({ motionThreshold: v });
      this.el.valMotion.textContent = `${v}`;
      this._savePrefs();
    });

    this.el.sliderNetOffset.addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      this.vision.updateConfig({ netOffset: pct / 100 });
      this.el.valNetOffset.textContent = `${pct > 0 ? '+' : ''}${pct}%`;
      this._savePrefs();
    });

    this.el.sliderGestureHold.addEventListener('input', (e) => {
      const sec = Number(e.target.value);
      this.vision.updateConfig({ gestureHoldSec: sec });
      this.el.valGestureHold.textContent = `${sec.toFixed(1)} 秒`;
      this._savePrefs();
    });

    this.el.sliderGestureCooldown.addEventListener('input', (e) => {
      const sec = Number(e.target.value);
      this.vision.updateConfig({ gestureCooldownSec: sec });
      this.el.valGestureCooldown.textContent = `${sec.toFixed(1)} 秒`;
      this._savePrefs();
    });

    // Rules controls
    this.el.btnModeDoubles.addEventListener('click', () => {
      this.engine.configure({ mode: 'doubles' });
      this._renderMatchmaker();
    });
    this.el.btnModeSingles.addEventListener('click', () => {
      this.engine.configure({ mode: 'singles' });
      this._renderMatchmaker();
    });
    for (const btn of this.el.targetButtons) {
      btn.addEventListener('click', () => {
        this.engine.configure({ targetScore: Number(btn.dataset.target) });
      });
    }
    const applyCustomTarget = (inputEl) => {
      const next = normalizeTargetScore(inputEl.value, this.engine.state.targetScore);
      inputEl.value = String(next);
      this.engine.configure({ targetScore: next });
    };
    this.el.inputCustomTarget.addEventListener('change', () => applyCustomTarget(this.el.inputCustomTarget));
    this.el.mmCustomTarget.addEventListener('change', () => applyCustomTarget(this.el.mmCustomTarget));
    this.el.chkWinByTwo.addEventListener('change', (e) => {
      this.engine.configure({ winByTwo: e.target.checked });
    });

    // Theater Wide Vision Mode & Mobile Landscape Auto-Expand
    this.el.chkAutoLandscape.addEventListener('change', (e) => {
      this.autoLandscape = e.target.checked;
      this.landscapeDismissed = false;
      this._savePrefs();
      this._handleViewportOrientationChange();
    });
    this.el.btnTheaterMode.addEventListener('click', () => {
      if (this.theaterMode) this._exitTheaterMode(true);
      else this._enterTheaterMode(false);
    });
    this.el.btnExitTheater.addEventListener('click', () => this._exitTheaterMode(true));
    this.el.btnHudLeftWin.addEventListener('click', () => this.engine.awardRallyToSide('left'));
    this.el.btnHudRightWin.addEventListener('click', () => this.engine.awardRallyToSide('right'));
    this.el.btnHudUndo.addEventListener('click', () => this.engine.undo());
    this.el.btnHudEditInner.addEventListener('click', () => this.el.btnEditInnerLines.click());
    this.el.btnHudLockQuad.addEventListener('click', () => this.el.btnLockQuad.click());
    this.el.btnHudUltraWide.addEventListener('click', () => this._activateUltraWide());
    this.el.btnUltraWide.addEventListener('click', () => this._activateUltraWide());

    this.el.selectCameraLens.addEventListener('change', (e) => {
      const id = e.target.value;
      if (id) {
        this.selectedCameraDeviceId = id;
        this._startCamera({ deviceId: id });
      }
    });

    this.el.sliderCamZoom.addEventListener('input', (e) => {
      const z = Number(e.target.value);
      this._applyCameraZoom(z);
    });

    this.el.sourceVideo.addEventListener('resize', () => {
      if (this.el.sourceVideo.videoWidth > 0 && this.el.sourceVideo.videoHeight > 0) {
        this._syncStageAspectRatio(this.el.sourceVideo.videoWidth, this.el.sourceVideo.videoHeight);
      }
    });

    const onOrient = () => this._handleViewportOrientationChange();
    window.addEventListener('resize', onOrient);
    window.addEventListener('orientationchange', onOrient);
    screen.orientation?.addEventListener?.('change', onOrient);
    document.addEventListener('fullscreenchange', () => {
      if (this.theaterMode && !this.theaterAutoEntered && !document.fullscreenElement && !this._isMobileLandscape()) {
        this._exitTheaterMode(true);
      }
    });

    // Open-Play Matchmaker Events
    this._bindMatchmakerEvents();

    // Multi-Cam Modal Events
    this._bindMultiCamModalEvents();

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'Escape') {
        if (this.theaterMode) this._exitTheaterMode(true);
        if (!this.el.ledOverlay.hidden) this._exitLedMode();
        if (!this.el.multiCamModal.hidden) this._closeMultiCamModal();
        if (!this.el.snapshotModal.hidden) this.el.snapshotModal.hidden = true;
      } else if (e.key === 'z' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.engine.undo();
      }
    });
  }

  _bindMultiCamModalEvents() {
    this.el.btnCloseMultiCam.addEventListener('click', () => this._closeMultiCamModal());
    this.el.multiCamModal.addEventListener('click', (e) => {
      if (e.target === this.el.multiCamModal) this._closeMultiCamModal();
    });

    this.el.tabMcHost.addEventListener('click', () => this._switchMultiCamTab('host'));
    this.el.tabMcJoin.addEventListener('click', () => this._switchMultiCamTab('join'));

    this.el.btnStartHost.addEventListener('click', () => {
      const code = this.sync.startHost();
      this.el.hostRoomCode.textContent = code;
      this.el.hostQrArea.hidden = false;
      this.el.btnStartHost.hidden = true;
      this.el.btnStopHost.hidden = false;
      this._renderHostQr();
      this._showToast(`已建立多機房間 ${code}，請副手機掃碼加入`, false);
    });

    this.el.btnStopHost.addEventListener('click', () => {
      this.sync.leave();
    });

    this.el.btnQrRoleLeft.addEventListener('click', () => {
      this.hostQrRole = 'left_half';
      this.el.btnQrRoleLeft.classList.add('active');
      this.el.btnQrRoleRight.classList.remove('active');
      this._renderHostQr();
    });
    this.el.btnQrRoleRight.addEventListener('click', () => {
      this.hostQrRole = 'right_half';
      this.el.btnQrRoleRight.classList.add('active');
      this.el.btnQrRoleLeft.classList.remove('active');
      this._renderHostQr();
    });

    this.el.btnCopyInvite.addEventListener('click', async () => {
      const url = this._buildInviteUrl(this.sync.roomCode, this.hostQrRole);
      try {
        await navigator.clipboard.writeText(url);
        this._showToast('已複製連線網址，可傳給場邊另一支手機開啟', false);
      } catch {
        this._showToast(`連線代碼：${this.sync.roomCode}`, false);
      }
    });

    this.el.btnOpenTestLeft.addEventListener('click', () => {
      window.open(this._buildInviteUrl(this.sync.roomCode, 'left_half'), '_blank', 'noopener');
    });
    this.el.btnOpenTestRight.addEventListener('click', () => {
      window.open(this._buildInviteUrl(this.sync.roomCode, 'right_half'), '_blank', 'noopener');
    });

    // Join tab
    this.el.btnJoinRoleLeft.addEventListener('click', () => {
      this.joinSelectedRole = 'left_half';
      this.el.btnJoinRoleLeft.classList.add('active');
      this.el.btnJoinRoleRight.classList.remove('active');
    });
    this.el.btnJoinRoleRight.addEventListener('click', () => {
      this.joinSelectedRole = 'right_half';
      this.el.btnJoinRoleRight.classList.add('active');
      this.el.btnJoinRoleLeft.classList.remove('active');
    });

    this.el.btnJoinRoom.addEventListener('click', () => {
      const code = normalizeRoomCode(this.el.inputJoinCode.value);
      if (code.length < 4) {
        this._showToast('請輸入至少 4 碼的房間代碼', false);
        return;
      }
      this._joinAsCameraNode(code, this.joinSelectedRole);
    });

    this.el.btnLeaveJoin.addEventListener('click', () => this.sync.leave());
    this.el.btnScanQr.addEventListener('click', () => this._startInAppQrScanner());
    this.el.btnStopScanQr.addEventListener('click', () => this._stopInAppQrScanner());
  }

  _checkUrlAutoJoin() {
    const params = new URLSearchParams(window.location.search);
    const room = normalizeRoomCode(params.get('room'));
    const role = params.get('role');
    if (room.length >= 4 && (role === 'left_half' || role === 'right_half')) {
      this._joinAsCameraNode(room, role, true);
    }
  }

  _joinAsCameraNode(roomCode, role, fromQrLink = false) {
    this._stopInAppQrScanner();
    this.sync.joinAsCamera(roomCode, role);
    this._setCoverageMode(role, true);
    this._closeMultiCamModal();

    const label = role === 'left_half' ? '左半場鏡頭' : '右半場鏡頭';
    this._showToast(`已以「${label}」加入房間 ${roomCode}，偵測事件將即時回傳主控台`, false);

    if (fromQrLink) {
      // Switch to Camera tab if user opened from a phone QR scan, while keeping simulator 1-tap away
      this._setSourceMode('camera');
    }
  }

  _buildInviteUrl(roomCode, role) {
    const base = `${window.location.origin}${window.location.pathname}`;
    return `${base}?room=${encodeURIComponent(roomCode)}&role=${encodeURIComponent(role)}`;
  }

  _renderHostQr() {
    if (!this.sync.roomCode) return;
    const url = this._buildInviteUrl(this.sync.roomCode, this.hostQrRole);
    renderQRCodeToCanvas(this.el.qrCanvas, url, {
      darkColor: '#0b121c',
      lightColor: '#ffffff',
      quietZone: 4,
    });
    const roleName = this.hostQrRole === 'left_half' ? '左半場鏡頭' : '右半場鏡頭';
    this.el.qrHintText.innerHTML = `用另一支手機的「原生相機」掃描此 QR Code，即自動以<strong>${roleName}</strong>連線！`;
  }

  _openMultiCamModal() {
    this.el.multiCamModal.hidden = false;
    if (this.sync.role === 'left_half' || this.sync.role === 'right_half') {
      this._switchMultiCamTab('join');
    } else {
      this._switchMultiCamTab('host');
      if (this.sync.role === 'host') this._renderHostQr();
    }
  }

  _closeMultiCamModal() {
    this._stopInAppQrScanner();
    this.el.multiCamModal.hidden = true;
  }

  _switchMultiCamTab(tab) {
    const isHost = tab === 'host';
    this.el.tabMcHost.classList.toggle('active', isHost);
    this.el.tabMcJoin.classList.toggle('active', !isHost);
    this.el.panelMcHost.hidden = !isHost;
    this.el.panelMcJoin.hidden = isHost;
    if (isHost) this._stopInAppQrScanner();
  }

  async _startInAppQrScanner() {
    if (!('BarcodeDetector' in window)) {
      this.el.scanQrStatus.textContent =
        '此瀏覽器未內建網頁條碼掃描（例如 iOS Safari），請直接使用手機「內建相機」對準主機 QR Code 掃描即可自動開啟並連線！';
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      this.el.scanQrStatus.textContent = '無法存取相機，請直接輸入 6 碼房間代碼。';
      return;
    }

    try {
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      this.qrScanStream = stream;
      const vid = this.el.qrScanVideo;
      vid.srcObject = stream;
      await vid.play();
      this.el.qrScannerWrap.hidden = false;
      this.el.scanQrStatus.textContent = '請將鏡頭對準主控台的 QR Code...';

      this.qrScanTimer = setInterval(async () => {
        if (!this.qrScanStream || vid.readyState < 2) return;
        try {
          const codes = await detector.detect(vid);
          if (codes.length > 0) {
            const raw = codes[0].rawValue || '';
            const parsed = this._parseQrInvite(raw);
            if (parsed.room) {
              this._stopInAppQrScanner();
              this._joinAsCameraNode(parsed.room, parsed.role || this.joinSelectedRole);
            }
          }
        } catch {}
      }, 280);
    } catch (err) {
      this.el.scanQrStatus.textContent = `無法開啟掃碼鏡頭（${err.name}），請直接輸入房間代碼或用原生相機掃碼。`;
    }
  }

  _stopInAppQrScanner() {
    clearInterval(this.qrScanTimer);
    this.qrScanTimer = null;
    if (this.qrScanStream) {
      for (const t of this.qrScanStream.getTracks()) t.stop();
      this.qrScanStream = null;
    }
    this.el.qrScanVideo.srcObject = null;
    this.el.qrScannerWrap.hidden = true;
  }

  _parseQrInvite(raw) {
    try {
      const u = new URL(raw);
      return {
        room: normalizeRoomCode(u.searchParams.get('room')),
        role: u.searchParams.get('role'),
      };
    } catch {
      return { room: normalizeRoomCode(raw), role: null };
    }
  }

  _renderSyncStatus(status) {
    const active = status.role !== 'standalone';
    const count = status.peers.length;

    this.el.btnMultiCam.classList.toggle('active', active);
    this.el.multiCamBtnText.textContent = active
      ? status.role === 'host'
        ? `主控 (${count} 鏡頭)`
        : `${status.roleLabel}`
      : '多機掃碼';

    this.el.syncStrip.hidden = !active;
    if (active) {
      this.el.syncRolePill.textContent = status.roleLabel;
      const connMap = {
        connecting: '連線中...',
        connected: '已連線',
        reconnecting: '重新連線中...',
        idle: '待命',
      };
      const connText = connMap[status.connectionState] || status.connectionState;
      this.el.syncSummaryText.textContent =
        status.role === 'host'
          ? `房間 ${status.roomCode} · ${connText} · 已串連 ${count} 台副鏡頭`
          : `房間 ${status.roomCode} · ${connText} · 偵測事件自動回傳主控台`;
      this.el.btnSyncShowQr.hidden = status.role !== 'host';
    }

    // Update modal UI
    if (status.role === 'host') {
      this.el.hostRoomCode.textContent = status.roomCode;
      this.el.hostQrArea.hidden = false;
      this.el.btnStartHost.hidden = true;
      this.el.btnStopHost.hidden = false;
    } else {
      this.el.hostRoomCode.textContent = '尚未建立';
      this.el.hostQrArea.hidden = true;
      this.el.btnStartHost.hidden = false;
      this.el.btnStopHost.hidden = true;
    }

    this.el.hostPeerCount.textContent = `${count} 台`;
    if (count === 0) {
      this.el.hostPeerList.innerHTML = '<li class="peer-empty">尚未有副鏡頭連線</li>';
    } else {
      this.el.hostPeerList.innerHTML = status.peers
        .map((p) => {
          const rtt = p.rttMs ? ` · ${p.rttMs}ms` : '';
          return `<li><span><strong>${this._escapeHtml(p.roleLabel)}</strong></span><span class="peer-badge">${this._escapeHtml(p.transport)}${rtt}</span></li>`;
        })
        .join('');
    }

    const isNode = status.role === 'left_half' || status.role === 'right_half';
    this.el.joinActiveBox.hidden = !isNode;
    if (isNode) {
      this.el.joinStatusText.textContent = `已加入房間 ${status.roomCode}（${status.roleLabel} · ${count > 0 ? '已找到主控台' : '等待主控台回應'}）`;
    }
  }

  _setCoverageMode(mode, resetQuad = true) {
    this.vision.setCoverageMode(mode, resetQuad);
    this.simulator.setCoverageMode(mode);
    for (const btn of this.el.coverageButtons) {
      btn.classList.toggle('active', btn.dataset.coverage === mode);
    }
    this.el.sliderNetOffset.disabled = mode !== 'full';
    if (resetQuad) {
      this.el.sliderNetOffset.value = '0';
      this.el.valNetOffset.textContent = '0%';
    }
    this._savePrefs();
  }

  _setEditInnerLines(enabled, notify = true) {
    this.editInnerLines = Boolean(enabled);
    if (this.editInnerLines && this.calibrationLocked) {
      this.calibrationLocked = false;
      this.el.btnLockQuad.classList.remove('active');
      this.el.btnLockQuad.textContent = '🔓 拖曳校準球場 4 角';
      this.el.btnHudLockQuad.textContent = '🔓';
    }
    this.el.btnEditInnerLines.classList.toggle('active', this.editInnerLines);
    this.el.btnEditInnerLines.textContent = this.editInnerLines ? '🎛️ 內線微調中' : '🎛️ 微調內線';
    this.el.btnHudEditInner.classList.toggle('active', this.editInnerLines);
    this.el.btnResetInnerLines.hidden = !this.editInnerLines;

    if (notify && this.editInnerLines) {
      const hint =
        this.vision.config.coverageMode === 'full'
          ? '已開啟內線微調：可拖曳「網頂/網底、左廚/右廚、左中/右中」對齊球場實線'
          : '已開啟半場內線微調：可拖曳「廚房線、發球中線」對齊球場實線';
      this._showToast(hint, false);
    }
  }

  _bindOverlayPointerEvents() {
    const canvas = this.el.overlayCanvas;
    const outerKeys = new Set(['tl', 'tr', 'br', 'bl']);

    const getNormalizedPos = (e) => {
      const rect = canvas.getBoundingClientRect();
      return {
        x: Math.max(0.01, Math.min(0.99, (e.clientX - rect.left) / rect.width)),
        y: Math.max(0.01, Math.min(0.99, (e.clientY - rect.top) / rect.height)),
        rect,
      };
    };

    canvas.addEventListener('pointerdown', (e) => {
      const { x, y, rect } = getNormalizedPos(e);

      if (this.eyedropperMode) {
        const sampled = this.vision.sampleColorAt(x, y);
        this.eyedropperMode = false;
        this.el.btnEyedropper.classList.remove('active');
        canvas.classList.remove('eyedropper-cursor');

        this.el.sliderHue.value = String(this.vision.config.hueCenter);
        this.el.valHue.textContent = `${this.vision.config.hueCenter}°`;
        this.el.colorSwatch.style.background = sampled.hex;
        this._showToast(`已取色校準：Hue ${this.vision.config.hueCenter}° (${sampled.hex})`, false);
        this._savePrefs();
        return;
      }

      if (this.calibrationLocked) return;

      let nearest = null;
      let nearestDist = 40;

      // Check inner handles first when inner-line calibration mode is active
      if (this.editInnerLines) {
        const innerHandles = this.vision.getInnerHandles();
        for (const ih of innerHandles) {
          const px = ih.pt.x * rect.width;
          const py = ih.pt.y * rect.height;
          const d = Math.hypot(e.clientX - rect.left - px, e.clientY - rect.top - py);
          if (d < nearestDist) {
            nearestDist = d;
            nearest = ih.key;
          }
        }
      }

      const q = this.vision.courtQuad;
      for (const key of ['tl', 'tr', 'br', 'bl']) {
        const px = q[key].x * rect.width;
        const py = q[key].y * rect.height;
        const d = Math.hypot(e.clientX - rect.left - px, e.clientY - rect.top - py);
        if (d < nearestDist) {
          nearestDist = d;
          nearest = key;
        }
      }

      if (nearest) {
        this.activeDragHandle = nearest;
        canvas.setPointerCapture(e.pointerId);
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!this.activeDragHandle) return;
      const { x, y } = getNormalizedPos(e);
      if (outerKeys.has(this.activeDragHandle)) {
        this.vision.courtQuad[this.activeDragHandle] = { x, y };
      } else {
        this.vision.updateInnerHandle(this.activeDragHandle, { x, y });
        const netPct = Math.round(this.vision.config.netOffset * 100);
        this.el.sliderNetOffset.value = String(netPct);
        this.el.valNetOffset.textContent = `${netPct > 0 ? '+' : ''}${netPct}%`;
      }
    });

    const endDrag = (e) => {
      if (!this.activeDragHandle) return;
      this.activeDragHandle = null;
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
      this._savePrefs();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
  }

  _syncControlsFromState() {
    this.el.btnVoiceToggle.classList.toggle('active', this.audio.voiceEnabled);
    this.el.btnSoundToggle.classList.toggle('active', this.audio.soundEnabled);
    this._setActionMode(this.actionMode, false);

    const cfg = this.vision.config;
    for (const btn of this.el.coverageButtons) {
      btn.classList.toggle('active', btn.dataset.coverage === (cfg.coverageMode || 'full'));
    }
    this.el.sliderNetOffset.disabled = (cfg.coverageMode || 'full') !== 'full';

    this.el.chkAutoLandscape.checked = this.autoLandscape;
    this.el.chkServiceHighlight.checked = this.showServiceHighlight;
    this.el.chkBallTrack.checked = cfg.ballTrackingEnabled;
    this.el.chkGesture.checked = cfg.gestureEnabled;
    this.el.chkHighResRoi.checked = cfg.highResRoiEnabled !== false;
    this.el.chkPaddleFilter.checked = cfg.paddleHitFilterEnabled !== false;
    this.el.chkBorderlineConfirm.checked = this.borderlineConfirm;
    this.el.sliderHue.value = String(cfg.hueCenter);
    this.el.valHue.textContent = `${cfg.hueCenter}°`;
    this.el.colorSwatch.style.background = `hsl(${cfg.hueCenter}, 88%, 55%)`;

    this.el.sliderHueTol.value = String(cfg.hueTolerance);
    this.el.valHueTol.textContent = `±${cfg.hueTolerance}°`;

    this.el.sliderMotion.value = String(cfg.motionThreshold);
    this.el.valMotion.textContent = `${cfg.motionThreshold}`;

    const netPct = Math.round(cfg.netOffset * 100);
    this.el.sliderNetOffset.value = String(netPct);
    this.el.valNetOffset.textContent = `${netPct > 0 ? '+' : ''}${netPct}%`;

    this.el.sliderGestureHold.value = String(cfg.gestureHoldSec);
    this.el.valGestureHold.textContent = `${cfg.gestureHoldSec.toFixed(1)} 秒`;

    this.el.sliderGestureCooldown.value = String(cfg.gestureCooldownSec);
    this.el.valGestureCooldown.textContent = `${cfg.gestureCooldownSec.toFixed(1)} 秒`;
  }

  _setActionMode(mode, save = true) {
    this.actionMode = mode === 'confirm' ? 'confirm' : 'auto';
    this.el.btnActionAuto.classList.toggle('active', this.actionMode === 'auto');
    this.el.btnActionConfirm.classList.toggle('active', this.actionMode === 'confirm');
    if (this.actionMode === 'auto') this._clearConfirmBar();
    if (save) this._savePrefs();
  }

  _renderScoreboard(snap, isRemoteMirror = false) {
    const leftId = snap.sides.left;
    const rightId = snap.sides.right;
    const leftTeam = snap.teams[leftId];
    const rightTeam = snap.teams[rightId];

    this.el.leftScoreValue.style.color = leftTeam.color;
    this.el.rightScoreValue.style.color = rightTeam.color;
    this.el.btnLeftRally.style.background = leftTeam.color;
    this.el.btnRightRally.style.background = rightTeam.color;

    if (document.activeElement !== this.el.leftTeamName) {
      this.el.leftTeamName.value = leftTeam.name;
    }
    if (document.activeElement !== this.el.rightTeamName) {
      this.el.rightTeamName.value = rightTeam.name;
    }

    this.el.leftScoreValue.textContent = String(snap.scores[leftId]);
    this.el.rightScoreValue.textContent = String(snap.scores[rightId]);

    const leftServing = snap.servingTeam === leftId && !snap.winner;
    const rightServing = snap.servingTeam === rightId && !snap.winner;
    const serveLabel = snap.mode === 'doubles' ? `發球 #${snap.serverNumber}` : '發球權';

    this.el.leftTeamCard.classList.toggle('is-serving', leftServing);
    this.el.rightTeamCard.classList.toggle('is-serving', rightServing);
    this.el.leftTeamCard.classList.toggle('is-winner', snap.winner === leftId);
    this.el.rightTeamCard.classList.toggle('is-winner', snap.winner === rightId);

    this.el.leftServeBadge.hidden = !leftServing;
    this.el.rightServeBadge.hidden = !rightServing;
    this.el.leftServeText.textContent = serveLabel;
    this.el.rightServeText.textContent = serveLabel;

    this.el.ruleMetaLabel.textContent = `${snap.mode === 'doubles' ? '雙打' : '單打'} · ${snap.targetScore}分制 · ${snap.winByTwo ? '領先2分' : '先達標'}`;
    this.el.officialCallout.textContent = snap.callout;
    this.el.serviceCourtBadge.textContent = snap.serviceCourt.label;
    if (!isRemoteMirror) {
      this.el.btnUndo.disabled = !snap.canUndo;
    }
    this.el.btnCycleServer.hidden = snap.mode !== 'doubles';

    let bannerText = '';
    let isWin = false;
    if (snap.winner) {
      bannerText = `🏆 ${snap.teams[snap.winner].name} 獲勝！`;
      isWin = true;
    } else if (snap.gamePoint?.isGamePoint) {
      bannerText = `⚡ ${snap.gamePoint.label}`;
    } else if (snap.gamePoint?.isDeuce) {
      bannerText = `🔥 ${snap.gamePoint.label}`;
    }

    this.el.matchStatusBanner.hidden = !bannerText;
    this.el.matchStatusBanner.textContent = bannerText;
    this.el.matchStatusBanner.classList.toggle('is-win', isWin);

    const neededForMode = snap.mode === 'singles' ? 2 : 4;
    const activeCount = this.matchmaker.players.filter((p) => p.active).length;
    this.el.btnQuickNextMatch.hidden = !(snap.winner && !isRemoteMirror && activeCount >= neededForMode);

    this.el.btnModeDoubles.classList.toggle('active', snap.mode === 'doubles');
    this.el.btnModeSingles.classList.toggle('active', snap.mode === 'singles');
    this.el.chkWinByTwo.checked = snap.winByTwo;
    for (const btn of this.el.targetButtons) {
      btn.classList.toggle('active', Number(btn.dataset.target) === snap.targetScore);
    }
    if (document.activeElement !== this.el.inputCustomTarget) {
      this.el.inputCustomTarget.value = String(snap.targetScore);
    }
    if (document.activeElement !== this.el.mmCustomTarget) {
      this.el.mmCustomTarget.value = String(snap.targetScore);
    }

    if (!isRemoteMirror && Array.isArray(snap.logs)) {
      this.el.logCount.textContent = `${snap.logs.length} 筆`;
      this.el.eventLog.innerHTML = snap.logs
        .slice(0, 30)
        .map((item) => {
          const tagClass =
            item.source === 'vision'
              ? 'src-vision'
              : item.source === 'gesture'
                ? 'src-gesture'
                : '';
          const tagText =
            item.source === 'vision'
              ? '球路'
              : item.source === 'gesture'
                ? '手勢'
                : item.source === 'system'
                  ? '系統'
                  : '手動';
          return `<li><span class="log-time">${item.time}</span><span class="log-tag ${tagClass}">${tagText}</span><span>${this._escapeHtml(item.summary)}</span></li>`;
        })
        .join('');
    }

    // Sync LED Mode
    this.el.ledModeTag.textContent = `${snap.mode === 'doubles' ? '雙打' : '單打'} · ${snap.targetScore}分`;
    this.el.ledCallout.textContent = snap.callout;
    this.el.ledCourtTag.textContent = snap.serviceCourt.shortLabel;
    this.el.ledStatusBanner.hidden = !bannerText;
    this.el.ledStatusBanner.textContent = bannerText;

    this.el.ledLeftName.textContent = leftTeam.name;
    this.el.ledRightName.textContent = rightTeam.name;
    this.el.ledLeftScore.textContent = String(snap.scores[leftId]);
    this.el.ledRightScore.textContent = String(snap.scores[rightId]);
    this.el.ledLeftScore.style.color = leftTeam.color;
    this.el.ledRightScore.style.color = rightTeam.color;
    this.el.btnLedLeftWin.style.background = leftTeam.color;
    this.el.btnLedRightWin.style.background = rightTeam.color;

    this.el.ledLeftPanel.classList.toggle('is-serving', leftServing);
    this.el.ledRightPanel.classList.toggle('is-serving', rightServing);
    this.el.ledLeftServe.hidden = !leftServing;
    this.el.ledRightServe.hidden = !rightServing;
    this.el.ledLeftServe.textContent = `● ${serveLabel}`;
    this.el.ledRightServe.textContent = `● ${serveLabel}`;
    if (!isRemoteMirror) {
      this.el.btnLedUndo.disabled = !snap.canUndo;
      this.el.btnHudUndo.disabled = !snap.canUndo;
    }

    // Sync Theater Wide Mode Floating HUD
    this.el.hudLeftTeam.textContent = leftTeam.name;
    this.el.hudRightTeam.textContent = rightTeam.name;
    this.el.hudLeftScore.textContent = String(snap.scores[leftId]);
    this.el.hudRightScore.textContent = String(snap.scores[rightId]);
    this.el.hudLeftScore.style.color = leftTeam.color;
    this.el.hudRightScore.style.color = rightTeam.color;
    this.el.hudLeftTeam.style.color = leftTeam.color;
    this.el.hudRightTeam.style.color = rightTeam.color;
    this.el.btnHudLeftWin.style.background = leftTeam.color;
    this.el.btnHudRightWin.style.background = rightTeam.color;
    this.el.hudCallout.textContent = snap.callout;
  }

  /* ========================================================================
     Open-Play Fair Rotation & Win-Rate Balanced Matchmaker
     ======================================================================== */
  _bindMatchmakerEvents() {
    this.el.btnAddPlayers.addEventListener('click', () => this._handleAddPlayers());
    this.el.inputPlayerNames.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this._handleAddPlayers();
      }
    });

    this.el.btnDemoPlayers.addEventListener('click', () => {
      const res = this.matchmaker.addPlayers('小明 小美 阿華 大雄 小玉 阿傑');
      this._renderMatchmaker();
      this._renderScoreboard(this.engine.getSnapshot());
      this._savePrefs();
      if (res.added.length > 0) {
        this._showToast(`已加入 ${res.added.length} 位範例球員，可直接按「自動隨機配對」`, false);
      }
    });

    this.el.chkWinRateBalance.addEventListener('change', (e) => {
      this.matchmaker.setBalanceByWinRate(e.target.checked);
      // If there's an unstarted preview match, re-draw immediately to reflect new pairing rule
      const cur = this.matchmaker.currentMatch;
      if (cur && !cur.recorded && !cur.appliedToScoreboard) {
        this.matchmaker.generateNextMatch({
          mode: this.engine.state.mode,
          balanceByWinRate: this.matchmaker.balanceByWinRate,
        });
      }
      this._renderMatchmaker();
      this._savePrefs();
    });

    this.el.chkAutoRecord.addEventListener('change', (e) => {
      this.matchmaker.setAutoRecordOnFinish(e.target.checked);
      this._savePrefs();
    });

    this.el.btnDrawMatch.addEventListener('click', () => this._handleDrawMatch(false));
    this.el.btnRerollMatch.addEventListener('click', () => this._handleDrawMatch(true));
    this.el.btnApplyMatch.addEventListener('click', () => this._handleApplyMatch());
    this.el.btnRecordWinA.addEventListener('click', () => this._handleManualRecord('A'));
    this.el.btnRecordWinB.addEventListener('click', () => this._handleManualRecord('B'));

    this.el.btnUndoRecord.addEventListener('click', () => {
      if (this.matchmaker.undoLastMatchRecord()) {
        this._renderMatchmaker();
        this._savePrefs();
        this._showToast('已撤銷上一筆對戰戰績紀錄', false);
      }
    });

    this.el.btnResetStats.addEventListener('click', () => {
      if (this.matchmaker.players.length === 0) return;
      this.matchmaker.resetStatsKeepPlayers();
      this._renderMatchmaker();
      this._savePrefs();
      this._showToast('已重設所有球員場次與勝率（保留名單）', false);
    });

    this.el.btnClearRoster.addEventListener('click', () => {
      if (this.matchmaker.players.length === 0) return;
      this.matchmaker.clearAllPlayers();
      this._renderMatchmaker();
      this._renderScoreboard(this.engine.getSnapshot());
      this._savePrefs();
      this._showToast('已清空球員名單', false);
    });
  }

  _handleAddPlayers() {
    const raw = this.el.inputPlayerNames.value;
    const res = this.matchmaker.addPlayers(raw);
    this.el.inputPlayerNames.value = '';
    this._renderMatchmaker();
    this._renderScoreboard(this.engine.getSnapshot());
    this._savePrefs();

    if (res.added.length > 0) {
      const skipNote = res.skipped.length > 0 ? `（略過重複 ${res.skipped.length} 人）` : '';
      this._showToast(`已加入 ${res.added.length} 位球員${skipNote}`, false);
    } else if (res.skipped.length > 0) {
      this._showToast('輸入的名字已在名單中', false);
    }
  }

  _handleDrawMatch(reroll = false) {
    const res = this.matchmaker.generateNextMatch({
      mode: this.engine.state.mode,
      balanceByWinRate: this.matchmaker.balanceByWinRate,
      avoidSameAsCurrent: reroll,
    });
    if (!res.ok) {
      this._showToast(res.error, false);
      return;
    }
    this._renderMatchmaker();
    this._savePrefs();
    const modeTag = res.match.balanceByWinRate ? '勝率平衡配對' : '公平輪轉配對';
    this._showToast(`${modeTag}完成：${res.match.teamALabel} vs ${res.match.teamBLabel}`, false);
  }

  _handleApplyMatch() {
    const m = this.matchmaker.currentMatch;
    if (!m) return;
    this.matchmaker.markCurrentApplied();
    this.engine.resetMatch({
      keepSides: false,
      teamAName: m.teamALabel,
      teamBName: m.teamBLabel,
    });
    this._renderMatchmaker();
    this._savePrefs();
    this._showToast(`已開局：${m.teamALabel} vs ${m.teamBLabel}（${this.engine.state.targetScore}分制）`, false);
  }

  _handleManualRecord(winnerTeam) {
    const snap = this.engine.getSnapshot();
    const res = this.matchmaker.recordMatchResult(winnerTeam, {
      scoreA: snap.scores.A,
      scoreB: snap.scores.B,
    });
    if (!res.ok) {
      this._showToast(res.error, false);
      return;
    }
    this._renderMatchmaker();
    this._savePrefs();
    const winLabel = winnerTeam === 'A' ? res.record.teamALabel : res.record.teamBLabel;
    this._showToast(`🏆 已記錄 ${winLabel} 獲勝，場次與勝率已更新！`, false);
  }

  _quickNextMatchedGame() {
    const snap = this.engine.getSnapshot();
    if (
      snap.winner &&
      this.matchmaker.currentMatch &&
      !this.matchmaker.currentMatch.recorded &&
      this.matchmaker.currentMatch.appliedToScoreboard
    ) {
      this.matchmaker.recordMatchResult(snap.winner, {
        scoreA: snap.scores.A,
        scoreB: snap.scores.B,
      });
    }
    const gen = this.matchmaker.generateNextMatch({
      mode: snap.mode,
      balanceByWinRate: this.matchmaker.balanceByWinRate,
    });
    if (!gen.ok) {
      this._showToast(gen.error, false);
      return;
    }
    this._handleApplyMatch();
  }

  _renderMatchmaker() {
    const s = this.matchmaker.getStatsSummary();

    this.el.mmStatActive.textContent = `上場 ${s.activeCount} / ${s.totalPlayers} 人`;
    this.el.mmStatSpread.textContent = `場次差距 ${s.gameSpread} 場`;
    this.el.mmStatCoverage.textContent = `隊友覆蓋 ${s.partnerCoveragePct}%`;

    this.el.chkWinRateBalance.checked = s.balanceByWinRate;
    this.el.chkAutoRecord.checked = s.autoRecordOnFinish;
    this.el.btnUndoRecord.hidden = !s.canUndoRecord;
    this.el.btnDemoPlayers.hidden = s.totalPlayers >= 4;

    this.el.mmModeHint.textContent = s.balanceByWinRate
      ? '目前已啟用「⚖️ 勝率平衡配對」：優先挑選場次最少的球員，並依勝率比例自動將高勝率與低勝率搭配成隊，讓雙方戰力更接近。'
      : '目前為「公平隨機輪轉」：優先排場次最少的球員，盡量讓每個人打到一樣多的場次並與不同隊友搭檔。';

    const m = s.currentMatch;
    this.el.currentMatchCard.hidden = !m;
    this.el.btnApplyMatch.disabled = !m || m.recorded;

    if (m) {
      this.el.mmMatchBadge.textContent = m.balanceByWinRate
        ? '⚖️ 勝率平衡（高配低）'
        : '🎲 公平隨機輪轉';
      this.el.mmMatchBadge.classList.toggle('is-balanced', m.balanceByWinRate);

      if (m.recorded) {
        const winTxt = m.winner === 'A' ? '藍隊獲勝' : '橘隊獲勝';
        this.el.mmMatchState.textContent = `✅ 已結算（${winTxt}）`;
        this.el.mmMatchState.classList.add('is-done');
      } else if (m.appliedToScoreboard) {
        this.el.mmMatchState.textContent = '🔥 記分板對戰中';
        this.el.mmMatchState.classList.remove('is-done');
      } else {
        this.el.mmMatchState.textContent = '待套用開局';
        this.el.mmMatchState.classList.remove('is-done');
      }

      const renderTeamPills = (ids) =>
        ids
          .map((id) => {
            const p = this.matchmaker.getPlayerById(id);
            if (!p) return '';
            const wrText = p.gamesPlayed > 0 ? `${Math.round((p.wins / p.gamesPlayed) * 100)}%` : '新';
            return `<span class="mm-player-pill">${this._escapeHtml(p.name)} <small>${p.gamesPlayed}場 · ${wrText}</small></span>`;
          })
          .join('');

      this.el.mmTeamAPlayers.innerHTML = renderTeamPills(m.teamA);
      this.el.mmTeamBPlayers.innerHTML = renderTeamPills(m.teamB);
      this.el.mmTeamAWinRate.textContent = `戰力指標 ${Math.round(m.teamAAvgWinRate * 100)}%`;
      this.el.mmTeamBWinRate.textContent = `戰力指標 ${Math.round(m.teamBAvgWinRate * 100)}%`;
      this.el.mmRestingText.textContent =
        m.restingNames.length > 0 ? `本場輪休：${m.restingNames.join('、')}` : '本場輪休：全員上場';

      this.el.btnRerollMatch.disabled = m.recorded;
      this.el.btnRecordWinA.disabled = m.recorded;
      this.el.btnRecordWinB.disabled = m.recorded;
    }

    // Roster table (sorted by active first, then win rate desc when balanced else games asc)
    this.el.mmRosterEmpty.hidden = s.players.length > 0;
    const sortedPlayers = [...s.players].sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (s.balanceByWinRate && a.effectiveWinRate !== b.effectiveWinRate) {
        return b.effectiveWinRate - a.effectiveWinRate;
      }
      if (a.gamesPlayed !== b.gamesPlayed) return a.gamesPlayed - b.gamesPlayed;
      return b.effectiveWinRate - a.effectiveWinRate;
    });

    this.el.mmRosterList.innerHTML = sortedPlayers
      .map((p) => {
        const wrLabel = p.winRatePct === null ? '—' : `${p.winRatePct}%`;
        const fillPct = p.winRatePct === null ? 50 : p.winRatePct;
        const fillClass =
          p.winRatePct === null ? '' : p.winRatePct >= 60 ? 'is-high' : p.winRatePct <= 40 ? 'is-low' : '';
        return `
          <li class="mm-roster-item ${p.active ? '' : 'is-resting'}">
            <input type="checkbox" data-mm-toggle="${p.id}" ${p.active ? 'checked' : ''} aria-label="切換 ${this._escapeHtml(p.name)} 上場狀態" />
            <span class="mm-roster-name">${this._escapeHtml(p.name)}</span>
            <span class="mm-roster-games">${p.gamesPlayed} 場</span>
            <span class="mm-roster-wl">${p.wins}勝 ${p.losses}敗</span>
            <div class="mm-wr-cell">
              <span class="mm-wr-label">勝率 ${wrLabel}</span>
              <div class="mm-wr-bar"><div class="mm-wr-fill ${fillClass}" style="width:${fillPct}%"></div></div>
            </div>
            <button class="mm-remove-btn" type="button" data-mm-remove="${p.id}" title="移除球員">✕</button>
          </li>`;
      })
      .join('');

    for (const chk of this.el.mmRosterList.querySelectorAll('[data-mm-toggle]')) {
      chk.addEventListener('change', () => {
        this.matchmaker.togglePlayerActive(chk.dataset.mmToggle);
        this._renderMatchmaker();
        this._renderScoreboard(this.engine.getSnapshot());
        this._savePrefs();
      });
    }
    for (const btn of this.el.mmRosterList.querySelectorAll('[data-mm-remove]')) {
      btn.addEventListener('click', () => {
        this.matchmaker.removePlayer(btn.dataset.mmRemove);
        this._renderMatchmaker();
        this._renderScoreboard(this.engine.getSnapshot());
        this._savePrefs();
      });
    }

    // Match history
    this.el.mmHistoryCount.textContent = `${s.history.length} 場`;
    if (s.history.length === 0) {
      this.el.mmHistoryList.innerHTML = '<li class="peer-empty">尚未記錄對戰結果</li>';
    } else {
      this.el.mmHistoryList.innerHTML = s.history
        .slice(0, 25)
        .map((h) => {
          const scoreTxt = h.scoreA !== null && h.scoreB !== null ? ` (${h.scoreA}:${h.scoreB})` : '';
          const aMark = h.winner === 'A' ? ' 🏆' : '';
          const bMark = h.winner === 'B' ? ' 🏆' : '';
          const tagCls = h.balanceByWinRate ? 'src-gesture' : 'src-vision';
          const tagTxt = h.balanceByWinRate ? '勝率' : '輪轉';
          return `<li><span class="log-time">#${h.round} ${h.time}</span><span class="log-tag ${tagCls}">${tagTxt}</span><span>${this._escapeHtml(h.teamALabel)}${aMark} vs ${this._escapeHtml(h.teamBLabel)}${bMark}${scoreTxt}</span></li>`;
        })
        .join('');
    }
  }

  _escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /* ========================================================================
     Vision Events (Local + Remote Half-Court Cameras) & Snapshot Replay
     ======================================================================== */
  _handleLocalVisionEvent(ev) {
    if (ev.snapshotDataUrl) {
      this._recordSnapshot(ev, '本機鏡頭');
    }

    // If acting as a remote Camera Node (left_half / right_half), forward to Host!
    if (this.sync.role === 'left_half' || this.sync.role === 'right_half') {
      if (ev.kind === 'gesture') this.audio.playGestureTrigger();
      else if (ev.kind === 'ball_out') this.audio.playOutFault();

      this.sync.sendVisionEvent(ev);
      this._showToast(`已回傳主控台：${ev.reason}`, false);
      return;
    }

    this._processVisionEventOnHost(ev, null);
  }

  _handleRemoteVisionEvent(ev, meta) {
    const camLabel = meta.roleLabel || '遠端鏡頭';
    if (ev.snapshotDataUrl) {
      this._recordSnapshot(ev, camLabel);
    }
    const tagged = {
      ...ev,
      reason: `[${camLabel}] ${ev.reason}`,
      remoteMeta: meta,
    };
    this._processVisionEventOnHost(tagged, camLabel);
  }

  _processVisionEventOnHost(ev, camLabel) {
    if (ev.kind === 'gesture') {
      this.audio.playGestureTrigger();
    } else if (ev.kind === 'ball_out') {
      this.audio.playOutFault();
    }

    const needsConfirm =
      this.actionMode === 'confirm' ||
      (this.borderlineConfirm && ev.isBorderline && ev.kind !== 'gesture');

    if (needsConfirm) {
      const badge =
        ev.isBorderline && this.actionMode !== 'confirm'
          ? `${camLabel ? camLabel + ' · ' : ''}壓線／低信心確認`
          : camLabel;
      this._showConfirmBar(ev, badge);
    } else {
      this._applyVisionEvent(ev, true);
    }
  }

  _applyVisionEvent(ev, showUndoToast) {
    const source = ev.kind === 'gesture' ? 'gesture' : 'vision';

    if (ev.action === 'undo') {
      const res = this.engine.undo({ source });
      if (res.undone && showUndoToast) {
        this._showToast('手勢已復原上一步', false);
      }
      return;
    }

    if (ev.action === 'left_score' || ev.action === 'right_score') {
      const side = ev.action === 'left_score' ? 'left' : 'right';
      const res = this.engine.awardRallyToSide(side, {
        reason: ev.reason,
        source,
      });
      if (res.changed && showUndoToast) {
        this._showToast(`${ev.reason} → ${res.snapshot.callout}`, true);
      }
    }
  }

  _recordSnapshot(ev, cameraSource) {
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    this.snapshots.unshift({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      dataUrl: ev.snapshotDataUrl,
      title: ev.reason || '落點判定',
      meta: `${cameraSource} · ${time}`,
      detail: ev.detail || '',
    });
    if (this.snapshots.length > 10) this.snapshots.length = 10;
    this._renderSnapshots();
  }

  _renderSnapshots() {
    this.el.snapshotStrip.hidden = this.snapshots.length === 0;
    if (this.snapshots.length === 0) {
      this.el.snapshotList.innerHTML = '';
      return;
    }
    this.el.snapshotList.innerHTML = this.snapshots
      .map(
        (s, idx) => `
        <button class="snapshot-card" type="button" data-snap-idx="${idx}">
          <img src="${s.dataUrl}" alt="${this._escapeHtml(s.title)}" />
          <span class="snapshot-card-title">${this._escapeHtml(s.title)}</span>
          <span class="snapshot-card-meta">${this._escapeHtml(s.meta)}</span>
        </button>`
      )
      .join('');

    for (const card of this.el.snapshotList.querySelectorAll('[data-snap-idx]')) {
      card.addEventListener('click', () => {
        const s = this.snapshots[Number(card.dataset.snapIdx)];
        if (!s) return;
        this.el.snapshotModalTitle.textContent = s.title;
        this.el.snapshotModalImg.src = s.dataUrl;
        this.el.snapshotModalMeta.textContent = `${s.meta}${s.detail ? ` — ${s.detail}` : ''}`;
        this.el.snapshotModal.hidden = false;
      });
    }
  }

  _showConfirmBar(ev, camLabel = null) {
    const snap = this.engine.getSnapshot();
    this.pendingConfirmEvent = ev;
    this.el.confirmBadge.textContent = camLabel || (ev.kind === 'gesture' ? '舉手手勢' : '球路落點');

    if (ev.action === 'undo') {
      this.el.confirmText.textContent = '偵測到正上方手勢 → 復原上一步？';
    } else {
      const side = ev.action === 'left_score' ? 'left' : 'right';
      const teamName = snap.teams[snap.sides[side]].name;
      this.el.confirmText.textContent = `${ev.reason} → ${teamName} 贏得此球？`;
    }

    this.el.confirmBar.hidden = false;
    clearTimeout(this.confirmTimeout);
    this.confirmTimeout = setTimeout(() => this._clearConfirmBar(), 9000);
  }

  _clearConfirmBar() {
    this.pendingConfirmEvent = null;
    this.el.confirmBar.hidden = true;
    clearTimeout(this.confirmTimeout);
  }

  _showToast(message, canUndo = true) {
    this.el.undoToastText.textContent = message;
    this.el.btnToastUndo.hidden = !canUndo;
    this.el.undoToast.hidden = false;
    clearTimeout(this.toastTimeout);
    this.toastTimeout = setTimeout(() => this._hideToast(), 5200);
  }

  _hideToast() {
    this.el.undoToast.hidden = true;
    clearTimeout(this.toastTimeout);
  }

  /* ========================================================================
     Source Switching: Simulator / Live Camera / Uploaded Video
     ======================================================================== */
  _setSourceMode(mode) {
    if (this.sourceMode === 'camera' && mode !== 'camera') {
      this._stopCamera();
    }
    if (this.sourceMode === 'video' && mode !== 'video') {
      this.el.sourceVideo.pause();
    }

    this.sourceMode = mode;
    for (const tab of this.el.sourceTabs) {
      const isActive = tab.dataset.source === mode;
      tab.classList.toggle('active', isActive);
      tab.setAttribute('aria-selected', String(isActive));
    }

    this.el.toolbarSim.hidden = mode !== 'sim';
    this.el.toolbarCamera.hidden = mode !== 'camera';
    this.el.toolbarVideo.hidden = mode !== 'video';

    this.vision.resetTrackingState();
    this.vision.resetBackgroundModel();

    if (mode === 'sim') {
      this.el.sourceVideo.hidden = true;
      this.el.simCanvas.hidden = false;
      this.el.stagePlaceholder.hidden = true;
      this._syncStageAspectRatio(this.el.simCanvas.width, this.el.simCanvas.height);
    } else if (mode === 'camera') {
      this.el.simCanvas.hidden = true;
      this.el.sourceVideo.hidden = false;
      this.el.sourceVideo.src = '';
      if (!this.cameraStream) {
        this.el.placeholderText.textContent = '請點擊「啟動攝影機」並允許瀏覽器存取鏡頭（建議橫放手機＋超廣角鏡頭拍全場）';
        this.el.btnPlaceholderAction.textContent = '啟動攝影機';
        this.el.stagePlaceholder.hidden = false;
      }
    } else if (mode === 'video') {
      this.el.simCanvas.hidden = true;
      this.el.sourceVideo.hidden = false;
      if (!this.videoObjectUrl) {
        this.el.placeholderText.textContent = '上傳一段匹克球比賽影片（MP4 / WebM），即可即時分析球路與手勢';
        this.el.btnPlaceholderAction.textContent = '選擇影片檔案';
        this.el.stagePlaceholder.hidden = false;
      } else {
        this.el.sourceVideo.srcObject = null;
        this.el.sourceVideo.src = this.videoObjectUrl;
        this.el.stagePlaceholder.hidden = true;
        if (this.el.sourceVideo.videoWidth > 0) {
          this._syncStageAspectRatio(this.el.sourceVideo.videoWidth, this.el.sourceVideo.videoHeight);
        }
      }
    }
  }

  _syncStageAspectRatio(width, height) {
    if (!width || !height) return;
    const ar = Math.max(0.45, Math.min(2.6, width / height));
    this.el.viewportStageShell.style.setProperty('--stage-ar', `${width} / ${height}`);
    this.el.viewportStageShell.style.setProperty('--stage-ar-num', ar.toFixed(4));

    // Keep overlayCanvas crisp & aspect-matched so handles and circles are never stretched
    const maxDim = 960;
    const nextW = ar >= 1 ? maxDim : Math.round(maxDim * ar);
    const nextH = ar >= 1 ? Math.round(maxDim / ar) : maxDim;
    if (this.el.overlayCanvas.width !== nextW || this.el.overlayCanvas.height !== nextH) {
      this.el.overlayCanvas.width = nextW;
      this.el.overlayCanvas.height = nextH;
    }
  }

  async _startCamera({ deviceId = null } = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.el.cameraStatusText.textContent = '此瀏覽器不支援攝影機 API（需使用 HTTPS 開啟）';
      this.el.placeholderText.textContent = '此裝置或瀏覽器無法呼叫攝影機，請確認透過 HTTPS 網址開啟。';
      return;
    }

    this._stopCamera();
    this.el.cameraStatusText.textContent = '正在請求攝影機權限...';

    const isLandscape = window.innerWidth >= window.innerHeight;
    const videoConstraints = {
      width: { ideal: isLandscape ? 1920 : 1280 },
      height: { ideal: isLandscape ? 1080 : 720 },
      frameRate: { ideal: 30 },
    };
    if (isLandscape) {
      videoConstraints.aspectRatio = { ideal: 16 / 9 };
    }

    if (deviceId) {
      videoConstraints.deviceId = { exact: deviceId };
    } else {
      videoConstraints.facingMode = { ideal: this.facingMode };
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraints });
      this.cameraStream = stream;
      const vid = this.el.sourceVideo;
      vid.src = '';
      vid.srcObject = stream;
      vid.muted = true;
      vid.setAttribute('playsinline', '');
      vid.setAttribute('webkit-playsinline', '');
      await vid.play();

      if (vid.videoWidth > 0 && vid.videoHeight > 0) {
        this._syncStageAspectRatio(vid.videoWidth, vid.videoHeight);
      }

      const track = stream.getVideoTracks()[0];
      const settings = track?.getSettings?.() || {};
      if (settings.deviceId) {
        this.selectedCameraDeviceId = settings.deviceId;
      }

      this.el.stagePlaceholder.hidden = true;
      this.el.btnCameraToggle.textContent = '停止攝影機';
      const camLabel = this.facingMode === 'environment' ? '後置鏡頭' : '前置鏡頭';
      this.el.btnFlipCamera.textContent = `切換前後鏡頭（目前：${camLabel}）`;
      this.el.cameraStatusText.textContent = `即時串流中（${vid.videoWidth}×${vid.videoHeight} · ${camLabel}）`;

      this._inspectCameraCapabilities(track);
      this._populateCameraLenses(settings.deviceId || null);

      this.vision.resetTrackingState();
      this.vision.resetBackgroundModel();
    } catch (err) {
      this.el.cameraStatusText.textContent = `無法啟動相機：${err.message || err.name}`;
      this.el.placeholderText.textContent = `相機啟動失敗（${err.name || '權限不足'}），請確認已允許網站使用攝影機。`;
      this.el.stagePlaceholder.hidden = false;
    }
  }

  _inspectCameraCapabilities(track) {
    this.cameraZoomRange = null;
    this.el.zoomControlWrap.hidden = true;
    if (!track || typeof track.getCapabilities !== 'function') {
      this._updateUltraWideButtons();
      return;
    }

    try {
      const caps = track.getCapabilities();
      if (caps.zoom && typeof caps.zoom.min === 'number' && caps.zoom.max > caps.zoom.min) {
        const minZ = Number(caps.zoom.min.toFixed(2));
        const maxZ = Number(Math.min(3.0, caps.zoom.max).toFixed(2));
        const stepZ = caps.zoom.step ? Math.max(0.05, caps.zoom.step) : 0.1;
        this.cameraZoomRange = { min: minZ, max: maxZ, step: stepZ };

        this.el.sliderCamZoom.min = String(minZ);
        this.el.sliderCamZoom.max = String(maxZ);
        this.el.sliderCamZoom.step = String(stepZ);

        // Automatically open at widest available angle (e.g. 0.5x Ultra-Wide!)
        const startZoom = minZ < 1 ? minZ : Math.min(1, maxZ);
        this.el.sliderCamZoom.value = String(startZoom);
        this.el.valCamZoom.textContent = `${startZoom.toFixed(1)}×`;
        this.el.zoomControlWrap.hidden = false;

        if (minZ < 1) {
          this._applyCameraZoom(minZ);
        }
      }
    } catch {
      // Ignore unsupported capability reads
    }
    this._updateUltraWideButtons();
  }

  async _applyCameraZoom(zoomVal) {
    const track = this.cameraStream?.getVideoTracks?.()[0];
    if (!track || !this.cameraZoomRange) return;
    const clamped = Math.max(this.cameraZoomRange.min, Math.min(this.cameraZoomRange.max, zoomVal));
    this.el.sliderCamZoom.value = String(clamped);
    this.el.valCamZoom.textContent = `${clamped.toFixed(1)}×`;
    try {
      await track.applyConstraints({ advanced: [{ zoom: clamped }] });
    } catch {
      try {
        await track.applyConstraints({ zoom: clamped });
      } catch {
        // Ignore if device refuses dynamic zoom update
      }
    }
  }

  async _populateCameraLenses(activeDeviceId = null) {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');
      this.ultraWideDeviceId = null;

      if (cams.length <= 1) {
        this.el.selectCameraLens.hidden = true;
        this._updateUltraWideButtons();
        return;
      }

      this.el.selectCameraLens.innerHTML = cams
        .map((cam, idx) => {
          const rawLabel = cam.label || `鏡頭 ${idx + 1}`;
          const isUltraWide = /ultra\s*wide|0\.5x|超廣角/i.test(rawLabel) && !/front|前置/i.test(rawLabel);
          if (isUltraWide && !this.ultraWideDeviceId) {
            this.ultraWideDeviceId = cam.deviceId;
          }
          const prefix = isUltraWide ? '🔭 ' : '';
          const selected = cam.deviceId === activeDeviceId ? 'selected' : '';
          return `<option value="${this._escapeHtml(cam.deviceId)}" ${selected}>${prefix}${this._escapeHtml(rawLabel)}</option>`;
        })
        .join('');

      this.el.selectCameraLens.hidden = false;
      this._updateUltraWideButtons();
    } catch {
      // Ignore enumerateDevices errors
    }
  }

  _updateUltraWideButtons() {
    const hasOpticalWide = Boolean(this.cameraZoomRange && this.cameraZoomRange.min < 1);
    const hasUltraWideLens = Boolean(this.ultraWideDeviceId);
    const show = Boolean(this.cameraStream && (hasOpticalWide || hasUltraWideLens));

    this.el.btnUltraWide.hidden = !show;
    this.el.btnHudUltraWide.hidden = !show;
    if (show) {
      const zoomTag = hasOpticalWide ? ` (${this.cameraZoomRange.min}×)` : '';
      this.el.btnUltraWide.textContent = `🔭 超廣角${zoomTag}`;
      this.el.btnHudUltraWide.textContent = `🔭 超廣角${zoomTag}`;
    }
  }

  async _activateUltraWide() {
    if (this.ultraWideDeviceId && this.selectedCameraDeviceId !== this.ultraWideDeviceId) {
      this.selectedCameraDeviceId = this.ultraWideDeviceId;
      this.el.selectCameraLens.value = this.ultraWideDeviceId;
      await this._startCamera({ deviceId: this.ultraWideDeviceId });
      this._showToast('已切換至實體超廣角鏡頭！', false);
      return;
    }
    if (this.cameraZoomRange && this.cameraZoomRange.min < 1) {
      await this._applyCameraZoom(this.cameraZoomRange.min);
      this._showToast(`已切換至最廣視角（${this.cameraZoomRange.min}×）`, false);
    }
  }

  _stopCamera() {
    if (this.cameraStream) {
      for (const track of this.cameraStream.getTracks()) track.stop();
      this.cameraStream = null;
    }
    if (this.el.sourceVideo.srcObject) {
      this.el.sourceVideo.srcObject = null;
    }
    this.cameraZoomRange = null;
    this.el.zoomControlWrap.hidden = true;
    this._updateUltraWideButtons();
    this.el.btnCameraToggle.textContent = '啟動攝影機';
    this.el.cameraStatusText.textContent = '已停止攝影機';
    if (this.sourceMode === 'camera') {
      this.el.stagePlaceholder.hidden = false;
    }
  }

  async _flipCamera() {
    this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
    this.selectedCameraDeviceId = null;
    const label = this.facingMode === 'environment' ? '後置' : '前置';
    this.el.btnFlipCamera.textContent = `切換前後鏡頭（${label}）`;
    if (this.cameraStream) {
      await this._startCamera();
    }
  }

  _loadVideoFile(file) {
    if (this.videoObjectUrl) URL.revokeObjectURL(this.videoObjectUrl);
    this.videoObjectUrl = URL.createObjectURL(file);
    const vid = this.el.sourceVideo;
    vid.srcObject = null;
    vid.src = this.videoObjectUrl;
    vid.loop = true;
    vid.muted = true;
    vid.setAttribute('playsinline', '');
    vid.setAttribute('webkit-playsinline', '');

    vid.onloadedmetadata = () => {
      this._syncStageAspectRatio(vid.videoWidth, vid.videoHeight);
      this.el.stagePlaceholder.hidden = true;
      this.el.btnVideoPlayPause.disabled = false;
      this.el.btnVideoRestart.disabled = false;
      this.el.btnVideoPlayPause.textContent = '暫停';
      this.el.videoStatusText.textContent = `${file.name} (${vid.videoWidth}×${vid.videoHeight})`;
      this.vision.resetTrackingState();
      this.vision.resetBackgroundModel();
      vid.play().catch(() => {});
    };
  }

  _recalibrateBackground() {
    this.vision.resetBackgroundModel();
    this._showToast('已重新擷取手勢感應區背景模型', false);
  }

  /* ========================================================================
     Wide Landscape Theater Vision Mode & Orientation Synchronization
     ======================================================================== */
  _isMobileLandscape() {
    return window.innerWidth > window.innerHeight && window.innerHeight <= 540;
  }

  _enterTheaterMode(fromAutoLandscape = false) {
    this.theaterMode = true;
    this.theaterAutoEntered = fromAutoLandscape;
    this.el.viewportStageShell.classList.add('is-theater');
    this.el.theaterHud.hidden = false;
    this.el.btnTheaterMode.classList.add('active');
    this.el.btnTheaterMode.textContent = '✕ 退出寬屏';
    document.body.style.overflow = 'hidden';

    if (!fromAutoLandscape) {
      const shell = this.el.viewportStageShell;
      if (shell.requestFullscreen) {
        shell.requestFullscreen().catch(() => {});
      }
      if (screen.orientation?.lock) {
        screen.orientation.lock('landscape').catch(() => {});
      }
    }
  }

  _exitTheaterMode(manualExit = false) {
    this.theaterMode = false;
    this.theaterAutoEntered = false;
    if (manualExit && this._isMobileLandscape()) {
      this.landscapeDismissed = true;
    }
    this.el.viewportStageShell.classList.remove('is-theater');
    this.el.theaterHud.hidden = true;
    this.el.btnTheaterMode.classList.remove('active');
    this.el.btnTheaterMode.textContent = '⛶ 寬屏全螢幕';
    document.body.style.overflow = '';

    if (document.fullscreenElement === this.el.viewportStageShell && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    if (screen.orientation?.unlock) {
      try {
        screen.orientation.unlock();
      } catch {}
    }
  }

  _handleViewportOrientationChange() {
    const isMobileLand = this._isMobileLandscape();

    if (!isMobileLand) {
      // Returned to portrait or tall desktop viewport
      this.landscapeDismissed = false;
      if (this.theaterMode && this.theaterAutoEntered) {
        this._exitTheaterMode(false);
      }
    } else if (
      this.autoLandscape &&
      !this.landscapeDismissed &&
      !this.theaterMode &&
      this.el.ledOverlay.hidden &&
      this.el.multiCamModal.hidden &&
      this.el.snapshotModal.hidden
    ) {
      this._enterTheaterMode(true);
    }

    // If camera is streaming and screen rotated between landscape/portrait, re-request matching wide stream
    if (this.cameraStream && this.el.sourceVideo.videoWidth > 0 && this.el.sourceVideo.videoHeight > 0) {
      const screenLand = window.innerWidth > window.innerHeight;
      const videoLand = this.el.sourceVideo.videoWidth > this.el.sourceVideo.videoHeight;
      if (screenLand !== videoLand) {
        clearTimeout(this._orientReloadTimer);
        this._orientReloadTimer = setTimeout(() => {
          if (this.cameraStream) {
            this._startCamera({ deviceId: this.selectedCameraDeviceId });
          }
        }, 380);
      }
    }
  }

  /* ========================================================================
     Screen Wake Lock API & High-Contrast LED Mode
     ======================================================================== */
  async _toggleWakeLock() {
    if (!('wakeLock' in navigator)) {
      this._showToast('此瀏覽器不支援 Screen Wake Lock API，請於手機系統保持螢幕常亮', false);
      return;
    }

    if (this.wakeLockDesired) {
      this.wakeLockDesired = false;
      await this._releaseWakeLock();
    } else {
      this.wakeLockDesired = true;
      await this._acquireWakeLock();
    }
  }

  async _acquireWakeLock() {
    try {
      this.wakeLockSentinel = await navigator.wakeLock.request('screen');
      this.el.btnWakeLock.classList.add('active');
      this.wakeLockSentinel.addEventListener('release', () => {
        if (!this.wakeLockDesired) {
          this.el.btnWakeLock.classList.remove('active');
        }
      });
    } catch {
      this.wakeLockDesired = false;
      this.el.btnWakeLock.classList.remove('active');
      this._showToast('無法啟用螢幕常亮（省電模式可能限制 Wake Lock）', false);
    }
  }

  async _releaseWakeLock() {
    if (this.wakeLockSentinel) {
      try {
        await this.wakeLockSentinel.release();
      } catch {}
      this.wakeLockSentinel = null;
    }
    this.el.btnWakeLock.classList.remove('active');
  }

  _enterLedMode() {
    this.el.ledOverlay.hidden = false;
    document.body.style.overflow = 'hidden';
    const el = this.el.ledOverlay;
    if (el.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    }
  }

  _exitLedMode() {
    this.el.ledOverlay.hidden = true;
    document.body.style.overflow = '';
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  }

  /* ========================================================================
     Main 60fps Animation & Vision Loop
     ======================================================================== */
  _startLoop() {
    const tick = (nowMs) => {
      let frameSource = null;

      if (this.sourceMode === 'sim') {
        const simCanvas = this.simulator.step(nowMs);
        this.simDisplayCtx.drawImage(simCanvas, 0, 0, this.el.simCanvas.width, this.el.simCanvas.height);
        frameSource = simCanvas;
      } else if (this.sourceMode === 'camera' && this.cameraStream) {
        if (this.el.sourceVideo.readyState >= 2) {
          frameSource = this.el.sourceVideo;
        }
      } else if (this.sourceMode === 'video' && this.videoObjectUrl) {
        if (this.el.sourceVideo.readyState >= 2 && !this.el.sourceVideo.paused) {
          frameSource = this.el.sourceVideo;
        }
      }

      if (frameSource) {
        this.vision.processFrame(frameSource, nowMs);
      }

      const snap =
        (this.sync.role === 'left_half' || this.sync.role === 'right_half') && this.lastRemoteSnap
          ? this.lastRemoteSnap
          : this.engine.getSnapshot();
      const leftTeam = snap.teams[snap.sides.left];
      const rightTeam = snap.teams[snap.sides.right];
      const servingCourtSide = snap.sides.left === snap.servingTeam ? 'left' : 'right';

      this.vision.renderOverlay(
        this.overlayCtx,
        this.el.overlayCanvas.width,
        this.el.overlayCanvas.height,
        {
          leftTeamName: leftTeam.name,
          rightTeamName: rightTeam.name,
          leftColor: leftTeam.color,
          rightColor: rightTeam.color,
          calibrationLocked: this.calibrationLocked,
          editInnerLines: this.editInnerLines,
          activeHandle: this.activeDragHandle,
          eyedropperMode: this.eyedropperMode,
          showServiceHighlight: this.showServiceHighlight,
          servingCourtSide,
          serviceParity: snap.serviceCourt?.parity || 'even',
          matchEnded: Boolean(snap.winner),
        }
      );

      this.el.telemetryFps.textContent = `${this.vision.stats.fps} FPS`;
      if (this.vision.stats.ballDetected) {
        const stageLabel = this.vision.stats.trackingStage === 'roi_hires' ? 'HD-ROI 鎖定' : '粗搜鎖定';
        this.el.telemetryBall.textContent = `${stageLabel} (${this.vision.stats.ballPixels}px)`;
      } else {
        this.el.telemetryBall.textContent = '球體：搜尋中';
      }
      this.el.telemetryBall.classList.toggle('detected', this.vision.stats.ballDetected);
      this.el.telemetryLastEvent.textContent = this.vision.stats.lastEventText;

      requestAnimationFrame(tick);
    };

    requestAnimationFrame(tick);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.pickleVision = new PickleVisionApp();
});
