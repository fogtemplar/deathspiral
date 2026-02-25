const https = require("https");

let cache = { data: null, timestamp: 0 };
const CACHE_TTL = 60 * 1000;

function fetchText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          return fetchText(res.headers.location).then(resolve).catch(reject);
        }
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve(data));
      }
    );
    req.on("error", reject);
    req.setTimeout(8000, () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });
  });
}

function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error("JSON parse error"));
          }
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(6000, () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });
  });
}

function parseMarketCap(str) {
  if (!str) return null;
  const cleaned = str.replace(/,/g, "").trim();
  const suffix = cleaned.slice(-1).toUpperCase();
  const num = parseFloat(cleaned);
  if (isNaN(num)) return null;
  if (suffix === "T") return num * 1e12;
  if (suffix === "B") return num * 1e9;
  if (suffix === "M") return num * 1e6;
  if (suffix === "K") return num * 1e3;
  return num;
}

// Fetch Strategy.com btcTrackerData (official MSTR data)
async function getStrategyData() {
  try {
    const html = await fetchText("https://www.strategy.com/");
    const match = html.match(
      /<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s
    );
    if (!match) return null;

    const nextData = JSON.parse(match[1]);
    const trackerArr =
      nextData?.props?.pageProps?.btcTrackerData || [];
    const tracker = trackerArr.find((t) => t.latest) || trackerArr[0];
    if (!tracker) return null;

    return {
      btcHoldings: tracker.btc_holdings,
      debt: tracker.debt,
      cash: tracker.cash,
      pref: tracker.pref,
      basicShares: tracker.basic_shares_outstanding,
      asOfDate: tracker.as_of_date,
    };
  } catch (e) {
    console.log("Strategy.com fetch error:", e.message);
    return null;
  }
}

// BitMine fallback data (used if all APIs fail)
const BITMINE_FALLBACK = {
  basicShares: 454860000,
  debt: 0,
  cash: 691000000,
  pref: 0,
  ethHoldings: 4422659,
  altAssetsValue: 234000000,
  asOfDate: "2026-02-22",
};

const BMNR_COMPANY_ID = "4bf5e88a-dfba-44d0-bdfb-7d878cbd10db";

// Fetch BitMine data — primary: bmnr.rocks API, fallback: SEC EDGAR + bitcoinminingstock.io
async function getBitmineData() {
  const today = new Date().toISOString().split("T")[0];

  // Fire ALL sources in parallel — total time = max(sources) instead of sum
  const [snapResult, metricsResult, altResult, holdingsResult, secResult] =
    await Promise.allSettled([
      fetchJSON(
        `https://bmnr.rocks/api/treasury/daily-snapshots?companyId=${BMNR_COMPANY_ID}&fromDate=${today}`
      ),
      fetchJSON(
        `https://api.bmnr.rocks/api/company-metrics?companyId=${BMNR_COMPANY_ID}`
      ),
      fetchJSON(
        `https://api.bmnr.rocks/api/alternative-assets?companyId=${BMNR_COMPANY_ID}`
      ),
      fetchJSON(
        "https://bitcoinminingstock.io/api/v1/holdings?company_type=eth_treasury"
      ),
      fetchJSONWithUA(
        "https://data.sec.gov/api/xbrl/companyfacts/CIK0001829311.json"
      ),
    ]);

  let ethHoldings = null;
  let basicShares = null;
  let cash = null;
  let altAssetsValue = null;
  let asOfDate = null;

  // Priority 1: bmnr.rocks daily-snapshots (best source)
  if (snapResult.status === "fulfilled") {
    const res = snapResult.value;
    const snap = res?.data?.[0] || (Array.isArray(res) && res[0]);
    if (snap) {
      if (snap.ethHoldings > 0) ethHoldings = snap.ethHoldings;
      if (snap.usdHoldings > 0) cash = snap.usdHoldings;
      if (snap.sharesOutstanding > 0)
        basicShares = Math.round(snap.sharesOutstanding);
      if (snap.altAssetsValue > 0) altAssetsValue = snap.altAssetsValue;
      if (snap.date) asOfDate = snap.date;
      console.log("bmnr.rocks snapshot:", {
        eth: ethHoldings, cash, shares: basicShares, alt: altAssetsValue,
      });
    }
  } else {
    console.log("bmnr.rocks snapshot error:", snapResult.reason?.message);
  }

  // Priority 2: bmnr.rocks backend API (fill gaps)
  if (metricsResult.status === "fulfilled" && metricsResult.value) {
    const entries = Array.isArray(
      metricsResult.value?.data || metricsResult.value
    )
      ? metricsResult.value?.data || metricsResult.value
      : [];
    const bmnrEntries = entries.filter(
      (e) => e.company_id === BMNR_COMPANY_ID
    );
    if (bmnrEntries.length > 0) {
      const latest = bmnrEntries[0];
      if (!ethHoldings && latest.eth_holdings > 0)
        ethHoldings = latest.eth_holdings;
      if (!cash && latest.usd_holdings > 0)
        cash = latest.usd_holdings * 1000000;
      if (!basicShares && latest.shares_outstanding > 0)
        basicShares = latest.shares_outstanding;
      if (!asOfDate && latest.date) asOfDate = latest.date;
    }
  }

  if (altResult.status === "fulfilled" && altResult.value) {
    const altData = altResult.value?.data;
    if (!altAssetsValue && altData && altData.totalCurrentValue > 0) {
      altAssetsValue = altData.totalCurrentValue;
    }
  }

  // Priority 3: bitcoinminingstock.io (ETH holdings fallback)
  if (!ethHoldings && holdingsResult.status === "fulfilled") {
    const holdingsData = holdingsResult.value;
    if (Array.isArray(holdingsData)) {
      const bmnr = holdingsData.find(
        (c) =>
          c.ticker === "BMNR" ||
          (c.name && c.name.toLowerCase().includes("bitmine"))
      );
      if (bmnr) {
        if (bmnr.holding_amount > 0) ethHoldings = bmnr.holding_amount;
        if (!asOfDate && bmnr.date) asOfDate = bmnr.date;
      }
    }
  }

  // Priority 4: SEC EDGAR (shares fallback)
  if (!basicShares && secResult.status === "fulfilled") {
    const secData = secResult.value;
    if (secData && secData.facts) {
      const sharesFact =
        secData.facts["dei"]?.EntityCommonStockSharesOutstanding;
      if (sharesFact) {
        const sharesUnits = sharesFact.units?.shares;
        if (sharesUnits && sharesUnits.length > 0) {
          const latest = sharesUnits[sharesUnits.length - 1];
          if (latest.val > 0) basicShares = latest.val;
        }
      }
    }
  }

  return {
    basicShares: basicShares || BITMINE_FALLBACK.basicShares,
    debt: 0,
    cash: cash || BITMINE_FALLBACK.cash,
    pref: 0,
    ethHoldings: ethHoldings || BITMINE_FALLBACK.ethHoldings,
    altAssetsValue: altAssetsValue || BITMINE_FALLBACK.altAssetsValue,
    asOfDate: asOfDate || BITMINE_FALLBACK.asOfDate,
    live: !!(ethHoldings || basicShares || cash),
  };
}

// Fetch JSON with proper User-Agent for SEC EDGAR
function fetchJSONWithUA(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": "DeathSpiralDashboard/1.0 (crypto-treasury-monitor)",
          Accept: "application/json",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error("JSON parse error"));
          }
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(6000, () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });
  });
}

async function getStockData(symbol) {
  let price = null;
  let change = 0;
  let marketCap = null;

  // Fire chart API + HTML scrape in parallel
  const [chartResult, htmlResult] = await Promise.allSettled([
    fetchJSON(
      `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=2d`
    ),
    fetchText(`https://finance.yahoo.com/quote/${symbol}/`),
  ]);

  // Process chart API result
  if (chartResult.status === "fulfilled") {
    const meta = chartResult.value?.chart?.result?.[0]?.meta;
    if (meta) {
      price = meta.regularMarketPrice;
      const prevClose = meta.chartPreviousClose || meta.previousClose;
      if (prevClose)
        change = parseFloat(
          (((price - prevClose) / prevClose) * 100).toFixed(2)
        );
    }
  } else {
    console.log(`Chart API failed for ${symbol}:`, chartResult.reason?.message);
  }

  // Process HTML scrape result
  if (htmlResult.status === "fulfilled") {
    const html = htmlResult.value;
    const patterns = [
      /Market [Cc]ap<\/span>[^<]*<[^>]*>([\d,.]+[TBMK]?)<\/span>/,
      /Market [Cc]ap[^<]*<\/[^>]+>[^<]*<[^>]+>([\d,.]+[TBMK]?)/,
      /"marketCap":\{"raw":([\d.]+)/,
      /"marketCap":([\d.]+)/,
    ];

    for (const pattern of patterns) {
      const m = html.match(pattern);
      if (m) {
        const val = m[1];
        if (/^\d+\.?\d*$/.test(val) && parseFloat(val) > 1e6) {
          marketCap = parseFloat(val);
        } else {
          marketCap = parseMarketCap(val);
        }
        if (marketCap) break;
      }
    }

    if (!price) {
      const priceMatch = html.match(
        /data-testid="qsp-price"[^>]*>([\d,.]+)/
      );
      if (priceMatch) {
        price = parseFloat(priceMatch[1].replace(/,/g, ""));
      }
    }
  } else {
    console.log(`HTML scrape failed for ${symbol}:`, htmlResult.reason?.message);
  }

  if (!price) return null;
  return { price, change, marketCap };
}

// Fetch latest 8-K filing date from SEC EDGAR
async function getSecFiling(cik) {
  try {
    const data = await fetchJSONWithUA(
      `https://data.sec.gov/submissions/CIK${cik}.json`
    );
    const recent = data?.filings?.recent;
    if (!recent) return null;
    const idx = recent.form.findIndex((f) => f === "8-K");
    if (idx === -1) return null;
    return {
      form: recent.form[idx],
      filingDate: recent.filingDate[idx],
    };
  } catch (e) {
    console.log(`SEC filing error for ${cik}:`, e.message);
    return null;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET");
  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");

  const now = Date.now();
  if (cache.data && now - cache.timestamp < CACHE_TTL) {
    return res.json({ source: "cache", data: cache.data });
  }

  try {
    const [mstr, bmnr, strategyData, bitmineData, secStrategy, secBitmine] =
      await Promise.all([
        getStockData("MSTR"),
        getStockData("BMNR"),
        getStrategyData(),
        getBitmineData(),
        getSecFiling("0001050446"),
        getSecFiling("0001829311"),
      ]);

    const data = {
      MSTR: mstr,
      BMNR: bmnr,
      strategyData,
      bitmineData,
      secFilings: {
        strategy: secStrategy,
        bitmine: secBitmine,
      },
    };
    cache = { data, timestamp: now };

    return res.json({ source: "live", data });
  } catch (err) {
    console.error("API error:", err);
    if (cache.data) {
      return res.json({ source: "stale-cache", data: cache.data });
    }
    return res.status(500).json({ error: err.message });
  }
};
