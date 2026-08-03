// ============================================
// B-SIDE Radio - Mode (selettore modalità di ascolto)
// ============================================
//
// Pulsante nella barra in basso (prima del timer) che apre un popup con le due
// modalità della radio. Il comportamento vive in random.js: qui si gestiscono
// solo il popup, l'icona e lo stato selezionato.

import { elements } from './ui.js';
import { getRadioMode, setRadioMode, MODE_SECTION, MODE_EPISODE } from './random.js';

// Icone (stroke, coerenti con gli altri pulsanti della barra)
const ICONS = {
  // Puntata intera: un disco
  [MODE_EPISODE]: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/>',
  // Sezioni casuali: barre irregolari
  [MODE_SECTION]: '<line x1="5" y1="9" x2="5" y2="15"/>' +
                  '<line x1="9.7" y1="5" x2="9.7" y2="19"/>' +
                  '<line x1="14.3" y1="8" x2="14.3" y2="16"/>' +
                  '<line x1="19" y1="6" x2="19" y2="18"/>'
};

const TITLES = {
  [MODE_EPISODE]: 'Modalità: puntata intera',
  [MODE_SECTION]: 'Modalità: sezioni casuali'
};

/**
 * Allinea icona, tooltip e opzione selezionata alla modalità attiva
 */
function render() {
  const active = getRadioMode();

  if (elements.modeIcon) elements.modeIcon.innerHTML = ICONS[active];
  if (elements.modeBtn) elements.modeBtn.title = TITLES[active];

  document.querySelectorAll('.mode-option').forEach(function(opt) {
    opt.classList.toggle('selected', opt.getAttribute('data-mode') === active);
  });
}

/**
 * Inizializza il selettore di modalità
 */
export function initMode() {
  if (!elements.modeBtn) return;

  elements.modeBtn.addEventListener('click', function() {
    elements.modeOverlay.classList.add('show');
  });

  elements.modeOverlay.addEventListener('click', function(e) {
    if (e.target === elements.modeOverlay) {
      elements.modeOverlay.classList.remove('show');
    }
  });

  document.querySelectorAll('.mode-option').forEach(function(opt) {
    opt.addEventListener('click', function() {
      setRadioMode(opt.getAttribute('data-mode'));
      render();
      elements.modeOverlay.classList.remove('show');
    });
  });

  render();
}
