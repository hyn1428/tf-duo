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
const OPGG_CHALLENGER_URL = "https://op.gg/zh-tw/tft/challenger-picks";
const FALLBACK_COMP_DETAIL_ACTION = "705512845752d981b8615faffd84575bd437eb168c";
const METATFT_LOOKUP_URL = (setNumber) =>
  `https://data.metatft.com/lookups/TFTSet${setNumber}_latest_zh_tw.json`;
const CDRAGON_PLANNER_URL =
  "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/tftchampions-teamplanner.json";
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

/**
 * 抓取當前賽季每隻棋子的官方 Team Planner 十六進位編碼（供「選擇即複製遊戲陣容代碼」使用）。
 * 優先使用 MetaTFT 當季 lookup，備援使用 CommunityDragon tftchampions-teamplanner.json。
 */
async function fetchPlannerCodes(setNumber, championIdSet) {
  const codes = {};
  try {
    const lookup = await fetchJson(METATFT_LOOKUP_URL(setNumber), 2);
    const list = Array.isArray(lookup?.units) ? lookup.units : [];
    for (const unit of list) {
      const id = unit?.apiName;
      const rawCode = unit?.code;
      if (!id || !championIdSet.has(id) || rawCode === null || rawCode === undefined) continue;
      if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
        codes[id] = rawCode.toString(16).toLowerCase().padStart(rawCode > 0xff ? 3 : 2, "0");
      } else if (typeof rawCode === "string" && /^[0-9a-f]{2,3}$/i.test(rawCode.trim())) {
        codes[id] = rawCode.trim().toLowerCase();
      }
    }
    if (Object.keys(codes).length >= 20) {
      return codes;
    }
  } catch (error) {
    console.warn(`[update] MetaTFT plannerCodes 抓取失敗，改試備援：${error.message}`);
  }

  try {
    const cdragon = await fetchJson(CDRAGON_PLANNER_URL, 2);
    const entries = cdragon?.[`TFTSet${setNumber}`];
    if (Array.isArray(entries)) {
      const maxVal = entries.reduce(
        (max, entry) => (typeof entry?.team_planner_code === "number" ? Math.max(max, entry.team_planner_code) : max),
        0,
      );
      const width = maxVal > 0xff ? 3 : 2;
      for (const entry of entries) {
        const id = entry?.character_id;
        const num = entry?.team_planner_code;
        if (!id || !championIdSet.has(id) || typeof num !== "number" || num <= 0) continue;
        codes[id] = num.toString(16).toLowerCase().padStart(width, "0");
      }
    }
  } catch (error) {
    console.warn(`[update] CommunityDragon plannerCodes 備援抓取失敗：${error.message}`);
  }

  return codes;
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

function decodeNextRsc(html) {
  const pushes = [...html.matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g)];
  let out = "";
  for (const m of pushes) {
    try {
      out += JSON.parse(`"${m[1]}"`);
    } catch {
      /* skip malformed chunk */
    }
  }
  return out;
}

function extractBalancedJson(text, startIdx) {
  const opener = text[startIdx];
  const closer = opener === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === opener) depth += 1;
      else if (ch === closer) {
        depth -= 1;
        if (depth === 0) return text.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

async function findCompDetailActionId(html) {
  const scripts = [...html.matchAll(/src="([^"]*chunks\/[^"]*\.js)"/g)].map((m) => m[1]);
  // Check the larger/route chunks in parallel batches to find getTftTierListCompDetailAction
  for (let i = 0; i < scripts.length; i += 8) {
    const batch = scripts.slice(i, i + 8);
    const found = await Promise.all(
      batch.map(async (src) => {
        try {
          const url = src.startsWith("http") ? src : `https://op.gg${src.startsWith("/") ? src : `/${src}`}`;
          const js = await fetchText(url, 1);
          const m = js.match(/createServerReference\)\("([a-f0-9]{20,64})"[^)]*"getTftTierListCompDetailAction"/);
          return m ? m[1] : null;
        } catch {
          return null;
        }
      }),
    );
    const hit = found.find(Boolean);
    if (hit) return hit;
  }
  return FALLBACK_COMP_DETAIL_ACTION;
}

async function fetchOpggCompDetail(actionId, compId, revision) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(OPGG_CHALLENGER_URL, {
        method: "POST",
        headers: {
          "user-agent": UA,
          "accept-language": "zh-TW,zh;q=0.9,en;q=0.8",
          accept: "text/x-component",
          "content-type": "text/plain;charset=UTF-8",
          "next-action": actionId,
          origin: "https://op.gg",
          referer: OPGG_CHALLENGER_URL,
        },
        body: JSON.stringify(["zh-tw", compId, revision]),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const line = text.split("\n").find((l) => l.startsWith("1:"));
      if (!line) throw new Error("Missing flight payload line 1:");
      const parsed = JSON.parse(line.slice(2));
      if (parsed?.comp) return parsed.comp;
    } catch {
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  return null;
}

function parseBoardUnits(rawBoard, itemCatalog, championIdSet) {
  const units = [];
  for (const cell of rawBoard ?? []) {
    const champ = cell?.champion;
    const id = champ?.apiName;
    if (!id || !championIdSet.has(id)) continue;
    const row = typeof cell?.hex?.row === "number" ? cell.hex.row : 0;
    const col = typeof cell?.hex?.col === "number" ? cell.hex.col : 0;
    const resolved = Array.isArray(cell?.resolvedItems) && cell.resolvedItems.length > 0
      ? cell.resolvedItems.map((it) => ({
          id: it.apiName || it.key || "",
          name: it.name || "",
          ...(it.imageUrl ? { imageUrl: it.imageUrl } : {}),
        }))
      : (cell?.items ?? [])
          .map((key) => {
            const it = itemCatalog.get(key);
            if (!it) return null;
            return {
              id: it.apiName || it.key || key,
              name: it.name || key,
              ...(it.imageUrl ? { imageUrl: it.imageUrl } : {}),
            };
          })
          .filter(Boolean);
    units.push({
      id,
      name: champ.name || id,
      cost: Number(champ.cost) || 1,
      row,
      col,
      stars: Number(cell?.stars) || 2,
      ...(cell?.carry ? { carry: true } : {}),
      ...(cell?.primary ? { primary: true } : {}),
      items: resolved.slice(0, 3),
    });
  }
  return units;
}

function parseActiveTraits(rawTraits) {
  return (rawTraits ?? [])
    .filter((t) => t && t.name && Number(t.count) > 0)
    .map((t) => ({
      name: t.name,
      count: Number(t.count),
      ...(typeof t.style === "number" ? { style: t.style } : {}),
      ...(t.imageUrl ? { imageUrl: t.imageUrl } : {}),
    }));
}

async function fetchOpggChallengerComps(championIdSet, championNameById) {
  const html = await fetchText(OPGG_CHALLENGER_URL);
  const rsc = decodeNextRsc(html);
  const revision = firstMatch(rsc, /"revision":"([^"]+)"/);
  const patch = firstMatch(rsc, /"patch":"([^"]+)"/);

  // Extract comps list
  const compsMatch = rsc.match(/"comps":\[/);
  if (!compsMatch) throw new Error("challenger-picks 找不到 comps 列表");
  const compsList = JSON.parse(extractBalancedJson(rsc, compsMatch.index + compsMatch[0].length - 1));

  // Extract augments catalog
  const augmentCatalog = new Map();
  const augMatch = rsc.match(/"augments":\[/);
  if (augMatch) {
    try {
      const arr = JSON.parse(extractBalancedJson(rsc, augMatch.index + augMatch[0].length - 1));
      for (const a of arr) {
        if (a?.key) {
          augmentCatalog.set(a.key, {
            key: a.key,
            name: a.name || a.key,
            imageUrl: a.imageUrl || "",
            rarity: typeof a.rarity === "number" ? a.rarity : 1,
          });
        }
      }
    } catch {
      /* ignore */
    }
  }

  // Extract TFT items catalog (skip GNB menu "items" array by looking for TFT_Item or apiName)
  const itemCatalog = new Map();
  for (const m of rsc.matchAll(/"items":\[/g)) {
    const snippet = rsc.slice(m.index, m.index + 320);
    if (!snippet.includes('"apiName"') && !snippet.includes('"composition"')) continue;
    try {
      const arr = JSON.parse(extractBalancedJson(rsc, m.index + m[0].length - 1));
      for (const it of arr) {
        if (it?.key) {
          itemCatalog.set(it.key, {
            key: it.key,
            apiName: it.apiName || it.key,
            name: it.name || it.key,
            imageUrl: it.imageUrl || "",
          });
        }
      }
      if (itemCatalog.size > 30) break;
    } catch {
      /* continue */
    }
  }

  const actionId = await findCompDetailActionId(html);
  console.log(
    `[update] OP.GG challenger-picks: ${compsList.length} 套陣容，patch=${patch}，裝備字典 ${itemCatalog.size}、增幅字典 ${augmentCatalog.size}`,
  );

  // Fetch details with bounded concurrency (6)
  const details = new Array(compsList.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < compsList.length) {
      const idx = cursor;
      cursor += 1;
      const summary = compsList[idx];
      details[idx] = await fetchOpggCompDetail(actionId, summary.id, revision);
    }
  };
  await Promise.all(Array.from({ length: 6 }, () => worker()));

  const comps = [];
  for (let i = 0; i < compsList.length; i += 1) {
    const summary = compsList[i];
    const detail = details[i];
    if (!detail) continue;

    const defaultBoard = parseBoardUnits(detail.board, itemCatalog, championIdSet);
    if (defaultBoard.length < 4) continue;

    const defaultTraits = parseActiveTraits(detail.activeTraits);
    const boards = [
      {
        id: "default",
        label: "預設",
        traits: defaultTraits,
        board: defaultBoard,
      },
    ];

    for (const pb of detail.pivot_boards ?? []) {
      const pbUnits = parseBoardUnits(pb.board, itemCatalog, championIdSet);
      if (pbUnits.length < 4) continue;
      boards.push({
        id: String(pb.id || boards.length),
        label: pb.label || `變體 ${boards.length}`,
        traits: parseActiveTraits(pb.activeTraits),
        board: pbUnits,
      });
    }

    // Build flat units array sorted by carry/primary/items/cost for overlay & compact list compatibility
    const orderedUnits = [...defaultBoard].sort((a, b) => {
      const score = (u) => (u.primary ? 30 : 0) + (u.carry ? 20 : 0) + (u.items.length > 0 ? 10 : 0);
      return score(b) - score(a) || b.stars - a.stars || b.cost - a.cost;
    });
    let carryRank = 1;
    const flatUnits = orderedUnits.map((u) => {
      let order = null;
      if (u.primary || u.carry || (u.items.length >= 2 && carryRank <= 3)) {
        order = carryRank;
        carryRank += 1;
      }
      return {
        id: u.id,
        name: u.name,
        order,
        items: u.items.map((it) => ({ id: it.id, name: it.name })),
      };
    });

    // Flatten recommended augments with catalog lookup
    const flatAugments = [];
    const seenAug = new Set();
    (detail.augments ?? []).forEach((group, tierIndex) => {
      const arr = Array.isArray(group) ? group : [];
      for (const entry of arr) {
        const key = typeof entry === "string" ? entry : entry?.key;
        if (!key || seenAug.has(key)) continue;
        seenAug.add(key);
        const meta = augmentCatalog.get(key);
        flatAugments.push({
          key,
          name: meta?.name || key,
          imageUrl: meta?.imageUrl || "",
          rarity: meta?.rarity ?? 1,
          tierIndex,
        });
      }
    });

    // Core items
    const coreItems = (detail.core_items ?? [])
      .map((key) => {
        const meta = itemCatalog.get(key);
        if (!meta) return null;
        return { key, name: meta.name, imageUrl: meta.imageUrl };
      })
      .filter(Boolean);

    // Item priority rows: [0]=components, [1]=artifacts, [2]=emblems, [3]=radiant
    const parseItemRow = (row) =>
      (Array.isArray(row) ? row : [])
        .map((tok) => {
          if (tok?.type === "op") {
            return { type: "op", value: tok.value || ">" };
          }
          if (tok?.type === "item" && tok.key) {
            const meta = itemCatalog.get(tok.key);
            return {
              type: "item",
              key: tok.key,
              name: meta?.name || tok.key,
              imageUrl: meta?.imageUrl || "",
            };
          }
          return null;
        })
        .filter(Boolean);

    const rawItemPriority = Array.isArray(detail.item_priority) ? detail.item_priority : [];
    const itemRows = {
      components: parseItemRow(rawItemPriority[0]),
      artifacts: parseItemRow(rawItemPriority[1]),
      emblems: parseItemRow(rawItemPriority[2]),
      radiant: parseItemRow(rawItemPriority[3]),
    };

    const unlockChampions = (detail.unlockChampions ?? [])
      .filter((u) => u?.apiName && championIdSet.has(u.apiName))
      .map((u) => ({
        id: u.apiName,
        name: championNameById.get(u.apiName) || u.apiName,
        conditions: Array.isArray(u.conditions) ? u.conditions.filter(Boolean) : [],
      }));

    const costFocus = Array.isArray(detail.cost_focus)
      ? detail.cost_focus.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [];
    const strategy = detail.is_reroll
      ? costFocus[0]
        ? `${costFocus[0]}費重抽`
        : "重抽"
      : costFocus[0]
        ? `${costFocus[0]}費營運`
        : "營運";

    comps.push({
      id: String(detail.id ?? summary.id),
      name: detail.title || summary.title,
      tier: detail.tierLabel || summary.tierLabel || "B",
      strategy,
      level: null,
      difficulty: "",
      traits: defaultTraits.map((t) => ({ name: t.name, count: t.count })),
      units: flatUnits,
      stats: {
        avgPlace: null,
        pickRate: null,
        winRate: null,
        top4Rate: null,
        games: null,
      },
      guide: {
        summary: detail.summary || "",
        damageType: detail.damage_type || summary.damage_type || "",
        isReroll: Boolean(detail.is_reroll),
        costFocus,
        boards,
        augmentGuide: detail.augment_guide || "",
        augmentPriority: Array.isArray(detail.augment_priority) ? detail.augment_priority : [],
        augments: flatAugments,
        coreItems,
        itemRows,
        unlockChampions,
      },
    });
  }

  return { patch, comps };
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
  const championNameById = new Map(Object.values(champions.data).map((c) => [c.id, c.name]));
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
      let plannerCodes = await fetchPlannerCodes(setNumber, championIdSet);
      if (Object.keys(plannerCodes).length < 20) {
        // Preserve previous plannerCodes if upstream hasn't published them yet.
        try {
          const existing = JSON.parse(fs.readFileSync(path.join(outDir, "traits.json"), "utf8"));
          if (existing?.set === setNumber && existing?.plannerCodes) {
            plannerCodes = existing.plannerCodes;
          }
        } catch {
          /* ignore */
        }
      }
      const traitsPayload = {
        version,
        set: setNumber,
        updatedAt: new Date().toISOString(),
        source: `op.gg/zh-tw/tft/set/${setNumber} + Data Dragon ${version}`,
        champions: mapping,
        ...(Object.keys(plannerCodes).length > 0 ? { plannerCodes } : {}),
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
      console.log(
        `[update] traits.json ${changed ? "已更新" : "無變動"}（${covered} 隻棋子已對應羈絆，${Object.keys(plannerCodes).length} 隻含遊戲陣容代碼）`,
      );
    }
  } catch (error) {
    console.warn(`[update] traits.json 更新失敗，保留舊檔：${error.message}`);
  }

  // 2. 更新 OP.GG 推薦陣容
  try {
    let patch = "";
    let comps = [];
    let sourceLabel = "OP.GG 菁英推薦";

    try {
      const challenger = await fetchOpggChallengerComps(championIdSet, championNameById);
      patch = challenger.patch;
      comps = challenger.comps;
    } catch (err) {
      console.warn(`[update] challenger-picks 抓取失敗，改用 meta-trends 備援：${err.message}`);
    }

    if (comps.length < 5) {
      sourceLabel = "OP.GG";
      const html = await fetchText(OPGG_COMPS_URL);
      patch = firstMatch(html, /(\d+\.\d+[a-z]?)版本/) || "";
      const rawComps = parseOpggComps(html);
      comps = rawComps
        .map((comp) => ({
          ...comp,
          units: comp.units.filter((unit) => championIdSet.has(unit.id)),
        }))
        .filter((comp) => comp.units.length >= 5);
    }

    if (comps.length < 5) {
      console.warn(`[update] 推薦陣容數量過低（${comps.length}），保留舊檔不覆寫`);
    } else {
      const compsPayload = {
        source: sourceLabel,
        set: setNumber,
        patch: patch || `S${setNumber}`,
        region: "全球",
        tierFilter: sourceLabel === "OP.GG 菁英推薦" ? "菁英推薦" : "白金+",
        generatedAt: new Date().toISOString(),
        comps,
      };
      const changed = writeJsonIfChanged(path.join(outDir, "comps.json"), compsPayload, "generatedAt");
      if (mirrorDir) {
        fs.mkdirSync(path.resolve(process.cwd(), mirrorDir), { recursive: true });
        fs.writeFileSync(
          path.resolve(process.cwd(), mirrorDir, "comps.json"),
          `${JSON.stringify(compsPayload)}\n`,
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
