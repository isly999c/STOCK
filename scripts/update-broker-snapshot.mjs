/**
 * 台股籌碼監控系統 v5.2 — 熱門主流與產業龍頭「前 15 大真實主力買賣超分點」快照產生器
 * 供 GitHub Actions 每日盤後自動執行，輸出根目錄 broker_snapshot.json（100% 官方整張申報數據，無估算值）
 * 讓 GitHub Pages 前端無須設定 CORS Proxy 或 GAS 即可 0.1 秒秒開前 15 大真實主力分點！
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MARKET_SNAP_FILE = path.resolve(__dirname, "..", "market_snapshot.json");
const OUT_FILE = path.resolve(__dirname, "..", "broker_snapshot.json");

// 核心龍頭觀察池（確保系統預設觀察與持股龍頭皆包含在內）
const CORE_LEADER_CODES = [
    "2330", "3711", "2449", "2317", "2454", "3661", "3443", "2308", "1519", "1513",
    "2382", "3231", "3017", "3324", "3653", "2059", "6669", "2345", "3665", "6442",
    "3081", "2383", "6274", "6213", "2368", "3037", "3131", "3583", "6510", "6187",
    "2327", "8271", "4938", "2408", "3260", "8299", "3008", "6446", "2603", "2618",
    "2609", "2881", "2882", "2891", "2313", "6719", "8046", "3189", "1503", "1514",
    "1609", "1795", "6472", "3406", "3019", "2634", "8033", "2344", "2337", "6285",
    "5388", "3596", "3491"
];

const DJ_HOSTS = [
    "https://stockchannelnew.sinotrade.com.tw",
    "https://fubon-ebrokerdj.fbs.com.tw",
    "https://jdata.yuanta.com.tw"
];

const UA_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8"
};

const parseNumClean = (v) => {
    if (v === null || v === undefined) return NaN;
    const cleaned = String(v).replace(/<[^>]+>/g, "").replace(/&nbsp;/gi, "").replace(/,/g, "").replace(/\+/g, "").replace(/%/g, "").trim();
    if (!cleaned || cleaned === "--" || cleaned === "---" || cleaned === "X") return NaN;
    return Number(cleaned);
};

async function fetchBig5Html(pathQuery, hostIdxSeed = 0) {
    for (let attempt = 0; attempt < DJ_HOSTS.length; attempt++) {
        const host = DJ_HOSTS[(hostIdxSeed + attempt) % DJ_HOSTS.length];
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
            const res = await fetch(host + pathQuery, { headers: UA_HEADERS, signal: ctrl.signal });
            clearTimeout(timer);
            if (!res.ok) continue;
            const buf = await res.arrayBuffer();
            if (!buf || buf.byteLength < 300) continue;
            const html = new TextDecoder("big5").decode(buf);
            if (html.includes("買超券商") || html.includes("oMainTable")) {
                return html;
            }
        } catch (_) {
            clearTimeout(timer);
        }
    }
    return "";
}

function extractBrokerFromTdHtml(tdHtml) {
    if (!tdHtml) return null;
    let name = "";
    let bhid = "";
    let b = "";

    const aMatch = tdHtml.match(/<a[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (aMatch) {
        const href = aMatch[1] || "";
        name = aMatch[2].replace(/<[^>]+>/g, "").replace(/\s+/g, "").trim();
        const qIdx = href.indexOf("?");
        if (qIdx !== -1) {
            const sp = new URLSearchParams(href.slice(qIdx + 1));
            bhid = sp.get("BHID") || sp.get("bhid") || "";
            b = sp.get("b") || sp.get("B") || "";
        }
    } else {
        const genMatch = tdHtml.match(/GenLink\w*\(\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"](?:\s*,\s*['"]([^'"]*)['"])?\s*\)/i);
        if (genMatch) {
            if (genMatch[3]) {
                bhid = genMatch[1];
                b = genMatch[2];
                name = genMatch[3].trim();
            } else {
                bhid = genMatch[1];
                name = genMatch[2].trim();
            }
        } else {
            name = tdHtml.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<[^>]+>/g, "").replace(/\s+/g, "").trim();
        }
    }

    if (!name || name === "--" || name === "無" || name.includes("買超券商") || name.includes("賣超券商") || name.includes("合計") || name.includes("平均")) {
        return null;
    }
    return { name, bhid, b };
}

function parseZcoHtmlCompact(html) {
    if (!html) return null;
    const plain = html.replace(/<[^>]+>/g, " ");
    const dateMatch = plain.match(/資料日期\s*[:：]\s*([0-9/\s~～\-]+)/) || plain.match(/(\d{2,4}\/\d{1,2}\/\d{1,2}(?:\s*[~～\-]\s*\d{2,4}\/\d{1,2}\/\d{1,2})?)/);
    const dt = dateMatch ? dateMatch[1].replace(/\s+/g, "").trim() : "";

    const trMatches = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
    // 壓縮陣列格式: [name, bhid, b, buyLots, sellLots, netLots, ratioPct]
    const buys = [];
    const sells = [];
    let officialBuySum = null;
    let officialSellSum = null;

    for (const tr of trMatches) {
        const trPlain = tr.replace(/<[^>]+>/g, " ");
        const tdMatches = tr.match(/<td[^>]*>[\s\S]*?<\/td>/gi) || [];
        if (tdMatches.length === 0) continue;

        if (trPlain.includes("合計買超張數") || trPlain.includes("合計賣超張數")) {
            const nums = tdMatches.map(td => parseNumClean(td)).filter(n => Number.isFinite(n));
            if (nums.length >= 2) {
                officialBuySum = Math.round(nums[0]);
                officialSellSum = -Math.abs(Math.round(nums[1]));
            }
            continue;
        }
        if (trPlain.includes("平均買超") || trPlain.includes("平均賣超") || trPlain.includes("買超券商")) {
            continue;
        }

        if (tdMatches.length >= 10) {
            const bInfo = extractBrokerFromTdHtml(tdMatches[0]);
            if (bInfo) {
                const buyL = parseNumClean(tdMatches[1]);
                const sellL = parseNumClean(tdMatches[2]);
                const rawNet = parseNumClean(tdMatches[3]);
                const ratio = parseNumClean(tdMatches[4]);
                if (Number.isFinite(buyL) && Number.isFinite(sellL)) {
                    const net = Math.round(buyL - sellL);
                    buys.push([
                        bInfo.name,
                        bInfo.bhid,
                        bInfo.b,
                        Math.round(buyL),
                        Math.round(sellL),
                        net > 0 ? net : Math.round(Math.abs(rawNet || 0)),
                        Number.isFinite(ratio) ? Number(ratio.toFixed(2)) : 0
                    ]);
                }
            }

            const sInfo = extractBrokerFromTdHtml(tdMatches[5]);
            if (sInfo) {
                const buyL = parseNumClean(tdMatches[6]);
                const sellL = parseNumClean(tdMatches[7]);
                const rawNet = parseNumClean(tdMatches[8]);
                const ratio = parseNumClean(tdMatches[9]);
                if (Number.isFinite(buyL) && Number.isFinite(sellL)) {
                    const net = Math.round(buyL - sellL);
                    sells.push([
                        sInfo.name,
                        sInfo.bhid,
                        sInfo.b,
                        Math.round(buyL),
                        Math.round(sellL),
                        net < 0 ? net : -Math.round(Math.abs(rawNet || 0)),
                        Number.isFinite(ratio) ? Number(ratio.toFixed(2)) : 0
                    ]);
                }
            }
        }
    }

    if (buys.length === 0 && sells.length === 0) return null;
    const sumBuy = officialBuySum !== null ? officialBuySum : buys.reduce((a, r) => a + r[5], 0);
    const sumSell = officialSellSum !== null ? officialSellSum : sells.reduce((a, r) => a + r[5], 0);
    return { dt, sumBuy, sumSell, buys, sells };
}

async function main() {
    console.log("🏦 開始抓取熱門主流股與產業龍頭「前 15 大真實主力買賣超分點」快照...");

    const targetSet = new Set(CORE_LEADER_CODES);
    try {
        const rawSnap = JSON.parse(await fs.readFile(MARKET_SNAP_FILE, "utf8"));
        if (Array.isArray(rawSnap?.items)) {
            // 納入全市場成交值前 90 大熱門主流股
            for (const it of rawSnap.items.slice(0, 90)) {
                if (it?.code && /^[1-9]\d{3}$/.test(String(it.code))) {
                    targetSet.add(String(it.code));
                }
            }
        }
    } catch (_) {
        console.warn("[提示] 無法讀取 market_snapshot.json，僅抓取核心龍頭股池。");
    }

    const codes = Array.from(targetSet);
    console.log(`📋 共計排入 ${codes.length} 檔重點個股（抓齊近 1 日與近 5 日前 15 大買賣超分點）...`);

    const stocksData = {};
    let successCount = 0;
    const CONCURRENCY = 6;

    for (let i = 0; i < codes.length; i += CONCURRENCY) {
        const batch = codes.slice(i, i + CONCURRENCY);
        await Promise.all(batch.map(async (code, idx) => {
            const seed = i + idx;
            const [html1d, html5d] = await Promise.all([
                fetchBig5Html(`/z/zc/zco/zco.djhtm?a=${code}&b=1`, seed),
                fetchBig5Html(`/z/zc/zco/zco.djhtm?a=${code}&b=2`, seed + 1)
            ]);
            const d1 = parseZcoHtmlCompact(html1d);
            const d5 = parseZcoHtmlCompact(html5d);
            if (d1 || d5) {
                stocksData[code] = {};
                if (d1) stocksData[code]["1"] = d1;
                if (d5) stocksData[code]["5"] = d5;
                successCount++;
            }
        }));
        if ((i + CONCURRENCY) % 30 === 0 || i + CONCURRENCY >= codes.length) {
            console.log(`  ⏳ 進度: ${Math.min(i + CONCURRENCY, codes.length)} / ${codes.length} (成功 ${successCount} 檔)`);
        }
        await new Promise(r => setTimeout(r, 180));
    }

    if (successCount < 20) {
        console.warn(`⚠️ 成功抓取檔數偏少 (${successCount} 檔)，略過覆寫以保護現有分點快照。`);
        process.exit(0);
    }

    const payload = {
        updatedAt: new Date().toISOString(),
        source: "GitHub Actions 盤後快照（永豐金/富邦/元大官方申報整張數據）",
        count: successCount,
        stocks: stocksData
    };

    await fs.writeFile(OUT_FILE, JSON.stringify(payload), "utf8");
    const stat = await fs.stat(OUT_FILE);
    console.log(`✅ 分點快照產出完成！共收錄 ${successCount} 檔熱門與龍頭股，檔案大小 ${(stat.size / 1024).toFixed(1)} KB -> ${OUT_FILE}`);
}

main().catch(err => {
    console.error("執行發生未預期錯誤:", err);
    process.exit(0);
});
