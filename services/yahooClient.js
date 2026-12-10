const YahooFinance = require('yahoo-finance2').default;
const config = require('../config/app');
const { logger } = require('../config/db');
const { resolveSector } = require('./sectorMap');

const yf = new YahooFinance({
  suppressNotices: ['ripHistorical', 'yahooSurvey']
});

function toCleanSymbol(symbol) {
  return String(symbol || '')
    .trim()
    .toUpperCase()
    .replace(/(\.NS|\.BO|-EQ)$/i, '');
}

function toYahooSymbol(symbol) {
  const raw = String(symbol || '').trim().toUpperCase();
  if (!raw) return '';
  if (raw.startsWith('^') || raw.endsWith('.NS') || raw.endsWith('.BO')) return raw;
  return `${raw.replace(/-EQ$/i, '')}.NS`;
}

function isValidCandle(d) {
  return Boolean(
    d &&
    d.date &&
    Number.isFinite(d.open) && d.open > 0 &&
    Number.isFinite(d.high) && d.high > 0 &&
    Number.isFinite(d.low) && d.low > 0 &&
    Number.isFinite(d.close) && d.close > 0
  );
}

function mapCandle(d) {
  return {
    timestamp: new Date(d.date),
    open: Number(d.open.toFixed(2)),
    high: Number(d.high.toFixed(2)),
    low: Number(d.low.toFixed(2)),
    close: Number(d.close.toFixed(2)),
    volume: Number(d.volume) || 0
  };
}

function mapYahooQuote(q, fallbackSector = '') {
  if (!q || !q.symbol) return null;
  const price = Number(q.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) return null;

  const sym = toCleanSymbol(q.symbol);
  const prevClose = Number(q.regularMarketPreviousClose) || price;
  const open = Number(q.regularMarketOpen) || price;
  const dayHigh = Number(q.regularMarketDayHigh) || price;
  const dayLow = Number(q.regularMarketDayLow) || price;
  const change = Number((q.regularMarketChange ?? (price - prevClose)).toFixed(2));
  const changePercent = Number(
    (q.regularMarketChangePercent ?? (prevClose ? ((price - prevClose) / prevClose) * 100 : 0)).toFixed(2)
  );
  const yearHigh = Number(q.fiftyTwoWeekHigh) || null;
  const yearLow = Number(q.fiftyTwoWeekLow) || null;
  const volume = Number(q.regularMarketVolume) || 0;
  const vwap = dayHigh && dayLow && price
    ? Number(((dayHigh + dayLow + price) / 3).toFixed(2))
    : null;

  return {
    symbol: sym,
    name: q.longName || q.shortName || sym,
    exchange: 'NSE',
    sector: resolveSector(sym, fallbackSector),
    lastPrice: Number(price.toFixed(2)),
    previousClose: Number(prevClose.toFixed(2)),
    open: Number(open.toFixed(2)),
    dayHigh: Number(dayHigh.toFixed(2)),
    dayLow: Number(dayLow.toFixed(2)),
    change,
    changePercent,
    volume,
    turnover: volume > 0 ? Math.round(price * volume) : null,
    yearHigh,
    yearLow,
    week52High: yearHigh,
    week52Low: yearLow,
    vwap,
    lastUpdated: q.regularMarketTime
      ? new Date(q.regularMarketTime).toISOString()
      : new Date().toISOString()
  };
}

function getIstDateKey(date) {
  return new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

class YahooClient {
  static async getLiveQuote(symbol, fallbackSector = '') {
    const yahooSym = toYahooSymbol(symbol);
    if (!yahooSym) return null;
    try {
      const q = await yf.quote(yahooSym, {}, { validateResult: false });
      return mapYahooQuote(q, fallbackSector);
    } catch (error) {
      logger.warn(`YahooClient.getLiveQuote(${yahooSym}) failed: ${error.message}`);
      return null;
    }
  }

  static async getBatchQuotes(symbols, { batchSize = 100, delayMs = 250 } = {}) {
    const results = [];
    const unique = [...new Set((symbols || []).map(toCleanSymbol).filter(Boolean))];
    for (let i = 0; i < unique.length; i += batchSize) {
      const batch = unique.slice(i, i + batchSize).map(s => `${s}.NS`);
      try {
        const res = await yf.quote(batch, {}, { validateResult: false });
        const list = Array.isArray(res) ? res : [res];
        for (const q of list) {
          const mapped = mapYahooQuote(q);
          if (mapped) results.push(mapped);
        }
      } catch (error) {
        logger.warn(`YahooClient.getBatchQuotes batch ${i} failed: ${error.message}`);
      }
      if (i + batchSize < unique.length && delayMs > 0) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
    return results;
  }

  static async getHistoricalData(symbol, days = 90) {
    const yahooSym = toYahooSymbol(symbol);
    if (!yahooSym) return [];
    const end = new Date();
    const start = new Date(end.getTime() - Math.max(days, 1) * 86400000);
    try {
      const result = await yf.chart(yahooSym, { period1: start, period2: end, interval: '1d' });
      return (result?.quotes || []).filter(isValidCandle).map(mapCandle);
    } catch (error) {
      logger.warn(`YahooClient.getHistoricalData(${yahooSym}) failed: ${error.message}`);
      return [];
    }
  }

  static async getIntradayData(symbol) {
    const yahooSym = toYahooSymbol(symbol);
    if (!yahooSym) return [];
    const end = new Date();
    // Look back 5 days so weekends, holidays, and pre-market hours still show the latest trading session.
    const start = new Date(end.getTime() - 5 * 86400000);
    try {
      const result = await yf.chart(yahooSym, { period1: start, period2: end, interval: '5m' });
      const valid = (result?.quotes || []).filter(isValidCandle);
      if (valid.length === 0) return [];
      const latestDay = getIstDateKey(valid[valid.length - 1].date);
      return valid.filter(d => getIstDateKey(d.date) === latestDay).map(mapCandle);
    } catch (error) {
      logger.warn(`YahooClient.getIntradayData(${yahooSym}) failed: ${error.message}`);
      return [];
    }
  }

  static async getFundamentals(symbol) {
    const yahooSym = toYahooSymbol(symbol);
    const sym = toCleanSymbol(symbol);
    if (!yahooSym) return null;
    try {
      const [q, qs] = await Promise.all([
        yf.quote(yahooSym, {}, { validateResult: false }).catch(() => null),
        yf.quoteSummary(yahooSym, { modules: ['financialData', 'defaultKeyStatistics'] }).catch(() => null)
      ]);
      if (!q && !qs) return null;
      const fd = qs?.financialData || {};
      const dks = qs?.defaultKeyStatistics || {};
      const divYield = q?.dividendYield != null
        ? Number((q.dividendYield > 1 ? q.dividendYield : q.dividendYield * 100).toFixed(2))
        : null;
      return {
        symbol: sym,
        companyName: q?.longName || q?.shortName || sym,
        sector: resolveSector(sym),
        industry: fd.industry || dks.industry || resolveSector(sym),
        marketCap: q?.marketCap ?? null,
        pe: q?.trailingPE != null ? Number(q.trailingPE.toFixed(2)) : null,
        eps: q?.epsTrailingTwelveMonths != null ? Number(q.epsTrailingTwelveMonths.toFixed(2)) : null,
        dividendYield: divYield,
        bookValue: q?.bookValue != null ? Number(q.bookValue.toFixed(2)) : null,
        pb: q?.priceToBook != null ? Number(q.priceToBook.toFixed(2)) : null,
        roe: fd.returnOnEquity != null ? Number((fd.returnOnEquity * 100).toFixed(2)) : null,
        faceValue: null,
        week52High: q?.fiftyTwoWeekHigh ?? null,
        week52Low: q?.fiftyTwoWeekLow ?? null,
        lastUpdated: new Date().toISOString()
      };
    } catch (error) {
      logger.warn(`YahooClient.getFundamentals(${yahooSym}) failed: ${error.message}`);
      return null;
    }
  }

  static async getIndices() {
    try {
      const res = await yf.quote(config.indexSymbols, {}, { validateResult: false });
      const list = Array.isArray(res) ? res : [res];
      return list
        .filter(q => q && q.symbol && Number.isFinite(q.regularMarketPrice) && q.regularMarketPrice > 0)
        .map(q => {
          const price = Number(q.regularMarketPrice.toFixed(2));
          const prevClose = Number((q.regularMarketPreviousClose || price).toFixed(2));
          const change = Number((q.regularMarketChange ?? (price - prevClose)).toFixed(2));
          const changePercent = Number(
            (q.regularMarketChangePercent ?? (prevClose ? ((price - prevClose) / prevClose) * 100 : 0)).toFixed(2)
          );
          return {
            symbol: q.symbol,
            name: config.indexNames[q.symbol] || q.shortName || q.symbol,
            exchange: 'NSE',
            currentValue: price,
            previousClose: prevClose,
            open: Number((q.regularMarketOpen || price).toFixed(2)),
            dayHigh: Number((q.regularMarketDayHigh || price).toFixed(2)),
            dayLow: Number((q.regularMarketDayLow || price).toFixed(2)),
            yearHigh: q.fiftyTwoWeekHigh ?? null,
            yearLow: q.fiftyTwoWeekLow ?? null,
            change,
            changePercent,
            volume: 0,
            lastUpdated: q.regularMarketTime
              ? new Date(q.regularMarketTime).toISOString()
              : new Date().toISOString()
          };
        });
    } catch (error) {
      logger.warn(`YahooClient.getIndices() failed: ${error.message}`);
      return [];
    }
  }
}

module.exports = YahooClient;
