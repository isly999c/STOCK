/**
 * 台股籌碼監控系統 v5.1 — 全市場 1,800+ 檔盤後價量與三大法人快照產生器
 * 供 GitHub Actions 每日盤後自動執行，輸出根目錄 market_snapshot.json
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_FILE = path.resolve(__dirname, "..", "market_snapshot.json");

const UA_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*"
};

const parseNumClean = (v) => {
    if (v === null || v === undefined) return NaN;
    const cleaned = String(v).replace(/,/g, "").replace(/\+/g, "").trim();
    if (!cleaned || cleaned === "--" || cleaned === "---" || cleaned === "X") return NaN;
    return Number(cleaned);
};

const rocToDateObj = (rocStr) => {
    const s = String(rocStr || "").trim();
    if (!/^\d{6,7}$/.test(s)) return null;
    const y = parseInt(s.slice(0, s.length - 4), 10) + 1911;
    const m = s.slice(-4, -2);
    const d = s.slice(-2);
    return { iso: `${y}-${m}-${d}`, ymd: `${y}${m}${d}` };
};

const isOrdinaryStock = (code) => /^[1-9]\d{3}$/.test(String(code || "").trim());

async function fetchJsonWithRetry(url, label, retries = 3, timeoutMs = 15000) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(url, { headers: UA_HEADERS, signal: ctrl.signal });
            clearTimeout(timer);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return await res.json();
        } catch (err) {
            clearTimeout(timer);
            console.warn(`[警告] ${label} 第 ${attempt}/${retries} 次請求失敗: ${err.message}`);
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, 1500 * attempt));
            }
        }
    }
    return null;
}

async function main() {
    console.log("📡 開始抓取台股上市 (TWSE) 與上櫃 (TPEx) 全市場最新盤後總表...");

    const fetchTpexMainDaily = async () => {
        try {
            const res = await fetch("https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes", {
                method: "POST",
                headers: { ...UA_HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
                body: "response=json"
            });
            if (!res.ok) return null;
            return await res.json();
        } catch (_) {
            return null;
        }
    };

    const [twseMainJson, tpexMainJson, twseArr, tpexArr, tpexInst, stockInfoRes] = await Promise.all([
        fetchJsonWithRetry("https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?type=ALLBUT0999&response=json", "證交所主站 MI_INDEX"),
        fetchTpexMainDaily(),
        fetchJsonWithRetry("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL", "證交所 OpenAPI STOCK_DAY_ALL"),
        fetchJsonWithRetry("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes", "櫃買中心 OpenAPI 收盤行情"),
        fetchJsonWithRetry("https://www.tpex.org.tw/openapi/v1/tpex_3insti_daily_trading", "櫃買中心三大法人"),
        fetchJsonWithRetry("https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInfo", "FinMind 產業分類表")
    ]);

    const BROAD_CATS = new Set(["電子工業", "化學生技醫療", "Index", "大盤", "所有證券", "股票", "一般版", "創新板"]);
    const industryMap = new Map();
    if (Array.isArray(stockInfoRes?.data)) {
        for (const inf of stockInfoRes.data) {
            const c = String(inf.stock_id || "").trim();
            const cat = String(inf.industry_category || "").trim();
            if (!c || !cat || cat === "Index" || cat === "大盤") continue;
            if (!industryMap.has(c) || (!BROAD_CATS.has(cat) && BROAD_CATS.has(industryMap.get(c)))) {
                industryMap.set(c, cat);
            }
        }
    }

    const ymdToDateObj = (ymdStr) => {
        const s = String(ymdStr || "").replace(/\D/g, "");
        if (s.length !== 8) return null;
        return { iso: `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`, ymd: s };
    };

    const twseOpenDt = Array.isArray(twseArr) && twseArr[0]?.Date ? rocToDateObj(twseArr[0].Date) : null;
    const tpexOpenDt = Array.isArray(tpexArr) && tpexArr[0]?.Date ? rocToDateObj(tpexArr[0].Date) : null;
    const twseMainTable = (twseMainJson?.tables || []).find(t => Array.isArray(t?.data) && t.data.length > 500) || null;
    const twseMainDt = twseMainTable && twseMainJson?.date ? ymdToDateObj(twseMainJson.date) : null;
    const tpexMainRows = tpexMainJson?.tables?.[0]?.data;
    const tpexMainDt = Array.isArray(tpexMainRows) && tpexMainRows.length > 300 && tpexMainJson?.date ? ymdToDateObj(tpexMainJson.date) : null;

    // 自動挑選最新交易日期（優先主站即時盤後日期，避免 openapi.twse.com.tw 快取延遲一日）
    const candidateDts = [twseMainDt, tpexMainDt, twseOpenDt, tpexOpenDt].filter(Boolean).sort((a, b) => b.ymd.localeCompare(a.ymd));
    let tradeDate = candidateDts[0]?.iso || new Date().toISOString().slice(0, 10);
    let twseYmd = candidateDts[0]?.ymd || "";

    const t86Url = `https://www.twse.com.tw/rwd/zh/fund/T86?selectType=ALLBUT0999&response=json${twseYmd ? `&date=${twseYmd}` : ""}`;
    const twseT86 = await fetchJsonWithRetry(t86Url, `證交所三大法人 T86 (${twseYmd || "最新"})`);

    const itemsMap = new Map();
    const sourceParts = [];

    const useTwseMain = Boolean(twseMainTable && twseMainDt && (!twseOpenDt || twseMainDt.ymd >= twseOpenDt.ymd));
    if (useTwseMain) {
        sourceParts.push("證交所主站MI_INDEX");
        for (const r of twseMainTable.data) {
            const code = String(r[0] || "").trim();
            if (!isOrdinaryStock(code)) continue;
            const close = parseNumClean(r[8]);
            const volShares = parseNumClean(r[2]);
            const tradeVal = parseNumClean(r[4]);
            if (!(close > 0) || !(volShares > 0)) continue;
            const signText = String(r[9] || "").replace(/<[^>]+>/g, "").trim();
            const absDiff = parseNumClean(r[10]);
            const chg = Number.isFinite(absDiff)
                ? (signText.includes("-") ? -Math.abs(absDiff) : signText.includes("+") ? Math.abs(absDiff) : 0)
                : 0;
            const prev = (close - chg) > 0 ? (close - chg) : close;
            const dayChgPct = prev > 0 ? ((chg / prev) * 100) : 0;
            itemsMap.set(code, {
                code,
                name: String(r[1] || code).trim(),
                market: "上市",
                industry: industryMap.get(code) || "",
                open: parseNumClean(r[5]) || close,
                high: parseNumClean(r[6]) || close,
                low: parseNumClean(r[7]) || close,
                close,
                dayChgPct: Number(dayChgPct.toFixed(2)),
                volLots: Math.round(volShares / 1000),
                turnoverB: Number(((Number.isFinite(tradeVal) ? tradeVal : close * volShares) / 1e8).toFixed(2)),
                instNetLots: null,
                trustNetLots: null
            });
        }
    } else if (Array.isArray(twseArr) && twseArr.length > 200) {
        sourceParts.push("證交所TWSE");
        for (const r of twseArr) {
            const code = String(r.Code || "").trim();
            if (!isOrdinaryStock(code)) continue;
            const close = parseNumClean(r.ClosingPrice);
            const volShares = parseNumClean(r.TradeVolume);
            const tradeVal = parseNumClean(r.TradeValue);
            if (!(close > 0) || !(volShares > 0)) continue;
            const chg = parseNumClean(r.Change);
            const prev = Number.isFinite(chg) && (close - chg) > 0 ? (close - chg) : close;
            const dayChgPct = prev > 0 && Number.isFinite(chg) ? ((chg / prev) * 100) : 0;
            itemsMap.set(code, {
                code,
                name: String(r.Name || code).trim(),
                market: "上市",
                industry: industryMap.get(code) || "",
                open: parseNumClean(r.OpeningPrice) || close,
                high: parseNumClean(r.HighestPrice) || close,
                low: parseNumClean(r.LowestPrice) || close,
                close,
                dayChgPct: Number(dayChgPct.toFixed(2)),
                volLots: Math.round(volShares / 1000),
                turnoverB: Number(((Number.isFinite(tradeVal) ? tradeVal : close * volShares) / 1e8).toFixed(2)),
                instNetLots: null,
                trustNetLots: null
            });
        }
    }

    const useTpexMain = Boolean(Array.isArray(tpexMainRows) && tpexMainDt && (!tpexOpenDt || tpexMainDt.ymd >= tpexOpenDt.ymd));
    if (useTpexMain) {
        sourceParts.push("櫃買主站dailyQuotes");
        for (const r of tpexMainRows) {
            const code = String(r[0] || "").trim();
            if (!isOrdinaryStock(code) || itemsMap.has(code)) continue;
            const close = parseNumClean(r[2]);
            const volShares = parseNumClean(r[8]);
            const tradeVal = parseNumClean(r[9]);
            if (!(close > 0) || !(volShares > 0)) continue;
            const chg = parseNumClean(r[3]);
            const prev = Number.isFinite(chg) && (close - chg) > 0 ? (close - chg) : close;
            const dayChgPct = prev > 0 && Number.isFinite(chg) ? ((chg / prev) * 100) : 0;
            itemsMap.set(code, {
                code,
                name: String(r[1] || code).trim(),
                market: "上櫃",
                industry: industryMap.get(code) || "",
                open: parseNumClean(r[4]) || close,
                high: parseNumClean(r[5]) || close,
                low: parseNumClean(r[6]) || close,
                close,
                dayChgPct: Number(dayChgPct.toFixed(2)),
                volLots: Math.round(volShares / 1000),
                turnoverB: Number(((Number.isFinite(tradeVal) ? tradeVal : close * volShares) / 1e8).toFixed(2)),
                instNetLots: null,
                trustNetLots: null
            });
        }
    } else if (Array.isArray(tpexArr) && tpexArr.length > 150) {
        sourceParts.push("櫃買TPEx");
        for (const r of tpexArr) {
            const code = String(r.SecuritiesCompanyCode || "").trim();
            if (!isOrdinaryStock(code) || itemsMap.has(code)) continue;
            const close = parseNumClean(r.Close);
            const volShares = parseNumClean(r.TradingShares);
            const tradeVal = parseNumClean(r.TransactionAmount);
            if (!(close > 0) || !(volShares > 0)) continue;
            const chg = parseNumClean(r.Change);
            const prev = Number.isFinite(chg) && (close - chg) > 0 ? (close - chg) : close;
            const dayChgPct = prev > 0 && Number.isFinite(chg) ? ((chg / prev) * 100) : 0;
            itemsMap.set(code, {
                code,
                name: String(r.CompanyName || code).trim(),
                market: "上櫃",
                industry: industryMap.get(code) || "",
                open: parseNumClean(r.Open) || close,
                high: parseNumClean(r.High) || close,
                low: parseNumClean(r.Low) || close,
                close,
                dayChgPct: Number(dayChgPct.toFixed(2)),
                volLots: Math.round(volShares / 1000),
                turnoverB: Number(((Number.isFinite(tradeVal) ? tradeVal : close * volShares) / 1e8).toFixed(2)),
                instNetLots: null,
                trustNetLots: null
            });
        }
    }

    let instMatched = 0;
    if (twseT86 && Array.isArray(twseT86.data)) {
        for (const row of twseT86.data) {
            const code = String(row[0] || "").trim();
            const hit = itemsMap.get(code);
            if (!hit) continue;
            const trustShares = parseNumClean(row[10]);
            const totalShares = parseNumClean(row[row.length - 1]);
            if (Number.isFinite(trustShares)) hit.trustNetLots = Math.round(trustShares / 1000);
            if (Number.isFinite(totalShares)) hit.instNetLots = Math.round(totalShares / 1000);
            instMatched++;
        }
    }

    if (Array.isArray(tpexInst)) {
        for (const r of tpexInst) {
            const code = String(r.SecuritiesCompanyCode || "").trim();
            const hit = itemsMap.get(code);
            if (!hit) continue;
            const trustS = parseNumClean(
                r["SecuritiesInvestmentTrustCompanies-Difference"] ??
                r["InvestmentTrust-Difference"] ??
                r.InvestmentTrustNetBuySell
            );
            const totalS = parseNumClean(r["TotalDifference"] ?? r.ThreeInstitutionalInvestorsNetBuySell);
            if (Number.isFinite(trustS)) hit.trustNetLots = Math.round(trustS / 1000);
            if (Number.isFinite(totalS)) hit.instNetLots = Math.round(totalS / 1000);
            instMatched++;
        }
    }

    if (instMatched > 100) {
        sourceParts.push("三大法人");
    }

    const items = Array.from(itemsMap.values()).sort((a, b) => b.turnoverB - a.turnoverB);

    if (items.length < 1000) {
        console.error(`❌ 抓取檔數不足 (${items.length} 檔)，可能適逢官方系統維護，中止覆寫以保護現有快照。`);
        process.exit(1);
    }

    const snapshot = {
        status: "success",
        updatedAt: new Date().toISOString(),
        source: `GitHub Actions (${sourceParts.join("+")})`,
        tradeDate,
        totalScanned: items.length,
        items
    };

    await fs.writeFile(OUT_FILE, JSON.stringify(snapshot), "utf8");
    console.log(`✅ 成功寫入 ${OUT_FILE}`);
    console.log(`   交易日: ${tradeDate} ｜ 總檔數: ${items.length} 檔 ｜ 含法人籌碼: ${instMatched} 檔`);
}

main().catch(err => {
    console.error("❌ 執行未預期錯誤:", err);
    process.exit(1);
});
