#!/usr/bin/env node
/**
 * 自動從 Riot Data Dragon 與 OP.GG 更新當前賽季的：
 *   1. traits.json（每隻棋子對應的官方羈絆 ID）
 *   2. comps.json（OP.GG 強勢推薦陣容）
 *
 * 零外部依賴，Node 20+ 可直接在本地或 GitHub Actions 執行：
 *   node scripts/update-tft-data.mjs --out data
 *
 * 內建防呆：如果 OP.GG 改版或暫時維護導致抓不到足夠資料，會保留原本的舊檔不覆蓋。
 */
import fs from "node:fs";
import path from "node:path";

const DD = "https://ddragon.leagueoflegends.com/cdn";
const VERSIONS_URL = "https://ddragon.leagueoflegends.com/api/versions.json";
const OPGG_SET_BASE = "https://op.gg/zh-tw/tft/set";
const OPGG_COMPS_URL = "https://op.gg/zh-tw/tft/meta-trends/comps";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};

const outDir = path.resolve(process.cwd(), arg("out", "client/public/data"));
const mirrorDir = arg("mirror", "");

async function fetchText(url, tries = 4) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          "user-agent": UA,
          "accept-language": "zh-TW,zh;q=0.9,en;q=0.8",
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      return await res.text();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 900 * attempt));
    }
  }
  throw lastError;
}

async function fetchJson(url, tries = 4) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const text = await fetchText(url, 1);
      const trimmed = text.trimStart();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        throw new Error(`非 JSON 回應：${trimmed.slice(0, 80)}`);
      }
      return JSON.parse(text);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 900 * attempt));
    }
  }
  throw lastError;
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

const stripTags = (html) =>
  decodeEntities(html.replace(/<svg[\s\S]*?<\/svg>/g, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

const firstMatch = (text, regex) => text.match(regex)?.[1]?.trim() ?? "";

/**
 * 支援各種 Riot 賽季棋子 ID 格式：
 *   DA_19_Ahri / DA_Garen19 / TFT20_Ahri / TFTSet20_Ahri -> "19" / "20"
 */
function detectSetNumber(championIds) {
  const counts = new Map();
  for (const id of championIds) {
    const match =
      id.match(/^TFT(?:Set)?(\d{1,2})_/i) ||
      id.match(/^DA_(\d{1,2})_/i) ||
      id.match(/(\d{2})(?:_|$)/);
    if (!match) continue;
    const num = String(Number(match[1]));
    counts.set(num, (counts.get(num) ?? 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [num, count] of counts.entries()) {
    if (count > bestCount) {
      best = num;
      bestCount = count;
    }
  }
  return best;
}

function parseOpggTraits(html, traitNames) {
  const links = [...html.matchAll(/href="\/zh-tw\/tft\/meta-trends\/champion\/([A-Za-z0-9_]+)"/g)];
  const mapping = {};
  links.forEach((link, index) => {
    const start = link.index ?? 0;
    const end = index + 1 < links.length ? links[index + 1].index ?? html.length : Math.min(html.length, start + 4000);
    const segment = html.slice(start, end);
    const spans = [...segment.matchAll(/<span[^>]*>([^<]{1,24})<\/span>/g)].map((m) => decodeEntities(m[1]).trim());
    const traits = spans.filter((text) => traitNames.has(text));
    mapping[link[1]] = Array.from(new Set(traits));
  });
  return mapping;
}

function parseOpggComps(html) {
  const articles = html.match(/<article[^>]*data-slot="tft-comp"[\s\S]*?<\/article>/g) ?? [];
  const comps = [];

  for (const block of articles) {
    const id = firstMatch(block, /data-comp-id="([^"]+)"/);
    const tier = firstMatch(block, /role="img" aria-label="([SABCD])"/);
    const name = stripTags(firstMatch(block, /<h2[^>]*>([\s\S]*?)<\/h2>/));
    const strategy = stripTags(
      firstMatch(block, /data-tft-comp-strategy="true"[^>]*>([\s\S]*?)<\/span>\s*<span[^>]*data-slot="badge"/),
    );
    const difficulty = stripTags(
      firstMatch(block, /data-tft-comp-strategy="true"[\s\S]*?<\/span>\s*<span[^>]*data-slot="badge"[^>]*>([\s\S]*?)<\/span>/),
    );
    const level = Number(firstMatch(strategy, /\s(\d)\s*$/)) || null;

    const avatarIndex = block.indexOf('data-tft-frame="avatar"');
    const traitsRegion = avatarIndex >= 0 ? block.slice(0, avatarIndex) : block;
    const traits = Array.from(traitsRegion.matchAll(/aria-label="(\d{1,2}) ([^"]{1,16})"/g)).map((match) => ({
      name: decodeEntities(match[2]).trim(),
      count: Number(match[1]),
    }));

    const unitChunks = block.split('data-tft-frame="avatar"').slice(1);
    const units = [];
    for (const chunk of unitChunks) {
      const unitId = firstMatch(chunk, /\/meta-trends\/champion\/([A-Za-z0-9_]+)/);
      if (!unitId) continue;
      const unitName = stripTags(firstMatch(chunk, /data-tft-frame="name"[^>]*>([\s\S]*?)<\/span>/));
      const order = Number(firstMatch(chunk, />\s*(1st|2nd|3rd|4th)\s*</).replace(/[^\d]/g, "")) || null;
      const items = [];
      for (const match of chunk.matchAll(
        /\/meta-trends\/item\/([A-Za-z0-9_]+)[^>]*>[\s\S]{0,240}?aria-label="([^"]+)"/g,
      )) {
        if (items.some((item) => item.id === match[1])) continue;
        items.push({ id: match[1], name: decodeEntities(match[2]).trim() });
      }
      units.push({ id: unitId, name: unitName, order, items: items.slice(0, 3) });
    }

    const text = stripTags(block);
    const stat = (regex) => {
      const value = firstMatch(text, regex);
      return value ? Number(value.replace(/,/g, "")) : null;
    };

    if (!id || !name) continue;
    comps.push({
      id,
      name,
      tier: tier || "B",
      strategy: strategy.replace(/\s*\d\s*$/, ""),
      level,
      difficulty,
      traits,
      units,
      stats: {
        avgPlace: stat(/平均排名\s*([\d.]+)/),
        pickRate: stat(/選擇率\s*([\d.]+)/),
        winRate: stat(/勝率\s*([\d.]+)%/),
        top4Rate: stat(/前四率\s*([\d.]+)%/),
        games: stat(/場\s*([\d,]+)/) ?? stat(/([\d,]+)\s*場/),
      },
    });
  }

  return comps;
}

function writeJsonIfChanged(filePath, payload, ignoreKey) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const strip = (obj) => {
        const clone = { ...obj };
        delete clone[ignoreKey];
        return JSON.stringify(clone);
      };
      if (strip(prev) === strip(payload)) {
        return false;
      }
    } catch {
      /* overwrite invalid json */
    }
  }
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return true;
}

async function main() {
  const versions = await fetchJson(VERSIONS_URL);
  const version = versions[0];
  if (!version) throw new Error("無法取得 Riot Data Dragon 最新版本");

  const base = `${DD}/${version}/data/zh_TW`;
  const [champions, traits] = await Promise.all([
    fetchJson(`${base}/tft-champion.json`),
    fetchJson(`${base}/tft-trait.json`),
  ]);

  const championIds = Object.keys(champions.data);
  const championIdSet = new Set(championIds);
  const setNumber = detectSetNumber(championIds);
  if (!setNumber) throw new Error("無法從官方棋子資料辨識當前賽季編號");

  console.log(`[update] Data Dragon ${version}, Set ${setNumber} (${championIds.length} units)`);

  // 1. 更新羈絆對照表
  try {
    const traitByName = new Map();
    Object.values(traits.data).forEach((trait) => traitByName.set(trait.name, trait.id));
    const traitNames = new Set(traitByName.keys());

    const html = await fetchText(`${OPGG_SET_BASE}/${setNumber}`);
    const raw = parseOpggTraits(html, traitNames);

    const mapping = {};
    let covered = 0;
    Object.entries(raw).forEach(([championId, names]) => {
      if (!championIdSet.has(championId)) return;
      const ids = names.map((name) => traitByName.get(name)).filter(Boolean);
      if (ids.length > 0) covered += 1;
      mapping[championId] = ids;
    });

    if (covered < 20) {
      console.warn(`[update] traits 覆蓋數過低（${covered}），保留舊檔不覆寫`);
    } else {
      const traitsPayload = {
        version,
        set: setNumber,
        updatedAt: new Date().toISOString(),
        source: `op.gg/zh-tw/tft/set/${setNumber} + Data Dragon ${version}`,
        champions: mapping,
      };
      const changed = writeJsonIfChanged(path.join(outDir, "traits.json"), traitsPayload, "updatedAt");
      if (mirrorDir) {
        fs.mkdirSync(path.resolve(process.cwd(), mirrorDir), { recursive: true });
        fs.writeFileSync(
          path.resolve(process.cwd(), mirrorDir, "traits.json"),
          `${JSON.stringify(traitsPayload)}\n`,
          "utf8",
        );
      }
      console.log(`[update] traits.json ${changed ? "已更新" : "無變動"}（${covered} 隻棋子已對應羈絆）`);
    }
  } catch (error) {
    console.warn(`[update] traits.json 更新失敗，保留舊檔：${error.message}`);
  }

  // 2. 更新 OP.GG 推薦陣容
  try {
    const html = await fetchText(OPGG_COMPS_URL);
    const patch = firstMatch(html, /(\d+\.\d+[a-z]?)版本/) || "";
    const rawComps = parseOpggComps(html);
    const comps = rawComps
      .map((comp) => ({
        ...comp,
        units: comp.units.filter((unit) => championIdSet.has(unit.id)),
      }))
      .filter((comp) => comp.units.length >= 5);

    if (comps.length < 5) {
      console.warn(`[update] 推薦陣容數量過低（${comps.length}），保留舊檔不覆寫`);
    } else {
      const compsPayload = {
        source: "OP.GG",
        set: setNumber,
        patch: patch || `S${setNumber}`,
        region: "全球",
        tierFilter: "白金+",
        generatedAt: new Date().toISOString(),
        comps,
      };
      const changed = writeJsonIfChanged(path.join(outDir, "comps.json"), compsPayload, "generatedAt");
      if (mirrorDir) {
        fs.mkdirSync(path.resolve(process.cwd(), mirrorDir), { recursive: true });
        fs.writeFileSync(
          path.resolve(process.cwd(), mirrorDir, "comps.json"),
          `${JSON.stringify(compsPayload, null, 2)}\n`,
          "utf8",
        );
      }
      console.log(`[update] comps.json ${changed ? "已更新" : "無變動"}（${comps.length} 套陣容，版本 ${patch || "未知"}）`);
    }
  } catch (error) {
    console.warn(`[update] comps.json 更新失敗，保留舊檔：${error.message}`);
  }
}

main().catch((error) => {
  console.error("[update] 執行失敗：", error);
  process.exit(1);
});
