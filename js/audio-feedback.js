/**
 * PickleVision Audio & Voice Feedback Module
 * - Synthesized referee tones via Web Audio API (zero external audio files)
 * - Traditional Chinese (zh-TW) score callouts via Web Speech API
 */

export class AudioFeedback {
  constructor() {
    this.ctx = null;
    this.soundEnabled = true;
    this.voiceEnabled = true;
    this.voiceRate = 1.05;
    this.preferredVoice = null;

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      const pickVoice = () => {
        const voices = window.speechSynthesis.getVoices() || [];
        this.preferredVoice =
          voices.find((v) => /zh[-_]TW/i.test(v.lang)) ||
          voices.find((v) => /zh[-_]HK/i.test(v.lang)) ||
          voices.find((v) => /^zh/i.test(v.lang)) ||
          null;
      };
      pickVoice();
      window.speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
    }
  }

  /**
   * Must be called inside a user interaction handler on iOS Safari to unlock audio.
   */
  unlock() {
    if (typeof window === 'undefined') return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  _tone(freq, startOffset, duration, { type = 'sine', gain = 0.16, endFreq = null } = {}) {
    if (!this.soundEnabled) return;
    this.unlock();
    if (!this.ctx) return;

    const now = this.ctx.currentTime + startOffset;
    const osc = this.ctx.createOscillator();
    const amp = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== null) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration);
    }

    amp.gain.setValueAtTime(0.0001, now);
    amp.gain.exponentialRampToValueAtTime(gain, now + 0.015);
    amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(amp);
    amp.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  playPoint() {
    this._tone(660, 0, 0.11, { type: 'triangle', gain: 0.18 });
    this._tone(880, 0.09, 0.16, { type: 'triangle', gain: 0.2 });
  }

  playSecondServer() {
    this._tone(520, 0, 0.12, { type: 'sine', gain: 0.16 });
    this._tone(520, 0.15, 0.12, { type: 'sine', gain: 0.16 });
  }

  playSideOut() {
    // Classic crisp referee double whistle chirp
    this._tone(1320, 0, 0.11, { type: 'sine', gain: 0.14, endFreq: 1480 });
    this._tone(1180, 0.14, 0.18, { type: 'sine', gain: 0.14, endFreq: 980 });
  }

  playOutFault() {
    this._tone(340, 0, 0.14, { type: 'sawtooth', gain: 0.12 });
    this._tone(250, 0.13, 0.2, { type: 'sawtooth', gain: 0.12 });
  }

  playGamePoint() {
    this._tone(784, 0, 0.1, { type: 'triangle', gain: 0.18 });
    this._tone(988, 0.1, 0.1, { type: 'triangle', gain: 0.18 });
    this._tone(1175, 0.2, 0.22, { type: 'triangle', gain: 0.2 });
  }

  playVictory() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, idx) => {
      this._tone(n, idx * 0.11, idx === notes.length - 1 ? 0.42 : 0.13, {
        type: 'triangle',
        gain: 0.2,
      });
    });
  }

  playGestureTrigger() {
    this._tone(920, 0, 0.09, { type: 'sine', gain: 0.15 });
    this._tone(1240, 0.08, 0.14, { type: 'sine', gain: 0.16 });
  }

  playUndo() {
    this._tone(620, 0, 0.09, { type: 'sine', gain: 0.14 });
    this._tone(440, 0.08, 0.14, { type: 'sine', gain: 0.14 });
  }

  playForEvent(event) {
    if (!event) return;
    switch (event.type) {
      case 'match_win':
        this.playVictory();
        break;
      case 'point':
        if (event.isGamePoint) {
          this.playGamePoint();
        } else {
          this.playPoint();
        }
        break;
      case 'second_server':
        this.playSecondServer();
        break;
      case 'side_out':
        this.playSideOut();
        break;
      case 'undo':
        this.playUndo();
        break;
      default:
        this._tone(700, 0, 0.08, { type: 'sine', gain: 0.1 });
        break;
    }
  }

  speak(text) {
    if (!this.voiceEnabled || !text) return;
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = this.preferredVoice?.lang || 'zh-TW';
      if (this.preferredVoice) {
        utter.voice = this.preferredVoice;
      }
      utter.rate = this.voiceRate;
      utter.pitch = 1.02;
      utter.volume = 1.0;
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore speech synthesis errors on restricted browsers
    }
  }
}
