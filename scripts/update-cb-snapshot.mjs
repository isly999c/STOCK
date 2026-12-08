/**
 * 台股籌碼監控系統 v5.3 — 全市場上市櫃可轉債 (CB) 發行條款、最新轉換價與套利快照產生器
 * 整合三大 100% 台灣官方權威公開資料源（無任何估算值）：
 *   1. 櫃買中心 OpenAPI (/openapi/v1/bond_ISSBD5_data)：發行總額、流通餘額、到期日、賣回日、開放轉換起迄日、有無擔保
 *   2. 櫃買中心 cbnote -> 公開資訊觀測站 (mopsov.twse.com.tw/nas/t120/CBTRN*.htm)：除權息重設後最新轉換價格與重設日
 *   3. 櫃買中心日統計報表 (RSTA0113.*.csv) + 全市場現股快照：CB 每日等價收盤市價、參考價、成交張數與現股最新收盤價
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MARKET_SNAP_FILE = path.resolve(__dirname, "..", "market_snapshot.json");
const OUT_FILE = path.resolve(__dirname, "..", "cb_snapshot.json");

const UA_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "*/*"
};

const parseNumClean = (v) => {
    if (v === null || v === undefined) return NaN;
    const cleaned = String(v).replace(/<[^>]+>/g, "").replace(/&nbsp;/gi, "").replace(/,/g, "").replace(/\+/g, "").trim();
    if (!cleaned || cleaned === "--" || cleaned === "---" || cleaned === "X") return NaN;
    return Number(cleaned);
};

const fmtYmdToIso = (ymd) => {
    const s = String(ymd || "").trim();
    if (!/^\d{8}$/.test(s)) return "";
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
};

const rocSlashToIso = (rocStr) => {
    const s = String(rocStr || "").trim();
    const m = s.match(/^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/);
    if (!m) return s;
    const y = parseInt(m[1], 10) + 1911;
    return `${y}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
};

// 簡易 CSV 單列解析器（支援雙引號包覆內含逗號之金額字串如 "3,367,200 "）
function parseCsvLine(line) {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            inQuotes = !inQuotes;
        } else if (ch === "," && !inQuotes) {
            out.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    out.push(cur.trim());
    return out;
}

async function fetchLatestCbDailyQuotes() {
    // 從今日往回找最近 10 天內最新一份有效的櫃買中心 RSTA0113 可轉債每日收盤行情 CSV
    const now = new Date();
    for (let offset = 0; offset <= 10; offset++) {
        const d = new Date(now.getTime() - offset * 86400000);
        const yyyy = String(d.getFullYear());
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const ymd = `${yyyy}${mm}${dd}`;
        const url = `https://www.tpex.org.tw/storage/bond_zone/tradeinfo/cb/${yyyy}/${yyyy}${mm}/RSTA0113.${ymd}-C.csv`;
        try {
            const res = await fetch(url, { headers: UA_HEADERS });
            if (!res.ok) continue;
            const buf = await res.arrayBuffer();
            if (!buf || buf.byteLength < 2000) continue;
            const text = new TextDecoder("big5").decode(buf);
            if (!text.includes("HEADER") || !text.includes("BODY")) continue;

            const quoteMap = new Map();
            const lines = text.split(/\r?\n/);
            for (const line of lines) {
                if (!line.startsWith("BODY,")) continue;
                const cols = parseCsvLine(line);
                // BODY,[1]代號,[2]名稱,[3]交易(等價/議價),[4]收市,[5]漲跌,[6]開市,[7]最高,[8]最低,[9]筆數,[10]單位(張),[11]金額,[12]均價,[13]明日參價
                const cbCode = String(cols[1] || "").trim();
                const tradeType = String(cols[3] || "").trim();
                if (!cbCode || tradeType !== "等價") continue;

                const close = parseNumClean(cols[4]);
                const chg = parseNumClean(cols[5]);
                const high = parseNumClean(cols[7]);
                const low = parseNumClean(cols[8]);
                const trades = parseNumClean(cols[9]);
                const volLots = parseNumClean(cols[10]);
                const avgPrice = parseNumClean(cols[12]);
                const refPrice = parseNumClean(cols[13]);

                quoteMap.set(cbCode, {
                    cbClose: Number.isFinite(close) && close > 0 ? close : null,
                    cbRefPrice: Number.isFinite(refPrice) && refPrice > 0 ? refPrice : null,
                    cbEffectivePrice: (Number.isFinite(close) && close > 0) ? close : ((Number.isFinite(refPrice) && refPrice > 0) ? refPrice : null),
                    cbChange: Number.isFinite(chg) ? chg : 0,
                    cbHigh: Number.isFinite(high) ? high : null,
                    cbLow: Number.isFinite(low) ? low : null,
                    cbAvgPrice: Number.isFinite(avgPrice) ? avgPrice : null,
                    cbVolLots: Number.isFinite(volLots) ? Math.round(volLots) : 0,
                    cbTrades: Number.isFinite(trades) ? Math.round(trades) : 0
                });
            }
            if (quoteMap.size >= 50) {
                return { quoteDate: `${yyyy}-${mm}-${dd}`, quoteMap };
            }
        } catch (_) { }
    }
    return { quoteDate: "", quoteMap: new Map() };
}

async function fetchLatestAdjustedConversionPrices() {
    const convMap = new Map();
    try {
        const noteRes = await fetch("https://www.tpex.org.tw/www/zh-tw/bond/cbnote", {
            method: "POST",
            headers: { ...UA_HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
            body: "response=json"
        });
        const noteJson = await noteRes.json();
        const latestHtmUrl = noteJson?.tables?.[0]?.data?.[0]?.[1] || "";
        const reportYm = noteJson?.tables?.[0]?.data?.[0]?.[0] || "";
        if (!latestHtmUrl) return { reportYm: "", convMap };

        const htmRes = await fetch(latestHtmUrl, { headers: UA_HEADERS });
        const buf = await htmRes.arrayBuffer();
        const html = new TextDecoder("big5").decode(buf);

        const trMatches = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
        for (const tr of trMatches) {
            const tds = tr.match(/<td[^>]*>([\s\S]*?)<\/td>/gi);
            if (!tds || tds.length < 6) continue;
            // [0]公司代號<br>名稱, [1]證券代號<br>簡稱, [2]本月買回張數, [3]本月轉換張數, [4]轉(交)換價格(元), [5]重設日期
            const cbCell = tds[1].replace(/<br\s*\/?>/gi, "|").replace(/<[^>]+>/g, "").trim();
            const cbCode = (cbCell.split("|")[0] || "").trim();
            const convPrice = parseNumClean(tds[4]);
            const resetDateRaw = tds[5].replace(/<[^>]+>/g, "").trim();
            const monthConvertedLots = parseNumClean(tds[3]);
            if (/^\d{5,6}[A-Z]*$/.test(cbCode) && Number.isFinite(convPrice) && convPrice > 0) {
                convMap.set(cbCode, {
                    convPrice,
                    resetDate: rocSlashToIso(resetDateRaw),
                    monthConvertedLots: Number.isFinite(monthConvertedLots) ? Math.round(monthConvertedLots) : 0
                });
            }
        }
        return { reportYm, convMap };
    } catch (err) {
        console.warn("[警告] 讀取公開資訊觀測站 CBTRN 最新轉換價月報失敗:", err.message);
        return { reportYm: "", convMap };
    }
}

const rocToIsoDate = (rocStr) => {
    const s = String(rocStr || "").trim();
    if (!/^\d{6,7}$/.test(s)) return "";
    const y = parseInt(s.slice(0, s.length - 4), 10) + 1911;
    return `${y}-${s.slice(-4, -2)}-${s.slice(-2)}`;
};

async function fetchStockPricesMap(targetDateIso = "") {
    const stockMap = new Map();
    const targetYmd = targetDateIso ? targetDateIso.replace(/-/g, "") : "";
    const targetSlash = targetDateIso ? targetDateIso.replace(/-/g, "/") : "";

    const putStock = (code, info) => {
        const prev = stockMap.get(code);
        // 若有指定目標 CB 收盤日期，與目標日期完全同日者擁有最高優先權；否則保留較新交易日
        if (targetDateIso && info.tradeDate === targetDateIso) {
            stockMap.set(code, info);
            return;
        }
        if (prev && targetDateIso && prev.tradeDate === targetDateIso) {
            return;
        }
        if (!prev || !prev.tradeDate || (info.tradeDate && info.tradeDate >= prev.tradeDate)) {
            stockMap.set(code, info);
        }
    };

    try {
        const snap = JSON.parse(await fs.readFile(MARKET_SNAP_FILE, "utf8"));
        if (Array.isArray(snap?.items)) {
            const snapDate = String(snap.tradeDate || "").trim();
            for (const it of snap.items) {
                putStock(String(it.code), {
                    name: it.name,
                    market: it.market,
                    close: Number(it.close),
                    dayChgPct: Number(it.dayChgPct || 0),
                    volLots: Number(it.volLots || 0),
                    tradeDate: snapDate
                });
            }
        }
    } catch (_) { }

    // 1. 優先抓取證交所主站 MI_INDEX 與櫃買主站 dailyQuotes（精確對齊 CB 收盤日，解決 openapi.twse.com.tw 延遲一日與隔日盤中空表問題）
    const twseMainUrl = `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?type=ALLBUT0999&response=json${targetYmd ? `&date=${targetYmd}` : ""}`;
    const tpexBody = targetSlash ? `date=${encodeURIComponent(targetSlash)}&response=json` : "response=json";

    const [twseMainRes, tpexMainRes, twseOpenRes, tpexOpenRes] = await Promise.allSettled([
        fetch(twseMainUrl, { headers: UA_HEADERS }),
        fetch("https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes", {
            method: "POST",
            headers: { ...UA_HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
            body: tpexBody
        }),
        fetch("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL", { headers: UA_HEADERS }),
        fetch("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes", { headers: UA_HEADERS })
    ]);

    // 先處理 OpenAPI 備援（帶有 Date 欄位）
    if (twseOpenRes.status === "fulfilled" && twseOpenRes.value.ok) {
        try {
            const arr = await twseOpenRes.value.json();
            const openDate = rocToIsoDate(arr?.[0]?.Date);
            for (const r of (arr || [])) {
                const code = String(r.Code || "").trim();
                const close = parseNumClean(r.ClosingPrice);
                const vol = parseNumClean(r.TradeVolume);
                const chg = parseNumClean(r.Change);
                if (/^[1-9]\d{3}$/.test(code) && close > 0) {
                    const prev = Number.isFinite(chg) && (close - chg) > 0 ? (close - chg) : close;
                    putStock(code, {
                        name: String(r.Name || code).trim(),
                        market: "上市",
                        close,
                        dayChgPct: Number((Number.isFinite(chg) && prev > 0 ? (chg / prev) * 100 : 0).toFixed(2)),
                        volLots: Number.isFinite(vol) ? Math.round(vol / 1000) : 0,
                        tradeDate: openDate
                    });
                }
            }
        } catch (_) { }
    }

    if (tpexOpenRes.status === "fulfilled" && tpexOpenRes.value.ok) {
        try {
            const arr = await tpexOpenRes.value.json();
            const openDate = rocToIsoDate(arr?.[0]?.Date);
            for (const r of (arr || [])) {
                const code = String(r.SecuritiesCompanyCode || "").trim();
                const close = parseNumClean(r.Close);
                const vol = parseNumClean(r.TradingShares);
                const chg = parseNumClean(r.Change);
                if (/^[1-9]\d{3}$/.test(code) && close > 0) {
                    const prev = Number.isFinite(chg) && (close - chg) > 0 ? (close - chg) : close;
                    putStock(code, {
                        name: String(r.CompanyName || code).trim(),
                        market: "上櫃",
                        close,
                        dayChgPct: Number((Number.isFinite(chg) && prev > 0 ? (chg / prev) * 100 : 0).toFixed(2)),
                        volLots: Number.isFinite(vol) ? Math.round(vol / 1000) : 0,
                        tradeDate: openDate
                    });
                }
            }
        } catch (_) { }
    }

    // 再處理證交所主站 MI_INDEX（當日即時盤後收盤價，精確覆蓋 OpenAPI 舊快取）
    if (twseMainRes.status === "fulfilled" && twseMainRes.value.ok) {
        try {
            const j = await twseMainRes.value.json();
            const mainDate = fmtYmdToIso(j?.date);
            const stockTable = (j?.tables || []).find(t => Array.isArray(t?.data) && t.data.length > 500);
            if (stockTable && mainDate) {
                for (const r of stockTable.data) {
                    const code = String(r[0] || "").trim();
                    const close = parseNumClean(r[8]);
                    if (!/^[1-9]\d{3}$/.test(code) || !(close > 0)) continue;
                    const vol = parseNumClean(r[2]);
                    const signText = String(r[9] || "").replace(/<[^>]+>/g, "").trim();
                    const absDiff = parseNumClean(r[10]);
                    const chg = Number.isFinite(absDiff)
                        ? (signText.includes("-") ? -Math.abs(absDiff) : signText.includes("+") ? Math.abs(absDiff) : 0)
                        : 0;
                    const prev = (close - chg) > 0 ? (close - chg) : close;
                    putStock(code, {
                        name: String(r[1] || code).trim(),
                        market: "上市",
                        close,
                        dayChgPct: Number((prev > 0 ? (chg / prev) * 100 : 0).toFixed(2)),
                        volLots: Number.isFinite(vol) ? Math.round(vol / 1000) : 0,
                        tradeDate: mainDate
                    });
                }
            }
        } catch (err) {
            console.warn("[警告] 解析證交所主站 MI_INDEX 失敗:", err.message);
        }
    }

    // 再處理櫃買中心主站 dailyQuotes（當日即時盤後收盤價）
    if (tpexMainRes.status === "fulfilled" && tpexMainRes.value.ok) {
        try {
            const j = await tpexMainRes.value.json();
            const mainDate = fmtYmdToIso(j?.date) || rocSlashToIso(j?.date);
            const rows = j?.tables?.[0]?.data;
            if (Array.isArray(rows) && rows.length > 300 && mainDate) {
                for (const r of rows) {
                    const code = String(r[0] || "").trim();
                    const close = parseNumClean(r[2]);
                    if (!/^[1-9]\d{3}$/.test(code) || !(close > 0)) continue;
                    const chg = parseNumClean(r[3]);
                    const vol = parseNumClean(r[8]);
                    const prev = Number.isFinite(chg) && (close - chg) > 0 ? (close - chg) : close;
                    putStock(code, {
                        name: String(r[1] || code).trim(),
                        market: "上櫃",
                        close,
                        dayChgPct: Number((Number.isFinite(chg) && prev > 0 ? (chg / prev) * 100 : 0).toFixed(2)),
                        volLots: Number.isFinite(vol) ? Math.round(vol / 1000) : 0,
                        tradeDate: mainDate
                    });
                }
            }
        } catch (err) {
            console.warn("[警告] 解析櫃買主站 dailyQuotes 失敗:", err.message);
        }
    }

    return stockMap;
}

async function main() {
    console.log("📡 開始整合櫃買中心與公開資訊觀測站全市場可轉債 (CB) 真實資料...");

    const [issRes, quoteInfo, convInfo] = await Promise.all([
        fetch("https://www.tpex.org.tw/openapi/v1/bond_ISSBD5_data", { headers: UA_HEADERS }),
        fetchLatestCbDailyQuotes(),
        fetchLatestAdjustedConversionPrices()
    ]);

    if (!issRes.ok) {
        throw new Error(`無法取得櫃買中心 bond_ISSBD5_data: HTTP ${issRes.status}`);
    }
    const issArr = await issRes.json();
    const todayIso = quoteInfo.quoteDate || new Date().toISOString().slice(0, 10);
    // 依據 CB 最新收盤日期精確抓取完全同日的上市櫃現股收盤價
    const stockMap = await fetchStockPricesMap(quoteInfo.quoteDate || "");

    const items = [];
    for (const r of (issArr || [])) {
        const cbCode = String(r.BondCode || "").trim();
        const stockCode = String(r.IssuerCode || "").trim();
        const cbShortName = String(r.ShortName || cbCode).trim();
        // 僅收錄公開掛牌上櫃交易之一般上市櫃公司「自家普通股可轉債」（排除 Y 開頭私募債與 E1/E2 他公司交換債）
        if (!/^\d{5,6}$/.test(cbCode) || !/^[1-9]\d{3}$/.test(stockCode) || !cbCode.startsWith(stockCode)) continue;
        if (/E\d/i.test(cbShortName) || cbShortName.includes("私") || cbShortName.includes("交")) continue;

        const issueAmt = parseNumClean(r.IssueAmount);
        const outAmt = parseNumClean(r.OutstandingAmount);
        if (!(outAmt > 0)) continue; // 已全數轉換或到期歸零下櫃者排除

        const maturityDate = fmtYmdToIso(r.MaturityDate);
        if (maturityDate && maturityDate < todayIso) continue;

        const initConvPrice = parseNumClean(r["Conversion/ExchangePriceAtIssuance"]);
        const mopsConv = convInfo.convMap.get(cbCode);
        const convPrice = (mopsConv && mopsConv.convPrice > 0) ? mopsConv.convPrice : (Number.isFinite(initConvPrice) && initConvPrice > 0 ? initConvPrice : null);
        if (!convPrice || convPrice <= 0) continue;

        const q = quoteInfo.quoteMap.get(cbCode) || null;
        const stk = stockMap.get(stockCode) || null;

        const issueLots = Math.round(issueAmt / 100000);       // 原始發行 CB 張數 (面額 10萬/張)
        const remainCbLots = Math.round(outAmt / 100000);      // 剩餘流通 CB 張數
        const remainPct = issueLots > 0 ? Number(((remainCbLots / issueLots) * 100).toFixed(1)) : 100;
        const convertedPct = Number(Math.max(0, 100 - remainPct).toFixed(1));

        const sharesPerCb = Number((100000 / convPrice).toFixed(4)); // 每 1 張 CB 可轉換現股股數
        const remainStockLots = Math.round((remainCbLots * sharesPerCb) / 1000); // 剩餘可轉換成現股之總張數

        const stockClose = stk?.close ?? null;
        const cbPrice = q?.cbEffectivePrice ?? null;
        const hasTodayTrade = Boolean(q?.cbClose && q.cbVolLots > 0);

        // 理論轉換價值 (百元報價基準 & 每張新台幣總價值)
        const parity100 = stockClose ? Number(((stockClose / convPrice) * 100).toFixed(2)) : null;
        const convValueTwd = stockClose ? Math.round(sharesPerCb * stockClose) : null;
        const cbCostTwd = cbPrice ? Math.round(cbPrice * 1000) : null;

        // 溢(折)價率 (%) = (CB市價 - 理論轉換價值) / 理論轉換價值 * 100
        const premiumPct = (cbPrice && parity100 && parity100 > 0)
            ? Number((((cbPrice - parity100) / parity100) * 100).toFixed(2))
            : null;
        const spreadTwdPerCb = (convValueTwd !== null && cbCostTwd !== null) ? (convValueTwd - cbCostTwd) : null;

        // 估算扣除雙邊交易稅費 (現股放空證交稅 0.3% + 放空手續費 0.1425% + CB買進手續費 0.1% ≈ 0.55%) 後之單張淨套利空間
        const estFeeTaxTwd = (convValueTwd !== null && cbCostTwd !== null)
            ? Math.round(convValueTwd * 0.004425 + cbCostTwd * 0.001)
            : null;
        const netArbTwdPerCb = (spreadTwdPerCb !== null && estFeeTaxTwd !== null) ? (spreadTwdPerCb - estFeeTaxTwd) : null;
        const netArbPct = (netArbTwdPerCb !== null && cbCostTwd > 0) ? Number(((netArbTwdPerCb / cbCostTwd) * 100).toFixed(2)) : null;

        const convStartDate = fmtYmdToIso(r["Conversion/ExchangePeriodStartDate"]);
        const convEndDate = fmtYmdToIso(r["Conversion/ExchangePeriodEndDate"]) || maturityDate;
        const inLockup = Boolean(convStartDate && todayIso < convStartDate);

        const stockTradeDate = stk?.tradeDate || "";
        const dateMismatch = Boolean(quoteInfo.quoteDate && stockTradeDate && stockTradeDate !== quoteInfo.quoteDate);

        items.push({
            cbCode,
            cbName: String(r.ShortName || cbCode).trim(),
            stockCode,
            stockName: stk?.name || String(r.IssuerName || stockCode).trim(),
            stockMarket: stk?.market || "上市櫃",
            stockTradeDate,
            dateMismatch,
            series: Number(r.SeriesNumber || 1),
            guaranteed: String(r.Guaranteed) === "1", // true: 有擔保, false: 無擔保
            issueDate: fmtYmdToIso(r.IssueDate),
            maturityDate,
            convStartDate,
            convEndDate,
            inLockup,
            putDate: fmtYmdToIso(r.PutOptionDate),
            putPrice: parseNumClean(r.PutOptionPrice) || 100,
            underwriter: String(r.Underwriter || "").replace(/^\d+[A-Z]*/i, "").trim(),
            issueLots,
            remainCbLots,
            remainPct,
            convertedPct,
            initConvPrice: Number.isFinite(initConvPrice) && initConvPrice > 0 ? Number(initConvPrice.toFixed(2)) : convPrice,
            convPrice: Number(convPrice.toFixed(2)),
            convResetDate: mopsConv?.resetDate || "",
            sharesPerCb,
            remainStockLots,
            stockClose,
            stockChgPct: stk?.dayChgPct ?? 0,
            stockVolLots: stk?.volLots ?? 0,
            cbPrice,
            cbClose: q?.cbClose ?? null,
            cbRefPrice: q?.cbRefPrice ?? null,
            cbChange: q?.cbChange ?? 0,
            cbVolLots: q?.cbVolLots ?? 0,
            hasTodayTrade,
            parity100,
            convValueTwd,
            cbCostTwd,
            premiumPct,
            spreadTwdPerCb,
            estFeeTaxTwd,
            netArbTwdPerCb,
            netArbPct
        });
    }

    // 排序：優先依折價套利空間（premiumPct 由負到正），無報價者排後
    items.sort((a, b) => {
        const pa = a.premiumPct !== null ? a.premiumPct : 9999;
        const pb = b.premiumPct !== null ? b.premiumPct : 9999;
        return pa - pb;
    });

    if (items.length < 50) {
        console.error(`❌ 可轉債有效筆數異常偏低 (${items.length} 檔)，中止寫入以保護既有快照。`);
        process.exit(1);
    }

    const discountCount = items.filter(x => x.premiumPct !== null && x.premiumPct < 0 && !x.dateMismatch).length;
    const actionableArbCount = items.filter(x => x.netArbPct !== null && x.netArbPct > 0 && !x.inLockup && x.hasTodayTrade && !x.dateMismatch).length;

    const alignedCount = items.filter(x => !x.dateMismatch && x.stockTradeDate === todayIso).length;

    const payload = {
        updatedAt: new Date().toISOString(),
        quoteDate: todayIso,
        stockTradeDate: todayIso,
        alignedCount,
        mopsConvReportYm: convInfo.reportYm,
        source: "證交所主站 MI_INDEX ＋ 櫃買中心 TPEx (dailyQuotes + ISSBD5 + RSTA0113) ＋ 公開資訊觀測站 CBTRN",
        totalCount: items.length,
        discountCount,
        actionableArbCount,
        items
    };

    await fs.writeFile(OUT_FILE, JSON.stringify(payload), "utf8");
    const stat = await fs.stat(OUT_FILE);
    console.log(`✅ 全市場可轉債快照產出完成！共 ${items.length} 檔流通中 CB（折價 ${discountCount} 檔 / 扣稅費可實戰套利 ${actionableArbCount} 檔），大小 ${(stat.size / 1024).toFixed(1)} KB -> ${OUT_FILE}`);
}

main().catch(err => {
    console.error("❌ 產生可轉債快照失敗:", err);
    process.exit(1);
});
