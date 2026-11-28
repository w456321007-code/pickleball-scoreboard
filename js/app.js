/**
 * PickleVision Main Application Controller
 * Connects ScoringEngine, VisionEngine, CourtSimulator, AudioFeedback,
 * Camera/Video streams, Screen Wake Lock API, Pointer 4-corner calibration, and LED Mode.
 */

import { PickleballScoringEngine } from './scoring-engine.js';
import { AudioFeedback } from './audio-feedback.js';
import { VisionEngine } from './vision-engine.js';
import { CourtSimulator } from './simulator.js';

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

    this.audio = new AudioFeedback();
    this.audio.soundEnabled = this.prefs.soundEnabled !== false;
    this.audio.voiceEnabled = this.prefs.voiceEnabled !== false;

    this.vision = new VisionEngine({
      onVisionEvent: (ev) => this._handleVisionEvent(ev),
    });
    if (this.prefs.visionConfig) {
      this.vision.updateConfig(this.prefs.visionConfig);
    }
    if (this.prefs.courtQuad) {
      this.vision.courtQuad = this.prefs.courtQuad;
    }

    this.simulator = new CourtSimulator(640, 360);

    // App runtime state
    this.sourceMode = 'sim'; // 'sim' | 'camera' | 'video'
    this.actionMode = this.prefs.actionMode || 'auto'; // 'auto' | 'confirm'
    this.facingMode = 'environment'; // 'environment' | 'user'
    this.cameraStream = null;
    this.videoObjectUrl = null;
    this.calibrationLocked = false;
    this.eyedropperMode = false;
    this.activeDragHandle = null;
    this.pendingConfirmEvent = null;
    this.confirmTimeout = null;
    this.toastTimeout = null;

    // Screen Wake Lock API
    this.wakeLockSentinel = null;
    this.wakeLockDesired = false;

    this._cacheElements();
    this._bindEvents();
    this._syncControlsFromState();
    this._renderScoreboard(this.engine.getSnapshot());
    this._setSourceMode('sim');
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
        courtQuad: this.vision.courtQuad,
        visionConfig: {
          ballTrackingEnabled: this.vision.config.ballTrackingEnabled,
          gestureEnabled: this.vision.config.gestureEnabled,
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
      btnWakeLock: $('btnWakeLock'),
      btnVoiceToggle: $('btnVoiceToggle'),
      btnSoundToggle: $('btnSoundToggle'),
      btnLedMode: $('btnLedMode'),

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
      btnSwapSides: $('btnSwapSides'),
      btnSwitchServe: $('btnSwitchServe'),
      btnCycleServer: $('btnCycleServer'),
      btnUndo: $('btnUndo'),
      btnSpeakNow: $('btnSpeakNow'),
      btnResetMatch: $('btnResetMatch'),

      // Stage
      sourceTabs: Array.from(document.querySelectorAll('.seg-tab')),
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
      btnRecalBgCam: $('btnRecalBgCam'),
      cameraStatusText: $('cameraStatusText'),
      videoFileInput: $('videoFileInput'),
      btnVideoPlayPause: $('btnVideoPlayPause'),
      btnVideoRestart: $('btnVideoRestart'),
      videoStatusText: $('videoStatusText'),

      // Calibration bar
      btnEyedropper: $('btnEyedropper'),
      colorSwatch: $('colorSwatch'),
      btnLockQuad: $('btnLockQuad'),
      btnResetQuad: $('btnResetQuad'),
      btnRecalBg: $('btnRecalBg'),
      btnShowMask: $('btnShowMask'),

      // Vision settings
      btnActionAuto: $('btnActionAuto'),
      btnActionConfirm: $('btnActionConfirm'),
      chkBallTrack: $('chkBallTrack'),
      chkGesture: $('chkGesture'),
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
      chkWinByTwo: $('chkWinByTwo'),
      logCount: $('logCount'),
      eventLog: $('eventLog'),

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
    };

    this.overlayCtx = this.el.overlayCanvas.getContext('2d');
    this.simDisplayCtx = this.el.simCanvas.getContext('2d');
  }

  _bindEvents() {
    // Unlock iOS Web Audio on first touch/click
    const unlockOnce = () => {
      this.audio.unlock();
      window.removeEventListener('pointerdown', unlockOnce);
    };
    window.addEventListener('pointerdown', unlockOnce, { passive: true });

    // Subscribe to scoring engine updates
    this.engine.subscribe((snapshot, event) => {
      this._renderScoreboard(snapshot);
      if (event) {
        this.audio.playForEvent(event);
        if (event.speech && event.type !== 'rename' && event.type !== 'config') {
          this.audio.speak(event.speech);
        }
      }
      this._savePrefs();
    });

    // Topbar toggles
    this.el.btnWakeLock.addEventListener('click', () => this._toggleWakeLock());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.wakeLockDesired) {
        this._acquireWakeLock();
      }
    });

    this.el.btnVoiceToggle.addEventListener('click', () => {
      this.audio.voiceEnabled = !this.audio.voiceEnabled;
      this.el.btnVoiceToggle.classList.toggle('active', this.audio.voiceEnabled);
      if (this.audio.voiceEnabled) {
        this.audio.speak('語音報分已開啟');
      }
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

    // Editable team names (bind to whichever logical team is currently on left/right)
    this.el.leftTeamName.addEventListener('change', (e) => {
      this.engine.setTeamName(this.engine.getTeamOnSide('left'), e.target.value);
    });
    this.el.rightTeamName.addEventListener('change', (e) => {
      this.engine.setTeamName(this.engine.getTeamOnSide('right'), e.target.value);
    });

    // Quick center actions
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

    // Simulator scenario triggers
    for (const btn of this.el.simButtons) {
      btn.addEventListener('click', () => {
        const scenario = btn.dataset.sim;
        if (scenario === 'gesture_left') {
          this.simulator.triggerGestureScenario('left_score', this.vision.config.gestureHoldSec);
        } else if (scenario === 'gesture_right') {
          this.simulator.triggerGestureScenario('right_score', this.vision.config.gestureHoldSec);
        } else if (scenario === 'gesture_undo') {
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
      if (this.cameraStream) {
        this._stopCamera();
      } else {
        this._startCamera();
      }
    });
    this.el.btnFlipCamera.addEventListener('click', () => this._flipCamera());
    this.el.btnRecalBgCam.addEventListener('click', () => this._recalibrateBackground());
    this.el.btnPlaceholderAction.addEventListener('click', () => {
      if (this.sourceMode === 'camera') {
        this._startCamera();
      } else if (this.sourceMode === 'video') {
        this.el.videoFileInput.click();
      }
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

    // Calibration & Eyedropper buttons
    this.el.btnEyedropper.addEventListener('click', () => {
      this.eyedropperMode = !this.eyedropperMode;
      this.el.btnEyedropper.classList.toggle('active', this.eyedropperMode);
      this.el.overlayCanvas.classList.toggle('eyedropper-cursor', this.eyedropperMode);
    });
    this.el.btnLockQuad.addEventListener('click', () => {
      this.calibrationLocked = !this.calibrationLocked;
      this.el.btnLockQuad.classList.toggle('active', this.calibrationLocked);
      this.el.btnLockQuad.textContent = this.calibrationLocked ? '🔒 球場框已鎖定' : '🔓 拖曳校準球場 4 角';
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

    // Overlay Pointer Events (Touch + Mouse 4-corner dragging & Eyedropper)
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
    this.el.btnModeDoubles.addEventListener('click', () => this.engine.configure({ mode: 'doubles' }));
    this.el.btnModeSingles.addEventListener('click', () => this.engine.configure({ mode: 'singles' }));
    for (const btn of this.el.targetButtons) {
      btn.addEventListener('click', () => {
        this.engine.configure({ targetScore: Number(btn.dataset.target) });
      });
    }
    this.el.chkWinByTwo.addEventListener('change', (e) => {
      this.engine.configure({ winByTwo: e.target.checked });
    });

    // Keyboard shortcuts for desktop courtside convenience
    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'Escape' && !this.el.ledOverlay.hidden) {
        this._exitLedMode();
      } else if (e.key === 'z' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.engine.undo();
      }
    });
  }

  _bindOverlayPointerEvents() {
    const canvas = this.el.overlayCanvas;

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

      // Eyedropper mode: sample ball color at tapped pixel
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

      // Hit-test 4 draggable court corners (generous 38px touch radius)
      const q = this.vision.courtQuad;
      let nearest = null;
      let nearestDist = 38;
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
      this.vision.courtQuad[this.activeDragHandle] = { x, y };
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
    this.el.chkBallTrack.checked = cfg.ballTrackingEnabled;
    this.el.chkGesture.checked = cfg.gestureEnabled;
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

  _renderScoreboard(snap) {
    const leftId = snap.sides.left;
    const rightId = snap.sides.right;
    const leftTeam = snap.teams[leftId];
    const rightTeam = snap.teams[rightId];

    // Team colors follow the logical team even after swapSides!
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

    // Center telemetry
    this.el.ruleMetaLabel.textContent = `${snap.mode === 'doubles' ? '雙打' : '單打'} · ${snap.targetScore}分制 · ${snap.winByTwo ? '領先2分' : '先達標'}`;
    this.el.officialCallout.textContent = snap.callout;
    this.el.serviceCourtBadge.textContent = snap.serviceCourt.label;
    this.el.btnUndo.disabled = !snap.canUndo;
    this.el.btnCycleServer.hidden = snap.mode !== 'doubles';

    // Game point / Deuce / Winner banner
    let bannerText = '';
    let isWin = false;
    if (snap.winner) {
      bannerText = `🏆 ${snap.teams[snap.winner].name} 獲勝！`;
      isWin = true;
    } else if (snap.gamePoint.isGamePoint) {
      bannerText = `⚡ ${snap.gamePoint.label}`;
    } else if (snap.gamePoint.isDeuce) {
      bannerText = `🔥 ${snap.gamePoint.label}`;
    }

    this.el.matchStatusBanner.hidden = !bannerText;
    this.el.matchStatusBanner.textContent = bannerText;
    this.el.matchStatusBanner.classList.toggle('is-win', isWin);

    // Rules panel active pills
    this.el.btnModeDoubles.classList.toggle('active', snap.mode === 'doubles');
    this.el.btnModeSingles.classList.toggle('active', snap.mode === 'singles');
    this.el.chkWinByTwo.checked = snap.winByTwo;
    for (const btn of this.el.targetButtons) {
      btn.classList.toggle('active', Number(btn.dataset.target) === snap.targetScore);
    }

    // Event log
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

    // Sync High-Contrast LED Mode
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
    this.el.btnLedUndo.disabled = !snap.canUndo;
  }

  _escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /* ========================================================================
     Vision Event Handling (Auto Score vs Confirmation Bar)
     ======================================================================== */
  _handleVisionEvent(ev) {
    if (ev.kind === 'gesture') {
      this.audio.playGestureTrigger();
    } else if (ev.kind === 'ball_out') {
      this.audio.playOutFault();
    }

    if (this.actionMode === 'confirm') {
      this._showConfirmBar(ev);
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

  _showConfirmBar(ev) {
    const snap = this.engine.getSnapshot();
    this.pendingConfirmEvent = ev;
    this.el.confirmBadge.textContent = ev.kind === 'gesture' ? '舉手手勢' : '球路落點';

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
    } else if (mode === 'camera') {
      this.el.simCanvas.hidden = true;
      this.el.sourceVideo.hidden = false;
      this.el.sourceVideo.src = '';
      if (!this.cameraStream) {
        this.el.placeholderText.textContent = '請點擊「啟動攝影機」並允許瀏覽器存取鏡頭（支援前後切換）';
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
      }
    }
  }

  async _startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.el.cameraStatusText.textContent = '此瀏覽器不支援攝影機 API（需使用 HTTPS 開啟）';
      this.el.placeholderText.textContent = '此裝置或瀏覽器無法呼叫攝影機，請確認透過 HTTPS 網址開啟。';
      return;
    }

    this._stopCamera();
    this.el.cameraStatusText.textContent = '正在請求攝影機權限...';

    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: this.facingMode },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      },
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.cameraStream = stream;
      const vid = this.el.sourceVideo;
      vid.src = '';
      vid.srcObject = stream;
      vid.muted = true;
      vid.setAttribute('playsinline', '');
      vid.setAttribute('webkit-playsinline', '');
      await vid.play();

      this.el.stagePlaceholder.hidden = true;
      this.el.btnCameraToggle.textContent = '停止攝影機';
      const camLabel = this.facingMode === 'environment' ? '後置鏡頭' : '前置鏡頭';
      this.el.btnFlipCamera.textContent = `切換前後鏡頭（目前：${camLabel}）`;
      this.el.cameraStatusText.textContent = `即時串流中（${vid.videoWidth}×${vid.videoHeight} · ${camLabel}）`;
      this.vision.resetTrackingState();
      this.vision.resetBackgroundModel();
    } catch (err) {
      this.el.cameraStatusText.textContent = `無法啟動相機：${err.message || err.name}`;
      this.el.placeholderText.textContent = `相機啟動失敗（${err.name || '權限不足'}），請確認已允許網站使用攝影機。`;
      this.el.stagePlaceholder.hidden = false;
    }
  }

  _stopCamera() {
    if (this.cameraStream) {
      for (const track of this.cameraStream.getTracks()) {
        track.stop();
      }
      this.cameraStream = null;
    }
    if (this.el.sourceVideo.srcObject) {
      this.el.sourceVideo.srcObject = null;
    }
    this.el.btnCameraToggle.textContent = '啟動攝影機';
    this.el.cameraStatusText.textContent = '已停止攝影機';
    if (this.sourceMode === 'camera') {
      this.el.stagePlaceholder.hidden = false;
    }
  }

  async _flipCamera() {
    this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
    const label = this.facingMode === 'environment' ? '後置' : '前置';
    this.el.btnFlipCamera.textContent = `切換前後鏡頭（${label}）`;
    if (this.cameraStream) {
      await this._startCamera();
    }
  }

  _loadVideoFile(file) {
    if (this.videoObjectUrl) {
      URL.revokeObjectURL(this.videoObjectUrl);
    }
    this.videoObjectUrl = URL.createObjectURL(file);
    const vid = this.el.sourceVideo;
    vid.srcObject = null;
    vid.src = this.videoObjectUrl;
    vid.loop = true;
    vid.muted = true;
    vid.setAttribute('playsinline', '');
    vid.setAttribute('webkit-playsinline', '');

    vid.onloadedmetadata = () => {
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
      } catch {
        // ignore
      }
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

      // Render crisp overlay
      const snap = this.engine.getSnapshot();
      const leftTeam = snap.teams[snap.sides.left];
      const rightTeam = snap.teams[snap.sides.right];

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
          activeHandle: this.activeDragHandle,
          eyedropperMode: this.eyedropperMode,
        }
      );

      // Update lightweight telemetry badges
      this.el.telemetryFps.textContent = `${this.vision.stats.fps} FPS`;
      this.el.telemetryBall.textContent = this.vision.stats.ballDetected
        ? `球體：鎖定 (${this.vision.stats.ballPixels}px)`
        : '球體：搜尋中';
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
