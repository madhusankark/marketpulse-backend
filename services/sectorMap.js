const fs = require('fs');
const path = require('path');

const SECTOR_MAP_PATH = path.join(__dirname, '..', 'data', 'sector-map.json');

let sectorMap = {};

function loadSectorMap() {
  try {
    if (fs.existsSync(SECTOR_MAP_PATH)) {
      sectorMap = JSON.parse(fs.readFileSync(SECTOR_MAP_PATH, 'utf8'));
    }
  } catch (_) {
    sectorMap = {};
  }
  return sectorMap;
}

loadSectorMap();

/**
 * Normalize an NSE symbol and resolve its sector using the static sector map
 * when the incoming quote does not already provide a non-empty sector.
 */
function resolveSector(symbol, currentSector = '') {
  const existing = typeof currentSector === 'string' ? currentSector.trim() : '';
  if (existing && existing.toUpperCase() !== 'OTHER') {
    return existing;
  }

  const normalized = String(symbol || '')
    .trim()
    .toUpperCase()
    .replace(/(\.NS|\.BO|-EQ)$/i, '');
  if (!normalized) return '';

  if (sectorMap[normalized]) {
    return sectorMap[normalized];
  }

  const baseSymbol = normalized.replace(/-(RE|BE|BZ|BL|SM|ST|IT|IL)$/i, '');
  if (baseSymbol && sectorMap[baseSymbol]) {
    return sectorMap[baseSymbol];
  }

  return '';
}

function getSectorMap() {
  return sectorMap;
}

function reloadSectorMap() {
  return loadSectorMap();
}

module.exports = {
  resolveSector,
  getSectorMap,
  reloadSectorMap,
  SECTOR_MAP_PATH
};
