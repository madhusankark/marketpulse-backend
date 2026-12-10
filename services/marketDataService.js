/**
 * Market Data Service
 * 
 * Uses MongoDB as the primary data source (populated by local dataSync.js script).
 * Falls back to NSE provider for local development.
 */

const MongoDataProvider = require('./mongoDataProvider');
const NseProvider = require('./nseProvider');
const YahooClient = require('./yahooClient');
const { redis, logger } = require('../config/db');
const config = require('../config/app');
const axios = require('axios');

// Determine which provider to use
// MongoDB is primary (works from cloud), NSE is fallback (works locally)
async function getProvider() {
  // Check if MongoDB has data
  if (MongoDataProvider.isConfigured()) {
    await MongoDataProvider.connect();
    const stocks = await MongoDataProvider.getAllQuotes();
    if (stocks && stocks.length > 0) {
      logger.info(`Using MongoDB provider (${stocks.length} stocks available)`);
      return MongoDataProvider;
    }
  }
  
  logger.info('MongoDB empty or not configured, using NSE provider');
  return NseProvider;
}

// Initialize provider
let Provider = NseProvider; // Default
let providerInitialized = false;

async function initProvider() {
  if (providerInitialized) return Provider;
  Provider = await getProvider();
  providerInitialized = true;
  return Provider;
}

// Auto-init on first call
initProvider()
  .then(prov => {
    if (prov === MongoDataProvider) {
      if (MongoDataProvider.getNewestStockAgeMs() > YAHOO_BULK_REFRESH_INTERVAL) {
        setTimeout(() => MarketDataService.triggerBackgroundYahooRefresh(), 15000).unref();
      }
      setInterval(() => MarketDataService.triggerBackgroundYahooRefresh(), YAHOO_BULK_REFRESH_INTERVAL).unref();
    }
  })
  .catch(err => logger.error(`Provider init error: ${err.message}`));

async function safeCacheGet(key) {
  try {
    if (!redis || typeof redis.get !== 'function') return null;
    const val = await redis.get(key);
    return val ? JSON.parse(val) : null;
  } catch (_) {
    return null;
  }
}

async function safeCacheSet(key, ttl, data) {
  try {
    if (!redis || typeof redis.setex !== 'function') return;
    await redis.setex(key, ttl, JSON.stringify(data));
  } catch (_) {}
}

async function safeCacheDel(...keys) {
  try {
    if (!redis || typeof redis.del !== 'function') return;
    await redis.del(...keys);
  } catch (_) {}
}

let yahooRefreshPromise = null;
let lastYahooRefreshAt = 0;
const YAHOO_BULK_REFRESH_INTERVAL = 15 * 60 * 1000; // 15 minutes

class MarketDataService {

  static async getProvider() {
    if (!providerInitialized) await initProvider();
    return Provider;
  }

  static async getLiveQuote(symbol) {
    const sym = String(symbol || '').trim().toUpperCase().replace(/(\.NS|\.BO|-EQ)$/i, '');
    if (!sym) return null;

    const cached = await safeCacheGet(`quote:${sym}`);
    if (cached && cached.symbol) return cached;

    const provider = await this.getProvider();
    const dbQuote = await provider.getStockQuote(sym).catch(() => null);
    const liveQuote = await YahooClient.getLiveQuote(sym, dbQuote?.sector || '');

    const quote = liveQuote
      ? {
          ...dbQuote,
          ...liveQuote,
          sector: liveQuote.sector || dbQuote?.sector || ''
        }
      : dbQuote;

    if (quote) {
      await safeCacheSet(`quote:${sym}`, config.quoteCacheTtl, quote);
      return quote;
    }
    return null;
  }

  static triggerBackgroundYahooRefresh() {
    if (yahooRefreshPromise) return;
    if (Date.now() - lastYahooRefreshAt < YAHOO_BULK_REFRESH_INTERVAL) return;
    this.refreshFromYahoo().catch(err =>
      logger.warn(`Background Yahoo refresh error: ${err.message}`)
    );
  }

  static async refreshFromYahoo({ force = false } = {}) {
    if (yahooRefreshPromise) return yahooRefreshPromise;
    if (!force && Date.now() - lastYahooRefreshAt < YAHOO_BULK_REFRESH_INTERVAL) {
      return { refreshed: 0, skipped: true };
    }

    yahooRefreshPromise = (async () => {
      try {
        const provider = await this.getProvider();
        if (provider !== MongoDataProvider) {
          return { refreshed: 0, skipped: true };
        }
        const symbols = await MongoDataProvider.getAllSymbols();
        if (!symbols || symbols.length === 0) return { refreshed: 0 };

        logger.info(`Refreshing ${symbols.length} MongoDB quotes from Yahoo Finance...`);
        const freshQuotes = await YahooClient.getBatchQuotes(symbols, { batchSize: 100, delayMs: 250 });
        if (freshQuotes.length > 0) {
          const updated = await MongoDataProvider.bulkUpdateQuotes(freshQuotes);
          await safeCacheDel('quotes:all', 'sectors', 'gainers', 'losers', 'most_active');
          lastYahooRefreshAt = Date.now();
          logger.info(`Refreshed ${updated} MongoDB stock quotes from Yahoo Finance`);
          return { refreshed: updated };
        }
        lastYahooRefreshAt = Date.now();
        return { refreshed: 0 };
      } finally {
        yahooRefreshPromise = null;
      }
    })();

    return yahooRefreshPromise;
  }

  static async getAllQuotes() {
    const cached = await safeCacheGet('quotes:all');
    if (cached && Array.isArray(cached) && cached.length > 0) {
      const provider = await this.getProvider();
      if (provider === MongoDataProvider && MongoDataProvider.getNewestStockAgeMs() > YAHOO_BULK_REFRESH_INTERVAL) {
        this.triggerBackgroundYahooRefresh();
      }
      return cached;
    }

    const provider = await this.getProvider();
    const quotes = await provider.getAllQuotes();
    if (quotes && quotes.length > 0) {
      await safeCacheSet('quotes:all', config.quotesAllCacheTtl, quotes);
      if (provider === MongoDataProvider && MongoDataProvider.getNewestStockAgeMs() > YAHOO_BULK_REFRESH_INTERVAL) {
        this.triggerBackgroundYahooRefresh();
      }
    }
    return quotes || [];
  }

  static async searchStocks(query, limit = 20) {
    const provider = await this.getProvider();
    const all = await provider.getAllQuotes();
    if (!query || query.length < 1) {
      return all.slice(0, limit);
    }
    const q = query.toUpperCase();
    return all
      .filter(s => s.symbol.includes(q) || (s.name || '').toUpperCase().includes(q))
      .slice(0, limit);
  }

  static async getStockDetails(symbol) {
    const cached = await safeCacheGet(`details:${symbol}`);
    if (cached && cached.symbol) return cached;

    const quote = await this.getLiveQuote(symbol);
    if (!quote) return null;

    const details = { ...quote, sector: quote.sector || '', recentPrices: [] };

    await safeCacheSet(`details:${symbol}`, config.stockDetailsCacheTtl, details);
    return details;
  }

  static async getHistoricalPrices(symbol, days = 90) {
    const sym = String(symbol || '').trim().toUpperCase();
    const cacheKey = `history:${sym}:${days}`;
    const cached = await safeCacheGet(cacheKey);
    let prices;

    if (cached && Array.isArray(cached) && cached.length > 0) {
      prices = cached.map(p => ({ ...p, timestamp: new Date(p.timestamp) }));
    } else {
      const end = new Date();
      const start = new Date();
      start.setDate(start.getDate() - days);

      const provider = await this.getProvider();
      prices = await provider.getHistoricalData(sym, start, end);
      if (!prices || prices.length === 0) {
        prices = await YahooClient.getHistoricalData(sym, days);
      }
      if (prices && prices.length > 0) {
        await safeCacheSet(cacheKey, config.historicalPricesCacheTtl, prices);
      }
    }

    return prices || [];
  }

  static async getIntradayPrices(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    const cacheKey = `intraday:${sym}`;
    const cached = await safeCacheGet(cacheKey);
    if (cached && Array.isArray(cached) && cached.length > 0) {
      return cached;
    }

    const provider = await this.getProvider();
    let points = await provider.getIntradayData(sym);
    if (!points || points.length === 0) {
      points = await YahooClient.getIntradayData(sym);
    }

    if (points && points.length > 0) {
      await safeCacheSet(cacheKey, config.intradayCacheTtl, points);
    }
    return points || [];
  }

  static async getMarketIndices() {
    const cached = await safeCacheGet('indices');
    if (cached && Array.isArray(cached) && cached.length > 0) return cached;

    let results = await YahooClient.getIndices();
    if (!results || results.length === 0) {
      const provider = await this.getProvider();
      results = await provider.getIndices();
    }
    if (results && results.length > 0) {
      await safeCacheSet('indices', config.indicesCacheTtl, results);
      return results;
    }

    return [];
  }

  static async getSectorPerformance() {
    const cached = await safeCacheGet('sectors');
    if (cached) return cached;

    const provider = await this.getProvider();
    const allStocks = await provider.warmCache();
    if (!allStocks || allStocks.length === 0) return [];

    const sectorGroups = {};
    for (const stock of allStocks) {
      if ((stock.lastPrice || 0) <= 0) continue;
      const sector = stock.sector || 'Other';
      if (!sectorGroups[sector]) sectorGroups[sector] = [];
      sectorGroups[sector].push(stock);
    }

    const sectors = Object.entries(sectorGroups).map(([sectorName, sectorStocks]) => {
      const advancing = sectorStocks.filter(s => s.changePercent > 0).length;
      const declining = sectorStocks.filter(s => s.changePercent < 0).length;
      const unchanged = sectorStocks.filter(s => s.changePercent === 0).length;
      const sortedGainers = [...sectorStocks].sort((a, b) => b.changePercent - a.changePercent);
      const sortedLosers = [...sectorStocks].sort((a, b) => a.changePercent - b.changePercent);

      const rawChangePercent = sectorStocks.length > 0
        ? sectorStocks.reduce((s, v) => s + (v.changePercent || 0), 0) / sectorStocks.length
        : 0;
      const rawChange = sectorStocks.length > 0
        ? sectorStocks.reduce((s, v) => s + (v.change || 0), 0) / sectorStocks.length
        : 0;

      return {
        sector: sectorName,
        changePercent: Number(rawChangePercent.toFixed(2)),
        change: Number(rawChange.toFixed(2)),
        stockCount: sectorStocks.length,
        advancing,
        declining,
        unchanged,
        topGainer: sortedGainers.length > 0 ? sortedGainers[0] : null,
        topLoser: sortedLosers.length > 0 ? sortedLosers[0] : null,
        stocks: sortedGainers.slice(0, 10),
        lastUpdated: new Date()
      };
    }).sort((a, b) => {
      if (a.sector === 'Other') return 1;
      if (b.sector === 'Other') return -1;
      return b.changePercent - a.changePercent;
    });

    if (sectors.length > 0) {
      await safeCacheSet('sectors', config.sectorCacheTtl, sectors);
    }
    return sectors;
  }

  static async getTopGainers(limit = 10) {
    const cached = await safeCacheGet('gainers');
    if (cached) return cached;

    const provider = await this.getProvider();
    const results = await provider.getTopGainers(limit);
    if (results && results.length > 0) {
      await safeCacheSet('gainers', config.gainersCacheTtl, results);
    }
    return results || [];
  }

  static async getTopLosers(limit = 10) {
    const cached = await safeCacheGet('losers');
    if (cached) return cached;

    const provider = await this.getProvider();
    const results = await provider.getTopLosers(limit);
    if (results && results.length > 0) {
      await safeCacheSet('losers', config.losersCacheTtl, results);
    }
    return results || [];
  }

  static async getMostActive(limit = 10) {
    const cached = await safeCacheGet('most_active');
    if (cached) return cached;

    const provider = await this.getProvider();
    const results = await provider.getMostActive(limit);
    if (results && results.length > 0) {
      await safeCacheSet('most_active', config.mostActiveCacheTtl, results);
    }
    return results || [];
  }

  static async get52WeekHighLow() {
    const provider = await this.getProvider();
    const quotes = await provider.getAllQuotes();
    const results = [];

    for (const q of quotes) {
      const h52 = q.yearHigh || 0, l52 = q.yearLow || 0, cp = q.lastPrice || 0;
      if (!h52 || !l52 || !cp) continue;
      results.push({
        symbol: q.symbol, name: q.name || q.symbol, currentPrice: cp,
        week52High: h52, week52Low: l52,
        distFromHigh: h52 ? ((h52 - cp) / h52) * 100 : 0,
        distFromLow: l52 ? ((cp - l52) / l52) * 100 : 0
      });
    }

    return {
      nearHigh52Week: results.sort((a, b) => a.distFromHigh - b.distFromHigh).slice(0, 10),
      nearLow52Week: results.sort((a, b) => a.distFromLow - b.distFromLow).slice(0, 10)
    };
  }

  static getStockCategory(s) {
    const sym = (s.symbol || '').toUpperCase();
    const name = (s.name || '').toUpperCase();
    if (sym.includes('ETF') || name.includes('ETF')) return 'etfs';
    if (name.includes('BOND') || name.includes('DEBT') || name.includes('NCD') || name.includes('DEBENTURE')) return 'debt';
    return 'equity';
  }

  static async getCategoryStocks(type) {
    const provider = await this.getProvider();
    const all = await provider.getAllQuotes();
    if (type === 'all') return all;
    return all.filter(s => MarketDataService.getStockCategory(s) === type);
  }

  static async getSectorStocks(sectorName) {
    const provider = await this.getProvider();
    const all = await provider.getAllQuotes();
    const name = sectorName.toUpperCase();
    return all.filter(s => (s.sector || 'Other').toUpperCase() === name);
  }

  static async getAllSectors() {
    const provider = await this.getProvider();
    const all = await provider.warmCache();
    if (!all || all.length === 0) return [];
    const names = [...new Set(all.map(s => s.sector).filter(Boolean))];
    return names.sort();
  }

  static async getFundamentals(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    const cacheKey = `fundamentals:${sym}`;
    const cached = await safeCacheGet(cacheKey);
    if (cached && cached.symbol) return cached;

    const yahooFund = await YahooClient.getFundamentals(sym);
    if (yahooFund) {
      await safeCacheSet(cacheKey, config.historicalPricesCacheTtl, yahooFund);
      return yahooFund;
    }

    const provider = await this.getProvider();
    return provider.getFundamentals(sym);
  }

  static async getStockNews(symbol) {
    const name = symbol.toUpperCase().replace(/-EQ$/, '');
    try {
      const url = `${config.newsUrl}?q=${encodeURIComponent(name)}+NSE+stock`;
      const resp = await axios.get(url, { timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0' } });
      const xml = resp.data;
      if (!xml) return [];
      const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
      return items.map(item => {
        let title = (item.match(/<title>(.*?)<\/title>/) || [])[1]?.replace(/<!\[CDATA\[(.*?)\]\]>/, '$1')?.trim() || '';
        const link = (item.match(/<link>(.*?)<\/link>/) || [])[1]?.trim() || '';
        const pubDate = (item.match(/<pubDate>(.*?)<\/pubDate>/) || [])[1]?.trim() || '';
        const sepIdx = title.lastIndexOf(' - ');
        let source = 'Google News';
        if (sepIdx !== -1) { source = title.slice(sepIdx + 3).trim(); title = title.slice(0, sepIdx).trim(); }
        return { title, url: link, date: pubDate, source, category: 'news' };
      }).filter(i => i.title)
        .sort((a, b) => new Date(b.date) - new Date(a.date))
        .slice(0, 10);
    } catch (_) { return []; }
  }

  static async getTechnicalIndicators(symbol, period = 200) {
    try {
      const prices = await this.getHistoricalPrices(symbol, period);
      if (!prices || prices.length < 20) return null;
      const closes = prices.map(p => p.close);
      const sma = (arr, p) => { const r = []; for (let i = 0; i < arr.length; i++) { if (i < p - 1) { r.push(null); } else { r.push(arr.slice(i - p + 1, i + 1).reduce((a, b) => a + b, 0) / p); } } return r; };
      const ema = (arr, p) => { const k = 2 / (p + 1); const r = [arr[0]]; for (let i = 1; i < arr.length; i++) { r.push(arr[i] * k + r[i - 1] * (1 - k)); } return r; };
      const rsi = (arr, p = 14) => {
        const changes = []; for (let i = 1; i < arr.length; i++) changes.push(arr[i] - arr[i - 1]);
        const gains = changes.map(c => c > 0 ? c : 0); const losses = changes.map(c => c < 0 ? -c : 0);
        const r = []; let avgGain = gains.slice(0, p).reduce((a, b) => a + b, 0) / p;
        let avgLoss = losses.slice(0, p).reduce((a, b) => a + b, 0) / p;
        r.push(avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss)));
        for (let i = p; i < changes.length; i++) {
          avgGain = (avgGain * (p - 1) + gains[i]) / p;
          avgLoss = (avgLoss * (p - 1) + losses[i]) / p;
          r.push(avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss)));
        }
        const padded = []; let idx = 0;
        for (let i = 0; i < arr.length; i++) { padded.push(i < p ? null : r[idx++]); }
        return padded;
      };
      const macd = (arr) => { const e12 = ema(arr, 12); const e26 = ema(arr, 26); const m = []; for (let i = 0; i < arr.length; i++) m.push(e12[i] - e26[i]); const s = ema(m.filter(v => !isNaN(v)), 9); const signal = []; let si = 0; for (let i = 0; i < arr.length; i++) signal.push(isNaN(m[i]) ? null : s[si++] || null); const h = m.map((v, i) => v != null && signal[i] != null ? v - signal[i] : null); return { macdLine: m, signal, histogram: h }; };
      return {
        sma20: sma(closes, 20), sma50: sma(closes, 50), sma200: sma(closes, 200),
        ema12: ema(closes, 12), ema26: ema(closes, 26),
        rsi14: rsi(closes, 14),
        macd: macd(closes),
        lastClose: closes[closes.length - 1]
      };
    } catch (_) { return null; }
  }

  static async screener(filters = {}) {
    const provider = await this.getProvider();
    const all = await provider.warmCache();
    if (!all || all.length === 0) return [];
    let filtered = [...all];
    if (filters.sector) filtered = filtered.filter(s => (s.sector || 'Other').toUpperCase() === filters.sector.toUpperCase());
    if (filters.price_min) filtered = filtered.filter(s => s.lastPrice >= Number(filters.price_min));
    if (filters.price_max) filtered = filtered.filter(s => s.lastPrice <= Number(filters.price_max));
    if (filters.change_min) filtered = filtered.filter(s => s.changePercent >= Number(filters.change_min));
    if (filters.change_max) filtered = filtered.filter(s => s.changePercent <= Number(filters.change_max));
    if (filters.volume_min) filtered = filtered.filter(s => s.volume >= Number(filters.volume_min));
    if (filters.query) { const q = filters.query.toUpperCase(); filtered = filtered.filter(s => s.symbol.includes(q) || (s.name || '').toUpperCase().includes(q)); }
    const sortBy = filters.sort_by || 'volume';
    const sortOrder = filters.sort_order === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      const va = a[sortBy] || 0; const vb = b[sortBy] || 0;
      return va > vb ? sortOrder : va < vb ? -sortOrder : 0;
    });
    const limit = Math.min(parseInt(filters.limit) || 200, 500);
    return filtered.slice(0, limit);
  }

  static async getSectorHeatmap() {
    const sectors = await this.getSectorPerformance();
    return sectors
      .filter(s => s.stockCount >= 2)
      .map(s => ({
        sector: s.sector,
        stockCount: s.stockCount,
        avgChange: s.changePercent,
        advancing: s.advancing,
        declining: s.declining,
        topGainer: s.topGainer?.symbol || '',
        topLoser: s.topLoser?.symbol || ''
      }));
  }

  // Get current provider info
  static async getProviderInfo() {
    const provider = await this.getProvider();
    return {
      name: provider === MongoDataProvider ? 'MongoDB' : 'NSE Direct',
      status: provider.getStatus(),
      lastSync: provider === MongoDataProvider ? await MongoDataProvider.getLastSyncTime() : null
    };
  }
}

module.exports = MarketDataService;
