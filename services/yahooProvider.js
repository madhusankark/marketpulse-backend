const YahooFinance = require('yahoo-finance2').default;
const { logger } = require('../config/db');
const config = require('../config/app');
const https = require('https');
const fs = require('fs');
const path = require('path');

// Configure yahoo-finance2 with longer timeouts
const yf = new YahooFinance({ 
  suppressNotices: ['ripHistorical', 'yahooSurvey']
});

const SECTOR_MAP_PATH = path.join(__dirname, '..', 'data', 'sector-map.json');

// Rate limiting configuration
const RATE_LIMIT = {
  batchSize: 10,              // Very small batches
  delayBetweenBatches: 1000,  // 1 second between batches
  delayOnRateLimit: 60000,    // 60 seconds when rate limited
  maxRetries: 10,             // More retries with longer waits
  initialBackoff: 5000        // Start with 5 second backoff
};

let TRACKED_SYMBOLS = [];
let SYMBOL_TO_SECTOR = {};
let cachedStocks = null;
let cachedIndices = null;
let lastFetchTime = 0;
let lastIndicesFetchTime = 0;
let isFirstBuildDone = false;
let fetchPromise = null;
let initPromise = null;
let isInitialized = false;
let isRateLimited = false;
let rateLimitResetTime = 0;

function loadSectorMapFromDisk() {
  try {
    if (fs.existsSync(SECTOR_MAP_PATH)) {
      SYMBOL_TO_SECTOR = JSON.parse(fs.readFileSync(SECTOR_MAP_PATH, 'utf8'));
      TRACKED_SYMBOLS = Object.keys(SYMBOL_TO_SECTOR);
      logger.info(`Sector map loaded from disk: ${TRACKED_SYMBOLS.length} symbols initialized`);
      return true;
    }
  } catch (e) {
    logger.warn(`Could not load sector map from disk: ${e.message}`);
  }
  return false;
}

function saveSectorMapToDisk() {
  try {
    const dir = path.dirname(SECTOR_MAP_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SECTOR_MAP_PATH, JSON.stringify(SYMBOL_TO_SECTOR, null, 2));
    logger.info(`Sector map saved to disk: ${Object.keys(SYMBOL_TO_SECTOR).length} symbols`);
  } catch (e) {
    logger.error(`Could not save sector map: ${e.message}`);
  }
}

// Check if we're currently rate limited
function checkRateLimit() {
  if (isRateLimited && Date.now() < rateLimitResetTime) {
    const waitTime = Math.ceil((rateLimitResetTime - Date.now()) / 1000);
    logger.warn(`Rate limited, ${waitTime}s remaining before retry`);
    return true;
  }
  isRateLimited = false;
  return false;
}

// Set rate limit state
function setRateLimited(waitMs = RATE_LIMIT.delayOnRateLimit) {
  isRateLimited = true;
  rateLimitResetTime = Date.now() + waitMs;
  logger.warn(`Rate limit detected, waiting ${waitMs/1000}s before next request`);
}

// Wait for rate limit to clear
async function waitForRateLimitClear() {
  if (isRateLimited && Date.now() < rateLimitResetTime) {
    const waitTime = rateLimitResetTime - Date.now();
    logger.info(`Waiting ${Math.ceil(waitTime/1000)}s for rate limit to clear...`);
    await new Promise(res => setTimeout(res, waitTime));
  }
  isRateLimited = false;
}

// Safe Yahoo Finance quote with rate limit handling
async function safeYahooQuote(symbols, retryCount = 0) {
  await waitForRateLimitClear();
  
  try {
    const result = await yf.quote(symbols);
    return { success: true, data: result };
  } catch (e) {
    const isRateLimitError = e.message.includes('429') || 
                             e.message.includes('Too Many') || 
                             e.message.includes('rate') ||
                             e.message.includes('crumb');
    
    if (isRateLimitError) {
      const backoffTime = Math.min(
        RATE_LIMIT.delayOnRateLimit * Math.pow(1.5, retryCount),
        300000 // Max 5 minutes
      );
      setRateLimited(backoffTime);
      
      if (retryCount < RATE_LIMIT.maxRetries) {
        await waitForRateLimitClear();
        return safeYahooQuote(symbols, retryCount + 1);
      }
    }
    
    return { success: false, error: e.message };
  }
}

async function fetchTrackedSymbols() {
  try {
    const csv = await new Promise((resolve, reject) => {
      const req = https.get(config.nseArchivesUrl, { 
        headers: { 
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'text/csv,text/plain,*/*'
        }, 
        timeout: 30000  // 30 seconds for production cold starts
      }, (res) => {
        // Handle redirects
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          https.get(res.headers.location, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 30000 }, (res2) => {
            let data = '';
            res2.on('data', c => data += c);
            res2.on('end', () => resolve(data));
          }).on('error', reject);
          return;
        }
        
        if (res.statusCode !== 200) {
          reject(new Error(`NSE returned status ${res.statusCode}`));
          return;
        }
        
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('NSE archive fetch timed out after 30s')); });
    });
    
    const lines = csv.trim().split('\n').slice(1);
    const downloaded = lines.filter(l => l.split(',')[2] === 'EQ').map(l => l.split(',')[0]).filter(Boolean);
    
    if (downloaded.length > 0) {
      TRACKED_SYMBOLS = [...new Set([...TRACKED_SYMBOLS, ...downloaded])];
      logger.info(`Tracked symbols updated from NSE: ${TRACKED_SYMBOLS.length} symbols`);
    } else {
      logger.warn('NSE returned empty symbol list');
    }
  } catch (error) {
    logger.error(`Failed to fetch tracked symbols from NSE: ${error.message}`);
    throw error; // Re-throw so caller knows it failed
  }
}

async function buildSectorMap(symbols) {
  const list = symbols || TRACKED_SYMBOLS;
  if (list.length === 0) return;
  const batchSize = config.quoteBatchSize || 10;
  try {
    const symToSector = {};
    for (let i = 0; i < list.length; i += batchSize) {
      const batch = list.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(sym =>
          yf.quoteSummary(`${sym}.NS`, { modules: ['assetProfile'] })
            .then(r => ({ sym, sector: r?.assetProfile?.sector }))
            .catch(() => ({ sym, sector: null }))
        )
      );
      for (const { sym, sector } of results) {
        if (sector) symToSector[sym] = sector;
      }
    }
    Object.assign(SYMBOL_TO_SECTOR, symToSector);
    logger.info(`Sector map built: ${Object.keys(SYMBOL_TO_SECTOR).length} symbols mapped`);
    saveSectorMapToDisk();
  } catch (error) {
    logger.error(`Sector map build error: ${error.message}`);
  }
}

function normalizeYahooQuote(q) {
  const sym = (q.symbol || '').replace('.NS', '');
  const price = q.regularMarketPrice ?? null;
  const prevClose = q.regularMarketPreviousClose ?? null;
  let change = q.regularMarketChange ?? null;
  if (change == null && price != null && prevClose != null) {
    change = Number((price - prevClose).toFixed(2));
  }
  let changePct = q.regularMarketChangePercent ?? null;
  if (changePct == null && price != null && prevClose && prevClose !== 0) {
    changePct = Number((((price - prevClose) / prevClose) * 100).toFixed(2));
  } else if (changePct != null) {
    changePct = Number(changePct.toFixed(2));
  }

  return {
    symbol: sym,
    name: q.shortName || q.longName || sym,
    exchange: 'NSE',
    sector: SYMBOL_TO_SECTOR[sym] || '',
    lastPrice: price,
    previousClose: prevClose,
    open: q.regularMarketOpen ?? null,
    dayHigh: q.regularMarketDayHigh ?? null,
    dayLow: q.regularMarketDayLow ?? null,
    change,
    changePercent: changePct,
    volume: q.regularMarketVolume ?? null,
    turnover: price != null && q.regularMarketVolume != null ? Math.round(price * q.regularMarketVolume) : null,
    yearHigh: q.fiftyTwoWeekHigh ?? null,
    yearLow: q.fiftyTwoWeekLow ?? null,
    vwap: (q.regularMarketDayHigh && q.regularMarketDayLow && price)
      ? +((q.regularMarketDayHigh + q.regularMarketDayLow + price) / 3).toFixed(2)
      : null,
    lastUpdated: new Date().toISOString()
  };
}

async function fetchAllStocks() {
  const now = Date.now();
  
  // Return cache if still valid
  if (isFirstBuildDone && cachedStocks && cachedStocks.length > 0 && (now - lastFetchTime) < config.stocksCacheTtl) {
    return cachedStocks;
  }
  
  if (TRACKED_SYMBOLS.length === 0) {
    logger.warn('No tracked symbols available - cannot fetch stocks');
    return cachedStocks || [];
  }
  
  // Don't start new fetch if rate limited
  if (checkRateLimit()) {
    return cachedStocks || [];
  }
  
  if (fetchPromise) return fetchPromise;

  fetchPromise = (async () => {
    try {
      // Limit to top 500 most important stocks to reduce API calls
      const symbolsToFetch = TRACKED_SYMBOLS.slice(0, 500);
      const symbolsWithSuffix = symbolsToFetch.map(s => `${s}.NS`);
      const batchSize = RATE_LIMIT.batchSize;
      const results = [];
      let consecutiveErrors = 0;

      logger.info(`Starting to fetch ${symbolsWithSuffix.length} stocks in batches of ${batchSize}`);

      for (let i = 0; i < symbolsWithSuffix.length; i += batchSize) {
        // Check rate limit before each batch
        if (checkRateLimit()) {
          logger.info(`Pausing fetch due to rate limit, got ${results.length} stocks so far`);
          break;
        }
        
        const batch = symbolsWithSuffix.slice(i, i + batchSize);
        const response = await safeYahooQuote(batch);
        
        if (response.success) {
          const list = Array.isArray(response.data) ? response.data : [response.data];
          for (const q of list) {
            if (q && q.regularMarketPrice != null) {
              results.push(normalizeYahooQuote(q));
            }
          }
          consecutiveErrors = 0;
          
          // Update cache progressively
          if (results.length > 0) {
            cachedStocks = [...results];
          }
          
          // Log progress every 100 stocks
          if (results.length % 100 < batchSize) {
            logger.info(`Fetch progress: ${results.length} stocks fetched`);
          }
        } else {
          consecutiveErrors++;
          logger.warn(`Batch ${Math.floor(i/batchSize) + 1} failed: ${response.error}`);
          
          if (consecutiveErrors >= 3) {
            logger.warn(`Too many errors, pausing with ${results.length} stocks`);
            break;
          }
        }
        
        // Always delay between batches
        await new Promise(res => setTimeout(res, RATE_LIMIT.delayBetweenBatches));
      }

      if (results.length > 0) {
        cachedStocks = results;
        lastFetchTime = Date.now();
        isFirstBuildDone = true;
        logger.info(`Successfully fetched ${results.length} stocks from Yahoo Finance`);
      } else if (!cachedStocks || cachedStocks.length === 0) {
        logger.error('Failed to fetch any stocks from Yahoo Finance');
      }
    } catch (error) {
      logger.error(`fetchAllStocks error: ${error.message}`);
    } finally {
      fetchPromise = null;
    }
    return cachedStocks || [];
  })();

  return fetchPromise;
}

class YahooProvider {

  static async getStockQuote(nseSymbol) {
    if (!nseSymbol) return null;
    const sym = nseSymbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    try {
      const q = await yf.quote(`${sym}.NS`);
      if (!q || q.regularMarketPrice == null) return null;
      const price = q.regularMarketPrice;
      const prevClose = q.regularMarketPreviousClose ?? price;
      let change = q.regularMarketChange ?? (price - prevClose);
      change = Number(change.toFixed(2));
      let changePercent = q.regularMarketChangePercent != null
        ? Number(q.regularMarketChangePercent.toFixed(2))
        : (prevClose ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0);

      return {
        symbol: sym, name: q.shortName || q.longName || sym, exchange: 'NSE',
        sector: SYMBOL_TO_SECTOR[sym] || '',
        lastPrice: price,
        previousClose: prevClose,
        open: q.regularMarketOpen ?? price,
        dayHigh: q.regularMarketDayHigh ?? price,
        dayLow: q.regularMarketDayLow ?? price,
        close: price,
        vwap: (q.regularMarketDayHigh && q.regularMarketDayLow && price)
          ? +((q.regularMarketDayHigh + q.regularMarketDayLow + price) / 3).toFixed(2)
          : price,
        change,
        changePercent,
        volume: q.regularMarketVolume ?? 0,
        turnover: q.regularMarketVolume ? Math.round(price * q.regularMarketVolume) : 0,
        week52High: q.fiftyTwoWeekHigh ?? price,
        week52Low: q.fiftyTwoWeekLow ?? price,
        lastUpdated: new Date().toISOString()
      };
    } catch (error) {
      logger.error(`getStockQuote error for ${sym}: ${error.message}`);
      return null;
    }
  }

  static async getMostActive() {
    const all = await fetchAllStocks();
    return [...all].sort((a, b) => (b.volume || 0) - (a.volume || 0));
  }

  static async getPriceShockers() {
    const all = await fetchAllStocks();
    const sorted = [...all].sort((a, b) => b.changePercent - a.changePercent);
    return { gainers: sorted.filter(s => s.changePercent > 0), losers: sorted.filter(s => s.changePercent < 0).reverse(), timestamp: new Date().toISOString() };
  }

  static invalidateCache() { cachedStocks = null; lastFetchTime = 0; }

  static async warmCache() {
    if (cachedStocks) return cachedStocks;
    return fetchAllStocks();
  }

  static async getHistoricalData(symbol, start, end) {
    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    try {
      const result = await yf.chart(`${sym}.NS`, { period1: start, period2: end, interval: '1d' });
      return (result?.quotes || []).filter(d => d && d.date).map(d => ({
        timestamp: new Date(d.date),
        open: d.open || 0,
        high: d.high || 0,
        low: d.low || 0,
        close: d.close || 0,
        volume: d.volume || 0
      }));
    } catch (error) {
      logger.error(`Yahoo historical error for ${sym}: ${error.message}`);
      return [];
    }
  }

  static async getIntradayData(symbol) {
    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    const today = new Date();
    const start = new Date(today);
    start.setHours(0, 0, 0, 0);
    try {
      const result = await yf.chart(`${sym}.NS`, { period1: start, period2: today, interval: '5m' });
      return (result?.quotes || []).filter(d => d && d.date).map(d => ({
        timestamp: new Date(d.date),
        open: d.open || 0,
        high: d.high || 0,
        low: d.low || 0,
        close: d.close || 0,
        volume: d.volume || 0
      }));
    } catch (error) {
      logger.error(`Yahoo intraday error for ${sym}: ${error.message}`);
      return [];
    }
  }

  static async getFundamentals(symbol) {
    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    try {
      const [q, qs] = await Promise.all([
        yf.quote(`${sym}.NS`),
        yf.quoteSummary(`${sym}.NS`, { modules: ['financialData', 'defaultKeyStatistics'] }).catch(() => null)
      ]);
      if (!q) return null;
      const fd = qs?.financialData || {};
      const dks = qs?.defaultKeyStatistics || {};
      return {
        symbol: sym,
        companyName: q.longName || q.shortName || sym,
        sector: SYMBOL_TO_SECTOR[sym] || '',
        industry: fd?.industry || dks?.industry || '',
        marketCap: q.marketCap ?? null,
        pe: q.trailingPE ?? null,
        eps: q.epsTrailingTwelveMonths ?? null,
        dividendYield: q.dividendYield != null ? q.dividendYield : null,
        bookValue: q.bookValue ?? null,
        pb: q.priceToBook ?? null,
        roe: null,
        faceValue: null,
        forwardPE: q.forwardPE ?? null,
        pegRatio: dks?.pegRatio ?? null,
        beta: dks?.beta ?? null,
        dividendRate: q.dividendRate ?? null,
        lastDividendDate: dks?.lastDividendDate ? new Date(dks.lastDividendDate * 1000).toISOString() : null,
        earningsDate: q.earningsTimestamp || null,
        analystRating: q.averageAnalystRating || null,
        revenue: fd?.totalRevenue ?? null,
        debtToEquity: fd?.debtToEquity ?? null
      };
    } catch (error) {
      logger.error(`Yahoo fundamentals error for ${sym}: ${error.message}`);
      return null;
    }
  }

  static async getIndices() {
    // Return cache if still valid (cache for 60 seconds)
    const now = Date.now();
    if (cachedIndices && cachedIndices.length > 0 && (now - lastIndicesFetchTime) < 60000) {
      return cachedIndices;
    }
    
    // Don't fetch if rate limited
    if (checkRateLimit()) {
      return cachedIndices || [];
    }
    
    try {
      // Fetch only main indices first (fewer symbols = less rate limiting)
      const mainIndices = ['^NSEI', '^BSESN', '^NSEBANK', '^CNXIT'];
      
      const response = await safeYahooQuote(mainIndices);
      
      if (response.success) {
        const results = (Array.isArray(response.data) ? response.data : [response.data]).filter(Boolean);
        
        if (results.length > 0) {
          cachedIndices = results.map(q => {
            const price = q.regularMarketPrice ?? 0;
            const prevClose = q.regularMarketPreviousClose ?? price;
            let change = q.regularMarketChange ?? (price - prevClose);
            change = Number(change.toFixed(2));
            let changePercent = q.regularMarketChangePercent != null
              ? Number(q.regularMarketChangePercent.toFixed(2))
              : (prevClose ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0);

            return {
              symbol: q.symbol,
              name: config.indexNames[q.symbol] || q.shortName || q.symbol,
              exchange: 'NSE',
              currentValue: price,
              previousClose: prevClose,
              open: q.regularMarketOpen ?? price,
              dayHigh: q.regularMarketDayHigh ?? price,
              dayLow: q.regularMarketDayLow ?? price,
              yearHigh: q.fiftyTwoWeekHigh ?? price,
              yearLow: q.fiftyTwoWeekLow ?? price,
              change,
              changePercent,
              volume: 0,
              lastUpdated: new Date().toISOString()
            };
          });
          
          lastIndicesFetchTime = now;
          logger.info(`Fetched ${cachedIndices.length} indices from Yahoo Finance`);
          return cachedIndices;
        }
      }
      
      logger.warn('Could not fetch indices from Yahoo Finance');
      return cachedIndices || [];
    } catch (error) {
      logger.error(`Yahoo indices error: ${error.message}`);
      return cachedIndices || [];
    }
  }

  static getSymbolToSector() {
    return SYMBOL_TO_SECTOR;
  }

  static getSectorSymbolsMap() {
    const map = {};
    Object.entries(SYMBOL_TO_SECTOR).forEach(([sym, sector]) => {
      if (!map[sector]) map[sector] = [];
      map[sector].push(sym);
    });
    return map;
  }

  // Wait for initialization to complete
  static async waitForInit() {
    if (isInitialized) return true;
    if (initPromise) {
      await initPromise;
    }
    return isInitialized;
  }

  // Check if data is ready
  static isReady() {
    return isInitialized && cachedStocks && cachedStocks.length > 0;
  }

  // Get initialization status
  static getStatus() {
    return {
      isInitialized,
      symbolsCount: TRACKED_SYMBOLS.length,
      stocksLoaded: cachedStocks?.length || 0,
      indicesLoaded: cachedIndices?.length || 0,
      lastFetchTime: lastFetchTime ? new Date(lastFetchTime).toISOString() : null,
      isRateLimited,
      rateLimitResetTime: isRateLimited ? new Date(rateLimitResetTime).toISOString() : null
    };
  }

  // Force refresh data
  static async forceRefresh() {
    logger.info('Force refreshing stock data...');
    
    // Wait for any existing rate limit to clear first
    await waitForRateLimitClear();
    
    cachedStocks = null;
    cachedIndices = null;
    lastFetchTime = 0;
    lastIndicesFetchTime = 0;
    isFirstBuildDone = false;
    
    // Retry fetching symbols if we don't have any
    if (TRACKED_SYMBOLS.length === 0) {
      try {
        await fetchTrackedSymbols();
      } catch (e) {
        logger.error(`Force refresh - symbol fetch failed: ${e.message}`);
      }
    }
    
    // Fetch indices first (smaller request)
    try {
      await this.getIndices();
    } catch (e) {
      logger.warn(`Force refresh - indices fetch failed: ${e.message}`);
    }
    
    // Wait a bit before fetching stocks
    await new Promise(res => setTimeout(res, 2000));
    
    // Fetch stock data
    try {
      await fetchAllStocks();
      return { 
        success: true, 
        stocksLoaded: cachedStocks?.length || 0,
        indicesLoaded: cachedIndices?.length || 0
      };
    } catch (e) {
      logger.error(`Force refresh - stock fetch failed: ${e.message}`);
      return { success: false, error: e.message };
    }
  }

}

async function init() {
  logger.info('Initializing Yahoo Finance provider...');
  
  const sectorLoaded = loadSectorMapFromDisk();
  
  // If sector map was loaded, we have symbols from previous run
  if (sectorLoaded && TRACKED_SYMBOLS.length > 0) {
    logger.info(`Using ${TRACKED_SYMBOLS.length} symbols from cached sector map`);
  }
  
  // Fetch symbols from NSE with retry logic
  let nseRetries = 3;
  while (nseRetries > 0 && TRACKED_SYMBOLS.length === 0) {
    try {
      await fetchTrackedSymbols();
      if (TRACKED_SYMBOLS.length > 0) break;
    } catch (e) {
      nseRetries--;
      if (nseRetries > 0) {
        logger.warn(`NSE fetch failed, ${nseRetries} retries remaining. Waiting 5s...`);
        await new Promise(res => setTimeout(res, 5000));
      }
    }
  }
  
  if (TRACKED_SYMBOLS.length === 0) {
    logger.error('CRITICAL: No symbols available - NSE fetch failed and no cached data');
    isInitialized = true;
    return;
  }
  
  logger.info(`Got ${TRACKED_SYMBOLS.length} symbols, starting data fetch...`);
  
  // Fetch indices first (small request, good test for rate limiting)
  try {
    await YahooProvider.getIndices();
    logger.info('Indices fetch complete');
  } catch (e) {
    logger.warn(`Initial indices fetch failed: ${e.message}`);
  }
  
  // Wait before fetching stocks to avoid rate limit
  logger.info('Waiting 3s before stock fetch to avoid rate limiting...');
  await new Promise(res => setTimeout(res, 3000));
  
  // Fetch stock data from Yahoo Finance
  try {
    await fetchAllStocks();
    logger.info(`Initial stock fetch complete: ${cachedStocks?.length || 0} stocks loaded`);
  } catch (e) {
    logger.error(`Initial stock fetch failed: ${e.message}`);
  }
  
  // Build sector map later (non-critical, skip for now to avoid more API calls)
  // if (!sectorLoaded && cachedStocks && cachedStocks.length > 0) {
  //   const activeSymbols = cachedStocks.map(s => s.symbol);
  //   buildSectorMap(activeSymbols).catch(e => logger.warn(`Sector map build failed: ${e.message}`));
  // }
  
  isInitialized = true;
  logger.info(`Yahoo Finance provider initialization complete. Stocks: ${cachedStocks?.length || 0}, Indices: ${cachedIndices?.length || 0}`);
}

// Create init promise that can be awaited
initPromise = init().catch(e => {
  logger.error(`Init error: ${e.message}`);
  isInitialized = true; // Mark as initialized even on error
});

// Refresh data periodically but with longer interval to avoid rate limits
setInterval(async () => {
  if (!checkRateLimit()) {
    logger.info('Periodic data refresh starting...');
    try {
      await YahooProvider.getIndices();
      await new Promise(res => setTimeout(res, 5000)); // Wait 5s between indices and stocks
      await fetchAllStocks();
    } catch (e) {
      logger.warn(`Periodic refresh failed: ${e.message}`);
    }
  }
}, Math.max(config.symbolRefreshInterval, 600000)); // At least 10 minutes between refreshes

module.exports = YahooProvider;
