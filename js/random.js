// ============================================
// B-SIDE Radio - Shuffle (modalità di default)
// ============================================
//
// La radio è SEMPRE in shuffle: al caricamento carica una prima puntata/sezione
// casuale (in pausa) e da lì scorre in continuazione. Le frecce di transport
// navigano lo shuffle: avanti = nuova puntata+sezione casuale, indietro =
// cronologia (o restart della sezione corrente quando si è all'inizio).
//
// Dependency injection: audio.js espone setShuffleNavigator() e le frecce
// prev/next gli deferiscono. initAudioEvents() (in audio.js) DEVE girare prima
// di initRandom(): i listener 'ended'/'error' qui sotto si registrano dopo
// quelli del motore audio e dipendono da quell'ordine.
//
// Due modalità di ascolto (selezionabili dal pulsante nella barra in basso):
//   'section' — pick casuale di data + sezione (un quarto): al confine della
//               sezione la radio salta a un nuovo pick, con crossfade.
//   'episode' — pick casuale della sola data: la puntata viene ascoltata
//               integralmente e il crossfade è disattivato (taglio netto solo
//               a fine puntata). In questa modalità `currentPart` è null.
//
// Crossfade (solo in modalità 'section'): con un solo elemento <audio> condiviso
// da tutti i moduli, la dissolvenza tra un quarto e il successivo è "attraverso
// il silenzio": si abbassa il volume verso lo 0 avvicinandosi al confine del
// quarto, si salta alla nuova puntata/sezione e la si fa risalire al volume
// dell'utente quando parte. Il target del fade-in è il volume impostato
// dall'utente, catturato all'inizio del fade-out (o al momento del salto, per
// next/prev manuali).

import { Engine } from './engine.js';
import { RANDOM_RANGE_START, RANDOM_RANGE_END, CROSSFADE_DURATION } from './config.js';
import { formatDate } from './utils.js';
import { elements, updateActiveSegment } from './ui.js';
import { updatePlayer, setShuffleNavigator, isUnavailableError } from './audio.js';
import { updateMediaSession } from './mediasession.js';
import { showToast } from './toast.js';

const MAX_CONSECUTIVE_ERRORS = 5;   // stop the radio after this many unavailable episodes in a row
const MAX_HISTORY = 50;             // cap the back-navigation history

// Listening modes
export const MODE_SECTION = 'section';   // random date + random quarter (crossfaded)
export const MODE_EPISODE = 'episode';   // random date only, whole episode, no crossfade

// Own storage key: localStorage is shared with bside-player (same origin), so
// the radio namespaces its own settings.
const MODE_KEY = 'bsideradio-mode';

// Shuffle state (module-local, no cross-module coupling)
let mode = loadMode();
let currentPart = null;   // 1..4: the quarter currently playing (null = whole episode)
let shuffleDate = null;   // date the shuffle last selected
let pendingMetaHandler = null;
let advancing = false;    // a jump's source is loading; gates auto-advance re-entry
let errorStreak = 0;

// Back-navigation history of {date, part} entries
let history = [];
let historyIndex = -1;

// Crossfade state
let fadeTimer = null;      // interval handle for the running volume ramp
let fadeTarget = 1;        // volume to fade back up to (the user's level)
let fadingOut = false;     // a boundary fade-out is in progress
let pendingFadeIn = false; // the next 'playing' event should fade the volume in

const CROSSFADE_MS = CROSSFADE_DURATION * 1000;

/**
 * Reads the saved listening mode, defaulting to section shuffle.
 * @returns {string} - MODE_SECTION or MODE_EPISODE
 */
function loadMode() {
  try {
    return localStorage.getItem(MODE_KEY) === MODE_EPISODE ? MODE_EPISODE : MODE_SECTION;
  } catch (e) {
    return MODE_SECTION;
  }
}

/**
 * @returns {string} - the active listening mode
 */
export function getRadioMode() {
  return mode;
}

/**
 * Crossfades belong to section shuffle only: in whole-episode mode the audio
 * must never be ramped (transitions happen at the end of a full episode).
 * @returns {boolean}
 */
function fadesOn() {
  return CROSSFADE_MS > 0 && mode === MODE_SECTION;
}

/**
 * Cancels any volume ramp currently in flight.
 */
function cancelFade() {
  if (fadeTimer) {
    clearInterval(fadeTimer);
    fadeTimer = null;
  }
}

/**
 * True when no fade is running or pending, i.e. Engine.audio.volume currently
 * reflects the user's chosen level. fadeTarget must only be (re)captured while
 * settled — reading a mid-ramp volume during rapid transitions would drag the
 * target toward 0 and eventually mute the radio.
 * @returns {boolean}
 */
function settled() {
  return !fadeTimer && !pendingFadeIn;
}

/**
 * Ramps Engine.audio.volume from its current value to `to` over `durationMs`.
 * @param {number} to - target volume (0..1)
 * @param {number} durationMs - ramp duration in milliseconds
 * @param {Function} [onDone] - optional callback once the ramp completes
 */
function rampVolume(to, durationMs, onDone) {
  cancelFade();
  const audio = Engine.audio;
  const from = audio.volume;
  if (durationMs <= 0) {
    audio.volume = to;
    if (onDone) onDone();
    return;
  }
  const t0 = performance.now();
  fadeTimer = setInterval(function() {
    const p = Math.min(1, (performance.now() - t0) / durationMs);
    audio.volume = from + (to - from) * p;
    if (p >= 1) {
      cancelFade();
      if (onDone) onDone();
    }
  }, 50);
}

/**
 * Picks a random weekday (Mon-Fri) within the configured date range
 * @returns {string} - Date in YYYY-MM-DD format
 */
function pickRandomWeekday() {
  const dayMs = 24 * 60 * 60 * 1000;
  // Date-only strings parse as UTC midnight, so day math stays timezone-safe
  const startMs = Date.parse(RANDOM_RANGE_START);
  const endMs = Date.parse(RANDOM_RANGE_END);
  const candidates = [];

  for (let t = startMs; t <= endMs; t += dayMs) {
    const d = new Date(t);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      candidates.push(d.toISOString().split('T')[0]);
    }
  }

  return candidates[Math.floor(Math.random() * candidates.length)];
}

/**
 * Picks the next random target, honouring the active mode: a (date, part) pair
 * in section mode, or just a date (part = null, whole episode) in episode mode.
 * Always differs from what is playing now.
 * @returns {{date: string, part: (number|null)}}
 */
function pickNext() {
  if (mode === MODE_EPISODE) {
    let date;
    do {
      date = pickRandomWeekday();
    } while (date === shuffleDate);
    return { date, part: null };
  }

  let date, part;
  do {
    date = pickRandomWeekday();
    part = Math.floor(Math.random() * 4) + 1;
  } while (date === shuffleDate && part === currentPart);
  return { date, part };
}

/**
 * Registers a one-shot loadedmetadata handler that seeks to the given part.
 * The seek target depends on the episode duration, known only once metadata
 * loads; the existing canplay handler then performs the actual seek + play.
 * Also clears the `advancing` gate once the new source is ready.
 * @param {number|null} part - Quarter of the show (1..4), or null to start at
 *                             the top of the episode (whole-episode mode)
 */
function seekToPartOnMeta(part) {
  if (pendingMetaHandler) {
    Engine.audio.removeEventListener('loadedmetadata', pendingMetaHandler);
    pendingMetaHandler = null;
  }

  pendingMetaHandler = function onMeta() {
    Engine.audio.removeEventListener('loadedmetadata', onMeta);
    pendingMetaHandler = null;
    // Episode mode starts from 0 (this also overrides any stored resume
    // position that updatePlayer() may have loaded for this date).
    const target = part === null ? 0 : ((part - 1) / 4) * Engine.audio.duration;
    Engine.position.current = target;
    updateActiveSegment(target, Engine.audio.duration);
    advancing = false;
  };

  Engine.audio.addEventListener('loadedmetadata', pendingMetaHandler);
}

/**
 * Loads a specific episode and seeks playback to the given quarter (or to the
 * start of the episode when `part` is null).
 * @param {string} date - Date in YYYY-MM-DD format
 * @param {number|null} part - Quarter of the show (1..4), or null for the whole episode
 * @param {boolean} autoplay - whether to start playing once the source is ready
 */
function playRandom(date, part, autoplay) {
  advancing = true;
  currentPart = part;
  shuffleDate = date;

  elements.datePicker.value = date;
  updatePlayer();          // loads the new source (paused, intent reset)
  updateMediaSession();

  seekToPartOnMeta(part);

  // updatePlayer() clears the intent; re-arm it only when we want to keep going.
  if (autoplay) {
    Engine.intent.shouldBePlaying = true;

    // Arm the crossfade-in: start the new source silent and ramp it up once it
    // begins playing (see onPlaying). Capture the user's volume only from a
    // fresh, settled state. NOT during a boundary jump: `fadingOut` means a
    // fade-out just ran the volume down to ~0, and the ramp's timer may have
    // already cleared (so settled() would wrongly read that ~0 as the target
    // and mute the radio). In that case fadeTarget was captured at fade-out
    // start and is still correct. Also skip while a fade-in is still pending.
    if (fadesOn()) {
      if (!fadingOut && settled()) fadeTarget = Engine.audio.volume;
      cancelFade();
      Engine.audio.volume = 0;
      pendingFadeIn = true;
    }
  }
  fadingOut = false;

  showToast(part === null
    ? 'Puntata del ' + formatDate(date)
    : 'Puntata del ' + formatDate(date) + ' · Parte ' + part);
}

/**
 * Jumps forward to a new random episode + part.
 * Used by the next arrow, auto-advance at section end, and error skip.
 * @param {boolean} autoplay - whether to start playing immediately
 */
function forwardRandom(autoplay) {
  const next = pickNext();

  // A forward move from a back position discards the abandoned tail
  if (historyIndex < history.length - 1) {
    history = history.slice(0, historyIndex + 1);
  }
  history.push(next);
  if (history.length > MAX_HISTORY) history.shift();
  historyIndex = history.length - 1;

  playRandom(next.date, next.part, autoplay);
}

/**
 * Restarts the current section from its beginning (in-place seek).
 * Leaves the play/pause state untouched.
 */
function restartCurrentSection() {
  const audio = Engine.audio;
  if (!audio.duration || shuffleDate === null) return;
  // Episode mode has no sections: restart the whole episode.
  const target = currentPart === null ? 0 : ((currentPart - 1) / 4) * audio.duration;
  Engine.position.current = target;
  audio.currentTime = target;
  updateActiveSegment(target, audio.duration);
}

/**
 * Goes back to the previous entry in history, or restarts the current
 * section from its beginning when already at the start of history.
 */
function goBack() {
  if (historyIndex > 0) {
    historyIndex--;
    const entry = history[historyIndex];
    playRandom(entry.date, entry.part, true);
  } else {
    restartCurrentSection();
  }
}

// --- Shuffle engine (audio event listeners) ---

/**
 * Drives auto-advance at the section boundary.
 * In episode mode `currentPart` is null: there is no boundary and no fade, and
 * the natural 'ended' event alone advances the radio.
 */
function onTimeUpdate() {
  // A jump's source is still loading: don't evaluate the boundary yet.
  if (advancing) return;

  const audio = Engine.audio;
  if (!audio.duration || currentPart === null) return;

  const boundary = (currentPart / 4) * audio.duration;

  // Fade the volume out as we approach the quarter boundary (all parts). For
  // parts 1-3 the jump happens right at the boundary; for part 4 the fade runs
  // in the tail and the natural 'ended' event drives the advance.
  if (fadesOn() && !fadingOut) {
    const fadeStart = boundary - CROSSFADE_DURATION;
    if (audio.currentTime >= fadeStart && audio.currentTime < boundary) {
      if (settled()) fadeTarget = audio.volume;
      fadingOut = true;
      const remainingMs = Math.max(50, (boundary - audio.currentTime) * 1000);
      rampVolume(0, remainingMs);
    }
  }

  // Parts 1-3 advance at their quarter boundary; part 4 is handled by 'ended'.
  if (currentPart < 4 && audio.currentTime >= boundary) {
    forwardRandom(true);
  }
}

/**
 * When an episode ends naturally, advance the shuffle. Covers part 4 (or a
 * missed boundary) in section mode and every transition in episode mode.
 * Gated on shuffleDate — not currentPart, which is null in episode mode.
 * Runs after audio.js's own 'ended' handler.
 */
function onEnded() {
  if (!advancing && shuffleDate !== null) {
    forwardRandom(true);
  }
}

/**
 * On an unavailable episode, move on to a new one after the "episode
 * unavailable" warning, capping consecutive failures. Mid-stream failures of
 * an episode that was already loading fine are NOT skipped: the engine's
 * recovery (network.js) resumes the same episode at the same position.
 */
function onError() {
  if (isUnavailableError()) {
    advancing = false;
    errorStreak++;
    if (errorStreak >= MAX_CONSECUTIVE_ERRORS) {
      Engine.intent.shouldBePlaying = false;
      // Undo any armed fade-in so the (now paused) element isn't left muted.
      cancelFade();
      pendingFadeIn = false;
      Engine.audio.volume = fadeTarget;
      showToast('Radio in pausa: troppe puntate non disponibili', 'error', 4000);
      errorStreak = 0;
      return;
    }
    setTimeout(function() { forwardRandom(true); }, 400);
  }
}

/**
 * Resets the failure counter once playback actually starts, and runs the
 * crossfade-in for a freshly-loaded quarter (armed in playRandom).
 */
function onPlaying() {
  errorStreak = 0;
  if (pendingFadeIn) {
    pendingFadeIn = false;
    rampVolume(fadeTarget, CROSSFADE_MS);
  }
}

/**
 * Switches the listening mode. Playback is never interrupted: the episode on
 * air simply starts (or stops) obeying section boundaries, and the next pick
 * follows the new mode.
 * @param {string} next - MODE_SECTION or MODE_EPISODE
 */
export function setRadioMode(next) {
  if (next !== MODE_SECTION && next !== MODE_EPISODE) return;
  if (next === mode) return;

  mode = next;
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch (e) {
    // Storage full or unavailable (e.g. private mode): keep the in-memory mode
  }

  const audio = Engine.audio;

  if (mode === MODE_EPISODE) {
    // Drop the boundary so the current episode runs to its end, and undo any
    // ramp in flight — otherwise a fade caught mid-flight would leave the
    // radio quiet with no further fade-in to restore it.
    currentPart = null;
    const wasFading = !!fadeTimer || pendingFadeIn;
    cancelFade();
    pendingFadeIn = false;
    fadingOut = false;
    if (wasFading) audio.volume = fadeTarget;
    showToast('Modalità: puntata intera');
  } else {
    // Resume section behaviour from wherever we are inside the current episode.
    currentPart = audio.duration
      ? Math.min(4, Math.floor((audio.currentTime / audio.duration) * 4) + 1)
      : 1;
    showToast('Modalità: sezioni casuali');
  }

  // History entries carry the shape of their mode: restart it from this pick.
  history = shuffleDate ? [{ date: shuffleDate, part: currentPart }] : [];
  historyIndex = history.length - 1;
}

/**
 * Initializes the shuffle engine: audio listeners + the transport navigator.
 * Does NOT pick an episode yet — call startRadio() once every module is ready.
 */
export function initRandom() {
  Engine.audio.addEventListener('timeupdate', onTimeUpdate);
  Engine.audio.addEventListener('ended', onEnded);
  Engine.audio.addEventListener('error', onError);
  Engine.audio.addEventListener('playing', onPlaying);

  // The transport arrows next to play always drive the shuffle.
  setShuffleNavigator({
    isActive: function() { return true; },
    next: function() { forwardRandom(true); },
    prev: goBack
  });
}

/**
 * Boots the radio: picks the first random episode + section and loads it
 * paused (ready to start on the first play). Call after all modules init.
 */
export function startRadio() {
  history = [];
  historyIndex = -1;
  errorStreak = 0;
  advancing = false;
  cancelFade();
  pendingFadeIn = false;
  fadingOut = false;
  fadeTarget = Engine.audio.volume;
  forwardRandom(false);
}
