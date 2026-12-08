const { NseIndia } = require('stock-nse-india');
const { logger } = require('../config/db');
const config = require('../config/app');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { resolveSector } = require('./sectorMap');

// Initialize NSE India client
const nseIndia = new NseIndia();

const SECTOR_MAP_PATH = path.join(__dirname, '..', 'data', 'sector-map.json');
const STOCKS_DATA_PATH = path.join(__dirname, '..', 'data', 'stocks-data.json');
const INDICES_DATA_PATH = path.join(__dirname, '..', 'data', 'indices-data.json');

// Cache variables
let cachedStocks = null;
let cachedIndices = null;
let cachedSymbols = [];
let SYMBOL_TO_SECTOR = {};
let lastStocksFetchTime = 0;
let lastIndicesFetchTime = 0;
let isInitialized = false;
let initPromise = null;
let nseBlocked = false;

// Cache TTLs (in milliseconds)
const STOCKS_CACHE_TTL = 5 * 60 * 1000;  // 5 minutes
const INDICES_CACHE_TTL = 60 * 1000;      // 1 minute

function loadSectorMapFromDisk() {
  try {
    if (fs.existsSync(SECTOR_MAP_PATH)) {
      SYMBOL_TO_SECTOR = JSON.parse(fs.readFileSync(SECTOR_MAP_PATH, 'utf8'));
      logger.info(`Sector map loaded from disk: ${Object.keys(SYMBOL_TO_SECTOR).length} symbols`);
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

// Normalize stock data to our format
function normalizeStockData(stock, symbol = null) {
  const sym = symbol || stock.symbol || '';
  const price = stock.lastPrice || stock.ltP || stock.last || 0;
  const prevClose = stock.previousClose || stock.pCls || stock.prevClose || price;
  const change = stock.change || stock.cng || (price - prevClose);
  const changePercent = stock.pChange || stock.per || stock.percentChange || (prevClose ? ((price - prevClose) / prevClose) * 100 : 0);

  return {
    symbol: sym,
    name: stock.companyName || stock.name || stock.symbol || sym,
    exchange: 'NSE',
    sector: SYMBOL_TO_SECTOR[sym] || resolveSector(sym, stock.sector || stock.meta?.industry),
    lastPrice: Number(price) || 0,
    previousClose: Number(prevClose) || 0,
    open: stock.open || stock.opn || Number(price) || 0,
    dayHigh: stock.dayHigh || stock.high || Number(price) || 0,
    dayLow: stock.dayLow || stock.low || Number(price) || 0,
    change: Number(Number(change).toFixed(2)) || 0,
    changePercent: Number(Number(changePercent).toFixed(2)) || 0,
    volume: stock.totalTradedVolume || stock.qty || stock.tradedQuantity || 0,
    turnover: stock.totalTradedValue || stock.value || null,
    yearHigh: stock.yearHigh || stock.wkhi || stock['52WH'] || null,
    yearLow: stock.yearLow || stock.wklo || stock['52WL'] || null,
    vwap: stock.vwap || null,
    lastUpdated: new Date().toISOString()
  };
}

// Normalize index data
function normalizeIndexData(index) {
  const price = index.last || index.lastPrice || index.currentValue || 0;
  const prevClose = index.previousClose || index.prevClose || price;
  const change = index.variation || index.change || (price - prevClose);
  const changePercent = index.percentChange || index.pChange || (prevClose ? ((price - prevClose) / prevClose) * 100 : 0);

  return {
    symbol: index.indexSymbol || index.key || index.index || index.symbol,
    name: index.index || index.indexName || index.key || index.name,
    exchange: 'NSE',
    currentValue: Number(price) || 0,
    previousClose: Number(prevClose) || 0,
    open: index.open || Number(price) || 0,
    dayHigh: index.high || Number(price) || 0,
    dayLow: index.low || Number(price) || 0,
    yearHigh: index.yearHigh || null,
    yearLow: index.yearLow || null,
    change: Number(Number(change).toFixed(2)) || 0,
    changePercent: Number(Number(changePercent).toFixed(2)) || 0,
    volume: 0,
    lastUpdated: new Date().toISOString()
  };
}

class NseProvider {

  // Get all stock symbols
  static async getAllSymbols() {
    try {
      if (cachedSymbols.length > 0) return cachedSymbols;
      
      const symbols = await nseIndia.getAllStockSymbols();
      if (symbols && symbols.length > 0) {
        cachedSymbols = symbols;
        logger.info(`Fetched ${symbols.length} symbols from NSE`);
      }
      return cachedSymbols;
    } catch (error) {
      logger.error(`getAllSymbols error: ${error.message}`);
      return cachedSymbols;
    }
  }

  // Get stock quote
  static async getStockQuote(symbol) {
    if (!symbol) return null;
    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    
    try {
      const details = await nseIndia.getEquityDetails(sym);
      if (!details || !details.priceInfo) return null;
      
      const priceInfo = details.priceInfo;
      const info = details.info || {};
      
      // Update sector map
      if (info.industry) {
        SYMBOL_TO_SECTOR[sym] = info.industry;
      }
      
      return {
        symbol: sym,
        name: info.companyName || sym,
        exchange: 'NSE',
        sector: info.industry || SYMBOL_TO_SECTOR[sym] || '',
        lastPrice: priceInfo.lastPrice || 0,
        previousClose: priceInfo.previousClose || 0,
        open: priceInfo.open || 0,
        dayHigh: priceInfo.intraDayHighLow?.max || priceInfo.lastPrice,
        dayLow: priceInfo.intraDayHighLow?.min || priceInfo.lastPrice,
        close: priceInfo.close || priceInfo.lastPrice,
        vwap: priceInfo.vwap || null,
        change: Number((priceInfo.change || 0).toFixed(2)),
        changePercent: Number((priceInfo.pChange || 0).toFixed(2)),
        volume: details.preOpenMarket?.totalTradedVolume || 0,
        turnover: details.preOpenMarket?.totalTradedValue || 0,
        week52High: priceInfo.weekHighLow?.max || null,
        week52Low: priceInfo.weekHighLow?.min || null,
        lastUpdated: new Date().toISOString()
      };
    } catch (error) {
      logger.error(`getStockQuote error for ${sym}: ${error.message}`);
      return null;
    }
  }

  // Get market indices using getAllIndices
  static async getIndices() {
    const now = Date.now();
    
    // Return cache if valid
    if (cachedIndices && cachedIndices.length > 0 && (now - lastIndicesFetchTime) < INDICES_CACHE_TTL) {
      return cachedIndices;
    }
    
    try {
      const indicesData = await nseIndia.getAllIndices();
      
      if (indicesData && indicesData.data) {
        // Filter main indices
        const mainIndexNames = [
          'NIFTY 50', 'NIFTY NEXT 50', 'NIFTY BANK', 'NIFTY IT', 
          'NIFTY AUTO', 'NIFTY PHARMA', 'NIFTY METAL', 'NIFTY ENERGY',
          'NIFTY FMCG', 'NIFTY REALTY', 'NIFTY INFRA', 'NIFTY FIN SERVICE'
        ];
        
        const mainIndices = indicesData.data
          .filter(idx => mainIndexNames.includes(idx.index) || idx.index?.startsWith('NIFTY'))
          .slice(0, 15)
          .map(normalizeIndexData);
        
        if (mainIndices.length > 0) {
          cachedIndices = mainIndices;
          lastIndicesFetchTime = now;
          logger.info(`Fetched ${mainIndices.length} indices from NSE`);
        }
      }
      
      return cachedIndices || [];
    } catch (error) {
      logger.error(`getIndices error: ${error.message}`);
      return cachedIndices || [];
    }
  }

  // Get all quotes using pre-open market data (works even when market is closed)
  static async getAllQuotes() {
    const now = Date.now();
    
    // Return cache if valid
    if (cachedStocks && cachedStocks.length > 0 && (now - lastStocksFetchTime) < STOCKS_CACHE_TTL) {
      return cachedStocks;
    }
    
    try {
      // Use pre-open market data - has all stocks with latest prices
      const preOpenData = await nseIndia.getPreOpenMarketData();
      
      if (preOpenData && preOpenData.data && preOpenData.data.length > 0) {
        const stocks = preOpenData.data
          .filter(item => item.metadata && item.metadata.symbol && item.metadata.lastPrice)
          .map(item => {
            const meta = item.metadata;
            return normalizeStockData({
              symbol: meta.symbol,
              lastPrice: meta.lastPrice,
              previousClose: meta.previousClose,
              change: meta.change,
              pChange: meta.pChange,
              open: meta.iep || meta.lastPrice,
              dayHigh: meta.yearHigh, // Using yearHigh as dayHigh not available
              dayLow: meta.yearLow,   // Using yearLow as dayLow not available
              totalTradedVolume: meta.finalQuantity,
              totalTradedValue: meta.totalTurnover,
              yearHigh: meta.yearHigh,
              yearLow: meta.yearLow,
              companyName: meta.symbol // Name not available in this API
            }, meta.symbol);
          });
        
        if (stocks.length > 0) {
          cachedStocks = stocks;
          lastStocksFetchTime = now;
          logger.info(`Fetched ${stocks.length} stocks from NSE pre-open data`);
        }
      }
      
      return cachedStocks || [];
    } catch (error) {
      logger.error(`getAllQuotes error: ${error.message}`);
      return cachedStocks || [];
    }
  }

  // Get top gainers - filter from all quotes
  static async getTopGainers(limit = 10) {
    try {
      const allStocks = await this.getAllQuotes();
      
      if (allStocks && allStocks.length > 0) {
        const gainers = allStocks
          .filter(s => s.changePercent > 0)
          .sort((a, b) => b.changePercent - a.changePercent)
          .slice(0, limit);
        
        logger.info(`Got ${gainers.length} gainers`);
        return gainers;
      }
      
      return [];
    } catch (error) {
      logger.error(`getTopGainers error: ${error.message}`);
      return [];
    }
  }

  // Get top losers - filter from all quotes
  static async getTopLosers(limit = 10) {
    try {
      const allStocks = await this.getAllQuotes();
      
      if (allStocks && allStocks.length > 0) {
        const losers = allStocks
          .filter(s => s.changePercent < 0)
          .sort((a, b) => a.changePercent - b.changePercent)
          .slice(0, limit);
        
        logger.info(`Got ${losers.length} losers`);
        return losers;
      }
      
      return [];
    } catch (error) {
      logger.error(`getTopLosers error: ${error.message}`);
      return [];
    }
  }

  // Get most active stocks - sort by volume
  static async getMostActive(limit = 10) {
    try {
      const allStocks = await this.getAllQuotes();
      
      if (allStocks && allStocks.length > 0) {
        const active = allStocks
          .filter(s => s.volume > 0)
          .sort((a, b) => b.volume - a.volume)
          .slice(0, limit);
        
        logger.info(`Got ${active.length} most active stocks`);
        return active;
      }
      
      return [];
    } catch (error) {
      logger.error(`getMostActive error: ${error.message}`);
      return [];
    }
  }

  // Get historical data
  static async getHistoricalData(symbol, start, end) {
    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    
    try {
      const data = await nseIndia.getEquityHistoricalData(sym, { start, end });
      
      if (data && data.length > 0) {
        return data.map(d => ({
          timestamp: new Date(d.CH_TIMESTAMP || d.date),
          open: d.CH_OPENING_PRICE || d.open || 0,
          high: d.CH_TRADE_HIGH_PRICE || d.high || 0,
          low: d.CH_TRADE_LOW_PRICE || d.low || 0,
          close: d.CH_CLOSING_PRICE || d.close || 0,
          volume: d.CH_TOT_TRADED_QTY || d.volume || 0
        }));
      }
      
      return [];
    } catch (error) {
      logger.error(`getHistoricalData error for ${sym}: ${error.message}`);
      return [];
    }
  }

  // Get intraday data
  static async getIntradayData(symbol) {
    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    
    try {
      const data = await nseIndia.getEquityIntradayData(sym);
      
      if (data && data.grappicdataaliased) {
        return data.grappicdataaliased.map(d => ({
          timestamp: new Date(d[0]),
          open: d[1] || 0,
          high: d[2] || d[1] || 0,
          low: d[3] || d[1] || 0,
          close: d[4] || d[1] || 0,
          volume: d[5] || 0
        }));
      }
      
      return [];
    } catch (error) {
      logger.error(`getIntradayData error for ${sym}: ${error.message}`);
      return [];
    }
  }

  // Get fundamentals
  static async getFundamentals(symbol) {
    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    
    try {
      const details = await nseIndia.getEquityDetails(sym);
      
      if (!details) return null;
      
      const info = details.info || {};
      const priceInfo = details.priceInfo || {};
      const securityInfo = details.securityInfo || {};
      
      return {
        symbol: sym,
        companyName: info.companyName || sym,
        sector: info.industry || SYMBOL_TO_SECTOR[sym] || '',
        industry: info.industry || '',
        marketCap: securityInfo.issuedCap || null,
        pe: priceInfo.pe || null,
        eps: priceInfo.eps || null,
        dividendYield: priceInfo.dividendYield || null,
        bookValue: priceInfo.bookValue || null,
        pb: priceInfo.pb || null,
        roe: null,
        faceValue: securityInfo.faceValue || null,
        week52High: priceInfo.weekHighLow?.max || null,
        week52Low: priceInfo.weekHighLow?.min || null,
        lastUpdated: new Date().toISOString()
      };
    } catch (error) {
      logger.error(`getFundamentals error for ${sym}: ${error.message}`);
      return null;
    }
  }

  // Price shockers (gainers and losers combined)
  static async getPriceShockers() {
    try {
      const allStocks = await this.getAllQuotes();
      
      const gainers = allStocks.filter(s => s.changePercent > 0).sort((a, b) => b.changePercent - a.changePercent);
      const losers = allStocks.filter(s => s.changePercent < 0).sort((a, b) => a.changePercent - b.changePercent);
      
      return {
        gainers,
        losers,
        timestamp: new Date().toISOString()
      };
    } catch (error) {
      logger.error(`getPriceShockers error: ${error.message}`);
      return { gainers: [], losers: [], timestamp: new Date().toISOString() };
    }
  }

  // Invalidate cache
  static invalidateCache() {
    cachedStocks = null;
    cachedIndices = null;
    lastStocksFetchTime = 0;
    lastIndicesFetchTime = 0;
  }

  // Warm cache
  static async warmCache() {
    if (cachedStocks && cachedStocks.length > 0) return cachedStocks;
    return this.getAllQuotes();
  }

  // Get sector map
  static getSymbolToSector() {
    return SYMBOL_TO_SECTOR;
  }

  // Get sectors grouped by symbol
  static getSectorSymbolsMap() {
    const map = {};
    Object.entries(SYMBOL_TO_SECTOR).forEach(([sym, sector]) => {
      if (!map[sector]) map[sector] = [];
      map[sector].push(sym);
    });
    return map;
  }

  // Wait for initialization
  static async waitForInit() {
    if (isInitialized) return true;
    if (initPromise) await initPromise;
    return isInitialized;
  }

  // Check if ready
  static isReady() {
    return isInitialized && cachedStocks && cachedStocks.length > 0;
  }

  // Get status
  static getStatus() {
    return {
      isInitialized,
      symbolsCount: cachedSymbols.length,
      stocksLoaded: cachedStocks?.length || 0,
      indicesLoaded: cachedIndices?.length || 0,
      lastStocksFetchTime: lastStocksFetchTime ? new Date(lastStocksFetchTime).toISOString() : null,
      lastIndicesFetchTime: lastIndicesFetchTime ? new Date(lastIndicesFetchTime).toISOString() : null
    };
  }

  // Force refresh
  static async forceRefresh() {
    logger.info('Force refreshing NSE data...');
    this.invalidateCache();
    
    try {
      await this.getIndices();
      await this.getAllQuotes();
      
      return {
        success: true,
        stocksLoaded: cachedStocks?.length || 0,
        indicesLoaded: cachedIndices?.length || 0
      };
    } catch (error) {
      logger.error(`Force refresh failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }
}

// Initialize
async function init() {
  logger.info('Initializing NSE India provider...');
  
  loadSectorMapFromDisk();
  
  try {
    // Fetch symbols
    await NseProvider.getAllSymbols();
    logger.info(`Loaded ${cachedSymbols.length} symbols`);
    
    // Fetch indices
    await NseProvider.getIndices();
    logger.info(`Loaded ${cachedIndices?.length || 0} indices`);
    
    // Fetch stock data
    await NseProvider.getAllQuotes();
    logger.info(`Loaded ${cachedStocks?.length || 0} stocks`);
    
    isInitialized = true;
    logger.info(`NSE provider initialized. Stocks: ${cachedStocks?.length || 0}, Indices: ${cachedIndices?.length || 0}`);
  } catch (error) {
    logger.error(`NSE init error: ${error.message}`);
    isInitialized = true; // Mark as initialized even on error
  }
  
  // Save sector map
  if (Object.keys(SYMBOL_TO_SECTOR).length > 0) {
    saveSectorMapToDisk();
  }
}

initPromise = init();

// Periodic refresh (every 5 minutes)
setInterval(async () => {
  try {
    logger.info('Periodic NSE data refresh...');
    await NseProvider.getIndices();
    await NseProvider.getAllQuotes();
  } catch (error) {
    logger.warn(`Periodic refresh failed: ${error.message}`);
  }
}, 5 * 60 * 1000);

module.exports = NseProvider;
