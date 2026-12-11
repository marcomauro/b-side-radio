// ============================================
// B-SIDE - Network (Monitoraggio Rete e Recovery)
// ============================================

import { Engine, isPlaying } from './engine.js';
import { savePositionToStorage } from './storage.js';
import { elements } from './ui.js';

/**
 * Inizializza il monitoraggio della rete
 */
export function initNetworkMonitoring() {
  updateNetworkInfo();
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);

  if ('connection' in navigator) {
    navigator.connection.addEventListener('change', function() {
      const oldQ = Engine.network.quality;
      updateNetworkInfo();

      if (Engine.intent.shouldBePlaying && Engine.network.quality > oldQ) {
        Engine.recovery.attempt = Math.max(0, Engine.recovery.attempt - 2);
        clearRecoveryTimers();

        if (!isPlaying) {
          setTimeout(function() {
            if (Engine.intent.shouldBePlaying && !isPlaying) {
              executeRecovery();
            }
          }, 800);
        }
      }
    });
  }
}

/**
 * Aggiorna le informazioni sulla rete
 */
function updateNetworkInfo() {
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  Engine.network.isOnline = navigator.onLine;

  if (conn) {
    Engine.network.type = conn.effectiveType;
    Engine.network.downlink = conn.downlink;
    Engine.network.rtt = conn.rtt;
  }

  Engine.network.quality = calculateNetworkQuality();
}

/**
 * Calcola la qualità della rete (0-100)
 * @returns {number}
 */
function calculateNetworkQuality() {
  if (!navigator.onLine) return 0;

  const type = Engine.network.type;
  const downlink = Engine.network.downlink;
  const rtt = Engine.network.rtt;
  let quality = 100;

  if (type === 'slow-2g') quality = 10;
  else if (type === '2g') quality = 30;
  else if (type === '3g') quality = 60;
  else if (type === '4g') quality = 90;

  if (downlink !== null && downlink !== undefined) {
    if (downlink < 0.5) quality = Math.min(quality, 20);
    else if (downlink < 1) quality = Math.min(quality, 40);
    else if (downlink < 2) quality = Math.min(quality, 60);
  }

  if (rtt !== null && rtt !== undefined) {
    if (rtt > 500) quality = Math.min(quality, 30);
    else if (rtt > 300) quality = Math.min(quality, 50);
  }

  return quality;
}

/**
 * Handler per evento online
 */
function handleOnline() {
  Engine.network.isOnline = true;
  updateNetworkInfo();

  if (Engine.intent.shouldBePlaying && !isPlaying) {
    Engine.recovery.attempt = 0;
    clearRecoveryTimers();

    setTimeout(function() {
      if (Engine.intent.shouldBePlaying && !isPlaying) {
        executeRecovery();
      }
    }, 500);
  }
}

/**
 * Handler per evento offline
 */
function handleOffline() {
  Engine.network.isOnline = false;
  Engine.network.quality = 0;

  if (isPlaying || Engine.intent.shouldBePlaying) {
    Engine.intent.shouldBePlaying = true;
    Engine.position.current = Engine.audio.currentTime || Engine.position.current;
    savePositionToStorage(elements.datePicker.value);
  }
}

/**
 * Cancella i timer di recovery
 */
export function clearRecoveryTimers() {
  if (Engine.recovery.timer) {
    clearTimeout(Engine.recovery.timer);
    Engine.recovery.timer = null;
  }

  if (Engine.recovery.watchdog) {
    clearTimeout(Engine.recovery.watchdog);
    Engine.recovery.watchdog = null;
  }
}

/**
 * Calcola il delay per il prossimo tentativo di recovery
 * @returns {number} - Delay in ms
 */
function calculateRecoveryDelay() {
  const attempt = Engine.recovery.attempt;
  let baseDelay;

  if (attempt === 0) baseDelay = 500;
  else if (attempt < 3) baseDelay = 1000;
  else if (attempt < 6) baseDelay = 2000;
  else if (attempt < 10) baseDelay = 3000;
  else if (attempt < 15) baseDelay = 5000;
  else if (attempt < 25) baseDelay = 8000;
  else baseDelay = 12000;

  if (Engine.network.quality < 30) baseDelay *= 1.5;
  else if (Engine.network.quality < 60) baseDelay *= 1.2;

  return Math.min(baseDelay, 15000);
}

/**
 * Pianifica un tentativo di recovery
 */
export function scheduleRecovery() {
  if (!Engine.intent.shouldBePlaying || Engine.recovery.attempt >= Engine.recovery.maxAttempts) {
    return;
  }

  clearRecoveryTimers();

  const delay = calculateRecoveryDelay();

  Engine.recovery.timer = setTimeout(function() {
    if (Engine.intent.shouldBePlaying && !isPlaying) {
      executeRecovery();
    }
  }, delay);
}

/**
 * Esegue un tentativo di recovery
 */
export function executeRecovery() {
  if (!Engine.intent.shouldBePlaying || isPlaying || !Engine.network.isOnline) {
    return;
  }

  Engine.recovery.isActive = true;
  Engine.recovery.attempt++;

  // A failed element cannot be resumed with play()/seek: reload straight away.
  const strategies = ['seek', 'play', 'reload'];
  Engine.recovery.strategy = Engine.audio.error
    ? 'reload'
    : strategies[Engine.recovery.attempt % strategies.length];

  startWatchdog();

  try {
    if (Engine.recovery.strategy === 'seek' && Engine.audio.duration) {
      const targetTime = Math.max(0, Engine.position.current - 2);
      Engine.audio.currentTime = targetTime;
      Engine.audio.play().catch(function() {
        scheduleRecovery();
      });
    } else if (Engine.recovery.strategy === 'reload') {
      reloadSource();
    } else {
      Engine.audio.play().catch(function() {
        scheduleRecovery();
      });
    }
  } catch (e) {
    scheduleRecovery();
  }
}

/**
 * Reloads the current episode's stream and resumes from Engine.position.current.
 * The seek is deferred to loadedmetadata: before metadata the element has no
 * duration and a seek is not reliable. Reading the position at that moment
 * (not now) lets a pending section-seek handler in random.js win.
 */
function reloadSource() {
  const audio = Engine.audio;
  if (!Engine.currentUrl) return;

  audio.addEventListener('loadedmetadata', function onMeta() {
    audio.removeEventListener('loadedmetadata', onMeta);
    const t = Engine.position.current;
    if (t > 0 && audio.duration && t < audio.duration - 1) {
      audio.currentTime = t;
    }
  });

  audio.src = Engine.currentUrl;
  audio.load();
  audio.play().catch(function(e) {
    // AbortError = superseded by a newer load: whoever loaded it owns playback.
    if (e && e.name === 'AbortError') return;
    scheduleRecovery();
  });
}

/**
 * Stall watchdog tick (call about once per second). If the user wants the
 * radio on and the element is not paused, but for Engine.stall.timeout ms
 * neither currentTime has moved nor any data has arrived ('progress'), the
 * stream is stuck (typically buffering forever
 * after a network drop, which never fires 'pause' so executeRecovery() would
 * bail on isPlaying). Force a reload at the saved position.
 */
export function checkStall() {
  const audio = Engine.audio;
  const st = Engine.stall;
  const now = Date.now();

  const shouldRun = Engine.intent.shouldBePlaying && !audio.paused && !audio.ended;
  if (!shouldRun || Math.abs(audio.currentTime - st.lastTime) > 0.05) {
    st.lastTime = audio.currentTime;
    st.stuckSince = now;
    return;
  }

  if (!navigator.onLine) {
    // Nothing to reload from; restart the clock so recovery happens promptly
    // (but not instantly) once the connection is back.
    st.stuckSince = now - st.timeout / 2;
    return;
  }

  // Bytes still arriving = the browser is making headway (slow link, initial
  // buffering): a reload would only throw that work away.
  if (now - Math.max(st.stuckSince, st.lastProgress) < st.timeout) return;
  if (Engine.recovery.attempt >= Engine.recovery.maxAttempts) return;

  st.stuckSince = now;
  if (audio.currentTime > 0) Engine.position.current = audio.currentTime;

  clearRecoveryTimers();
  Engine.recovery.isActive = true;
  Engine.recovery.attempt++;
  reloadSource();
}

/**
 * Avvia il watchdog timer
 */
function startWatchdog() {
  if (Engine.recovery.watchdog) {
    clearTimeout(Engine.recovery.watchdog);
  }

  Engine.recovery.watchdog = setTimeout(function() {
    if (Engine.recovery.isActive && !isPlaying && Engine.intent.shouldBePlaying) {
      scheduleRecovery();
    }
  }, Engine.recovery.watchdogTimeout);
}

/**
 * Chiamato quando il recovery ha successo
 */
export function recoverySuccess() {
  clearRecoveryTimers();
  Engine.recovery.isActive = false;
  Engine.recovery.attempt = 0;
}
