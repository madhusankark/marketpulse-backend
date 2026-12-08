/**
 * MongoDB Data Provider
 * 
 * Reads stock data from MongoDB Atlas.
 * Data is pushed by a local script (dataSync.js) that fetches from NSE.
 * 
 * This works from any cloud server because it reads from a database,
 * not directly from NSE (which blocks cloud IPs).
 */

const mongoose = require('mongoose');
const { logger } = require('../config/db');

// MongoDB connection string from environment
const MONGODB_URI = process.env.MONGODB_URI || process.env.MONGO_URI || '';

// Define schemas for market data
const stockSchema = new mongoose.Schema({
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
}, { timestamps: true });

const indexSchema = new mongoose.Schema({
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
}, { timestamps: true });

const marketMetaSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: mongoose.Schema.Types.Mixed,
  updatedAt: { type: Date, default: Date.now }
});

// Models - check if they already exist to avoid OverwriteModelError
const Stock = mongoose.models.Stock || mongoose.model('Stock', stockSchema);
const Index = mongoose.models.Index || mongoose.model('Index', indexSchema);
const MarketMeta = mongoose.models.MarketMeta || mongoose.model('MarketMeta', marketMetaSchema);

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
    if (isConnected || !this.isConfigured()) return isConnected;

    try {
      // Check if already connected via main app
      if (mongoose.connection.readyState === 1) {
        isConnected = true;
        logger.info('MongoDB already connected (via main app)');
        return true;
      }

      await mongoose.connect(MONGODB_URI);
      isConnected = true;
      logger.info('MongoDB connected for market data');
      return true;
    } catch (error) {
      logger.error(`MongoDB connection failed: ${error.message}`);
      return false;
    }
  }

  // Get stock quote
  static async getStockQuote(symbol) {
    if (!isConnected) await this.connect();
    if (!isConnected) return null;

    const sym = symbol.toUpperCase().replace('-EQ', '').replace('.NS', '');
    
    try {
      const stock = await Stock.findOne({ symbol: sym }).lean();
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

    try {
      const stocks = await Stock.find({}).lean();
      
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

    try {
      const indices = await Index.find({}).lean();
      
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
    // Historical data would need a separate collection
    // For now, return empty - can be extended later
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
      sector: stock.sector || '',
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
    const map = {};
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

    try {
      const meta = await MarketMeta.findOne({ key: 'lastSync' }).lean();
      return meta ? meta.value : null;
    } catch (error) {
      return null;
    }
  }
}

// Initialize
async function init() {
  if (!MongoDataProvider.isConfigured()) {
    logger.warn('MongoDB URI not configured for market data');
    isInitialized = true;
    return;
  }

  logger.info('Initializing MongoDB data provider...');
  
  try {
    await MongoDataProvider.connect();
    
    if (isConnected) {
      await MongoDataProvider.getIndices();
      await MongoDataProvider.getAllQuotes();
      logger.info(`MongoDB provider initialized. Stocks: ${cachedStocks.length}, Indices: ${cachedIndices.length}`);
    }
    
    isInitialized = true;
  } catch (error) {
    logger.error(`MongoDB provider init error: ${error.message}`);
    isInitialized = true;
  }
}

init();

module.exports = MongoDataProvider;
