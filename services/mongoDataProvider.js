/**
 * MongoDB Data Provider
 * 
 * Reads stock data from MongoDB Atlas.
 * Data is pushed by a local script (dataSync.js) that fetches from NSE.
 * 
 * Uses separate collections (MarketStock, MarketIndex) to avoid conflicts
 * with existing Stock model used for user portfolios.
 */

const mongoose = require('mongoose');
const { logger } = require('../config/db');
const { resolveSector, getSectorMap } = require('./sectorMap');

// MongoDB connection string from environment
const MONGODB_URI = process.env.MONGODB_URI || process.env.MONGO_URI || '';

// Define schemas for market data - using different collection names to avoid conflicts
const marketStockSchema = new mongoose.Schema({
  symbol: { type: String, required: true, unique: true, index: true },
  name: String,
  exchange: { type: String, default: 'NSE' },
  sector: String,
  lastPrice: Number,
  previousClose: Number,
  open: Number,
  dayHigh: Number,
  dayLow: Number,
  change: Number,
  changePercent: Number,
  volume: Number,
  turnover: Number,
  yearHigh: Number,
  yearLow: Number,
  vwap: Number,
  lastUpdated: { type: Date, default: Date.now }
}, { timestamps: true, collection: 'marketstocks' });

const marketIndexSchema = new mongoose.Schema({
  symbol: { type: String, required: true, unique: true, index: true },
  name: String,
  exchange: { type: String, default: 'NSE' },
  currentValue: Number,
  previousClose: Number,
  open: Number,
  dayHigh: Number,
  dayLow: Number,
  yearHigh: Number,
  yearLow: Number,
  change: Number,
  changePercent: Number,
  volume: Number,
  lastUpdated: { type: Date, default: Date.now }
}, { timestamps: true, collection: 'marketindices' });

const marketMetaSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: mongoose.Schema.Types.Mixed,
  updatedAt: { type: Date, default: Date.now }
}, { collection: 'marketmeta' });

// Models - check if they already exist to avoid OverwriteModelError
let MarketStock, MarketIndex, MarketMeta;

function getModels() {
  if (!MarketStock) {
    MarketStock = mongoose.models.MarketStock || mongoose.model('MarketStock', marketStockSchema);
  }
  if (!MarketIndex) {
    MarketIndex = mongoose.models.MarketIndex || mongoose.model('MarketIndex', marketIndexSchema);
  }
  if (!MarketMeta) {
    MarketMeta = mongoose.models.MarketMeta || mongoose.model('MarketMeta', marketMetaSchema);
  }
  return { MarketStock, MarketIndex, MarketMeta };
}

// Cache variables
let cachedStocks = [];
let cachedIndices = [];
let lastStocksFetchTime = 0;
let lastIndicesFetchTime = 0;
let isInitialized = false;
let isConnected = false;

// Cache TTLs
const STOCKS_CACHE_TTL = 30 * 1000;  // 30 seconds (data comes from DB, can be frequent)
const INDICES_CACHE_TTL = 30 * 1000; // 30 seconds

class MongoDataProvider {

  static isConfigured() {
    return !!MONGODB_URI;
  }

  static async connect() {
    if (isConnected) return true;
    if (!this.isConfigured()) return false;

    try {
      // Check if already connected via main app
      if (mongoose.connection.readyState === 1) {
        isConnected = true;
        getModels(); // Initialize models
        logger.info('MongoDB already connected (via main app)');
        return true;
      }

      // If not connected, the main app should handle connection
      // Just wait for it
      if (mongoose.connection.readyState === 2) {
        // Connecting...
        await new Promise(resolve => {
          mongoose.connection.once('connected', resolve);
          setTimeout(resolve, 5000); // Timeout after 5s
        });
      }

      if (mongoose.connection.readyState === 1) {
        isConnected = true;
        getModels();
        logger.info('MongoDB connected for market data');
        return true;
      }

      return false;
    } catch (error) {
      logger.error(`MongoDB connection check failed: ${error.message}`);
      return false;
    }
  }

  // Get stock quote
  static async getStockQuote(symbol) {
    if (!isConnected) await this.connect();
    if (!isConnected) return null;

    const { MarketStock } = getModels();
    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    
    try {
      const stock = await MarketStock.findOne({ symbol: sym }).lean();
      return stock ? this.normalizeStock(stock) : null;
    } catch (error) {
      logger.error(`getStockQuote error for ${sym}: ${error.message}`);
      return null;
    }
  }

  // Get all quotes
  static async getAllQuotes() {
    const now = Date.now();
    
    // Return cache if valid
    if (cachedStocks.length > 0 && (now - lastStocksFetchTime) < STOCKS_CACHE_TTL) {
      return cachedStocks;
    }

    if (!isConnected) await this.connect();
    if (!isConnected) return cachedStocks;

    const { MarketStock } = getModels();

    try {
      const stocks = await MarketStock.find({}).lean();
      
      if (stocks && stocks.length > 0) {
        cachedStocks = stocks.map(s => this.normalizeStock(s));
        lastStocksFetchTime = now;
        logger.info(`Loaded ${cachedStocks.length} stocks from MongoDB`);
      }

      return cachedStocks;
    } catch (error) {
      logger.error(`getAllQuotes error: ${error.message}`);
      return cachedStocks;
    }
  }

  // Get market indices
  static async getIndices() {
    const now = Date.now();
    
    // Return cache if valid
    if (cachedIndices.length > 0 && (now - lastIndicesFetchTime) < INDICES_CACHE_TTL) {
      return cachedIndices;
    }

    if (!isConnected) await this.connect();
    if (!isConnected) return cachedIndices;

    const { MarketIndex } = getModels();

    try {
      const indices = await MarketIndex.find({}).lean();
      
      if (indices && indices.length > 0) {
        cachedIndices = indices.map(i => this.normalizeIndex(i));
        lastIndicesFetchTime = now;
        logger.info(`Loaded ${cachedIndices.length} indices from MongoDB`);
      }

      return cachedIndices;
    } catch (error) {
      logger.error(`getIndices error: ${error.message}`);
      return cachedIndices;
    }
  }

  // Get top gainers
  static async getTopGainers(limit = 10) {
    try {
      const allStocks = await this.getAllQuotes();
      
      return allStocks
        .filter(s => s.changePercent > 0)
        .sort((a, b) => b.changePercent - a.changePercent)
        .slice(0, limit);
    } catch (error) {
      logger.error(`getTopGainers error: ${error.message}`);
      return [];
    }
  }

  // Get top losers
  static async getTopLosers(limit = 10) {
    try {
      const allStocks = await this.getAllQuotes();
      
      return allStocks
        .filter(s => s.changePercent < 0)
        .sort((a, b) => a.changePercent - b.changePercent)
        .slice(0, limit);
    } catch (error) {
      logger.error(`getTopLosers error: ${error.message}`);
      return [];
    }
  }

  // Get most active stocks
  static async getMostActive(limit = 10) {
    try {
      const allStocks = await this.getAllQuotes();
      
      return allStocks
        .filter(s => s.volume > 0)
        .sort((a, b) => b.volume - a.volume)
        .slice(0, limit);
    } catch (error) {
      logger.error(`getMostActive error: ${error.message}`);
      return [];
    }
  }

  // Get historical data (not stored in this simple setup)
  static async getHistoricalData(symbol, start, end) {
    return [];
  }

  // Get intraday data
  static async getIntradayData(symbol) {
    return [];
  }

  // Get fundamentals
  static async getFundamentals(symbol) {
    const quote = await this.getStockQuote(symbol);
    if (!quote) return null;

    return {
      symbol: quote.symbol,
      companyName: quote.name,
      sector: quote.sector || '',
      industry: quote.sector || '',
      marketCap: null,
      pe: null,
      eps: null,
      dividendYield: null,
      bookValue: null,
      pb: null,
      roe: null,
      faceValue: null,
      week52High: quote.yearHigh,
      week52Low: quote.yearLow,
      lastUpdated: quote.lastUpdated
    };
  }

  // Get all symbols
  static async getAllSymbols() {
    const stocks = await this.getAllQuotes();
    return stocks.map(s => s.symbol);
  }

  // Normalize stock data
  static normalizeStock(stock) {
    return {
      symbol: stock.symbol,
      name: stock.name || stock.symbol,
      exchange: stock.exchange || 'NSE',
      sector: resolveSector(stock.symbol, stock.sector),
      lastPrice: Number(stock.lastPrice) || 0,
      previousClose: Number(stock.previousClose) || 0,
      open: Number(stock.open) || 0,
      dayHigh: Number(stock.dayHigh) || 0,
      dayLow: Number(stock.dayLow) || 0,
      change: Number(stock.change) || 0,
      changePercent: Number(stock.changePercent) || 0,
      volume: Number(stock.volume) || 0,
      turnover: stock.turnover || null,
      yearHigh: stock.yearHigh || null,
      yearLow: stock.yearLow || null,
      week52High: stock.week52High || stock.yearHigh || null,
      week52Low: stock.week52Low || stock.yearLow || null,
      vwap: stock.vwap || null,
      lastUpdated: stock.lastUpdated || stock.updatedAt || new Date().toISOString()
    };
  }

  // Normalize index data
  static normalizeIndex(index) {
    return {
      symbol: index.symbol,
      name: index.name || index.symbol,
      exchange: index.exchange || 'NSE',
      currentValue: Number(index.currentValue) || 0,
      previousClose: Number(index.previousClose) || 0,
      open: Number(index.open) || 0,
      dayHigh: Number(index.dayHigh) || 0,
      dayLow: Number(index.dayLow) || 0,
      yearHigh: index.yearHigh || null,
      yearLow: index.yearLow || null,
      change: Number(index.change) || 0,
      changePercent: Number(index.changePercent) || 0,
      volume: 0,
      lastUpdated: index.lastUpdated || index.updatedAt || new Date().toISOString()
    };
  }

  // Invalidate cache
  static invalidateCache() {
    cachedStocks = [];
    cachedIndices = [];
    lastStocksFetchTime = 0;
    lastIndicesFetchTime = 0;
  }

  // Warm cache
  static async warmCache() {
    if (cachedStocks.length > 0) return cachedStocks;
    return this.getAllQuotes();
  }

  // Get sector map
  static getSymbolToSector() {
    const map = { ...getSectorMap() };
    cachedStocks.forEach(s => {
      if (s.sector) map[s.symbol] = s.sector;
    });
    return map;
  }

  // Wait for initialization
  static async waitForInit() {
    if (isInitialized) return true;
    await this.connect();
    return isConnected;
  }

  // Check if ready
  static isReady() {
    return isConnected && cachedStocks.length > 0;
  }

  // Get status
  static getStatus() {
    return {
      isInitialized,
      isConnected,
      isConfigured: this.isConfigured(),
      stocksLoaded: cachedStocks.length,
      indicesLoaded: cachedIndices.length,
      lastStocksFetchTime: lastStocksFetchTime ? new Date(lastStocksFetchTime).toISOString() : null,
      lastIndicesFetchTime: lastIndicesFetchTime ? new Date(lastIndicesFetchTime).toISOString() : null
    };
  }

  // Force refresh
  static async forceRefresh() {
    logger.info('Force refreshing from MongoDB...');
    this.invalidateCache();
    
    try {
      await this.getIndices();
      await this.getAllQuotes();
      
      return {
        success: true,
        stocksLoaded: cachedStocks.length,
        indicesLoaded: cachedIndices.length
      };
    } catch (error) {
      logger.error(`Force refresh failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  // Get last sync time
  static async getLastSyncTime() {
    if (!isConnected) await this.connect();
    if (!isConnected) return null;

    const { MarketMeta } = getModels();

    try {
      const meta = await MarketMeta.findOne({ key: 'lastSync' }).lean();
      return meta ? meta.value : null;
    } catch (error) {
      return null;
    }
  }

  // Age (ms) of the freshest stock record in memory/DB
  static getNewestStockAgeMs() {
    if (!cachedStocks || cachedStocks.length === 0) return Infinity;
    let newest = 0;
    for (const s of cachedStocks) {
      const t = s.lastUpdated ? new Date(s.lastUpdated).getTime() : 0;
      if (t > newest) newest = t;
    }
    return newest > 0 ? Math.max(0, Date.now() - newest) : Infinity;
  }

  // Persist refreshed quotes back to MongoDB and update in-memory cache
  static async bulkUpdateQuotes(quotes) {
    if (!Array.isArray(quotes) || quotes.length === 0) return 0;
    if (!isConnected) await this.connect();
    if (!isConnected) return 0;

    const { MarketStock, MarketMeta } = getModels();
    try {
      const ops = quotes.map(q => ({
        updateOne: {
          filter: { symbol: q.symbol },
          update: {
            $set: {
              name: q.name,
              sector: q.sector,
              lastPrice: q.lastPrice,
              previousClose: q.previousClose,
              open: q.open,
              dayHigh: q.dayHigh,
              dayLow: q.dayLow,
              change: q.change,
              changePercent: q.changePercent,
              volume: q.volume,
              turnover: q.turnover,
              yearHigh: q.yearHigh,
              yearLow: q.yearLow,
              vwap: q.vwap,
              lastUpdated: new Date(q.lastUpdated || Date.now())
            }
          },
          upsert: true
        }
      }));
      await MarketStock.bulkWrite(ops, { ordered: false });

      await MarketMeta.updateOne(
        { key: 'lastSync' },
        {
          $set: {
            value: {
              timestamp: new Date(),
              stockCount: quotes.length,
              source: 'Yahoo Finance',
              syncedFrom: 'server'
            },
            updatedAt: new Date()
          }
        },
        { upsert: true }
      ).catch(() => {});

      this.invalidateCache();
      await this.getAllQuotes();
      return quotes.length;
    } catch (error) {
      logger.error(`bulkUpdateQuotes error: ${error.message}`);
      return 0;
    }
  }
}

// Initialize - don't auto-init, let the main app connect first
async function init() {
  logger.info('Initializing MongoDB data provider...');
  
  // Wait a bit for main app to establish connection
  setTimeout(async () => {
    try {
      await MongoDataProvider.connect();
      
      if (isConnected) {
        await MongoDataProvider.getIndices();
        await MongoDataProvider.getAllQuotes();
        logger.info(`MongoDB provider ready. Stocks: ${cachedStocks.length}, Indices: ${cachedIndices.length}`);
      } else {
        logger.warn('MongoDB not connected - will use NSE provider as fallback');
      }
      
      isInitialized = true;
    } catch (error) {
      logger.error(`MongoDB provider init error: ${error.message}`);
      isInitialized = true;
    }
  }, 2000);
}

init();

module.exports = MongoDataProvider;
