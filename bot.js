require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { Telegraf, Markup } = require("telegraf");

const BOT_TOKEN = process.env.BOT_TOKEN;
const API_KEY = process.env.GIFTSNIPER_API_KEY;
if (!BOT_TOKEN) throw new Error("BOT_TOKEN is required. Copy .env.example to .env and set it.");
if (!API_KEY) throw new Error("GIFTSNIPER_API_KEY is required. Get an API key from giftsniper.com/api.");

const API_BASE = "https://giftsniper.com/api/v1";
const INTERVAL = Math.max(3600, Number(process.env.SCAN_INTERVAL_SECONDS || 43200));
const DAILY_DEALS_LIMIT = Math.max(1, Number(process.env.DAILY_DEALS_LIMIT || 2));
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_COLLECTIONS = Math.max(1, Math.min(30, Number(process.env.MAX_COLLECTIONS_PER_SCAN || 1)));
const MAX_RESULTS = Math.max(1, Math.min(20, Number(process.env.MAX_RESULTS_PER_SCAN || 8)));
const STATE_FILE = process.env.STATE_FILE || "./data/state.json";
const OWNER_ID = process.env.BOT_OWNER_ID ? String(process.env.BOT_OWNER_ID) : "";
const MARKETS = (process.env.DEFAULT_MARKETS || "portals,mrkt,telegram,fragment,getgems")
  .split(",").map(x => x.trim().toLowerCase()).filter(Boolean);

const DEFAULTS = {
  minDiscountPct: Number(process.env.MIN_DISCOUNT_PCT || 8),
  minProfitTon: Number(process.env.MIN_PROFIT_TON || 0.5),
  minProfitPct: Number(process.env.MIN_PROFIT_PCT || 5),
  maxCollections: MAX_COLLECTIONS,
  markets: MARKETS,
  enabled: true,
  chats: [],
  sent: [],
  lastScanAt: null,
  resourceCacheAt: null,
  cachedCollections: null,
  cachedFeeMap: null,
  dealScanDay: null,
  dealScansToday: 0
};

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return { ...DEFAULTS, ...s, chats: s.chats || [], sent: s.sent || [] };
  } catch { return { ...DEFAULTS }; }
}
let state = loadState();
function saveState() {
  fs.mkdirSync(path.dirname(path.resolve(STATE_FILE)), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}
const bot = new Telegraf(BOT_TOKEN);

function allowed(ctx) {
  if (OWNER_ID && String(ctx.from?.id) !== OWNER_ID) {
    ctx.reply("⛔ Этот экземпляр GIFT SNIPER закрыт для посторонних.");
    return false;
  }
  return true;
}
async function api(endpoint, params = {}) {
  const url = new URL(API_BASE + endpoint);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const res = await fetch(url, { headers: { "x-api-key": API_KEY }, signal: AbortSignal.timeout(20000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    const detail = body.error || body.message || `HTTP ${res.status}`;
    throw new Error(`${endpoint}: ${detail}`);
  }
  return body;
}
const num = (v, d = 0) => Number.isFinite(Number(v)) ? Number(v) : d;
const fmt = (v, digits = 3) => num(v).toLocaleString("ru-RU", { maximumFractionDigits: digits });
const marketName = m => ({portals:"Portals",mrkt:"MRKT",telegram:"Telegram",fragment:"Fragment",getgems:"Getgems"}[m] || m);
const keyFor = d => `${d.coll || ""}:${d.n}:${d.market}:${d.price}`;

async function getResources() {
  const cacheFresh = state.resourceCacheAt &&
    (Date.now() - new Date(state.resourceCacheAt).getTime() < CACHE_TTL_MS) &&
    Array.isArray(state.cachedCollections) && state.cachedFeeMap;
  if (cacheFresh) {
    return { collections: state.cachedCollections, feeMap: state.cachedFeeMap };
  }
  const [collectionData, feeData] = await Promise.all([api("/collections"), api("/fees")]);
  state.cachedCollections = collectionData.collections || [];
  state.cachedFeeMap = feeData.markets || {};
  state.resourceCacheAt = new Date().toISOString();
  saveState();
  return { collections: state.cachedCollections, feeMap: state.cachedFeeMap };
}
function reserveDailyDealsScan() {
  const today = new Date().toISOString().slice(0, 10);
  if (state.dealScanDay !== today) {
    state.dealScanDay = today;
    state.dealScansToday = 0;
  }
  if (state.dealScansToday >= DAILY_DEALS_LIMIT) {
    throw new Error(`Дневной лимит поиска исчерпан (${DAILY_DEALS_LIMIT} запроса /deals). Следующая автоматическая проверка будет по расписанию.`);
  }
  state.dealScansToday += 1;
  saveState();
}
function estimate(d, feeMap) {
  const buy = num(d.price);
  const reference = num(d.next_price);
  if (!(buy > 0 && reference > buy)) return null;
  const market = feeMap[d.next_market || d.market] || {};
  const pct = num(market.sale_commission_pct, 0) / 100;
  const withdraw = num(market.gift_withdrawal_fee_ton, 0);
  const gross = reference - buy;
  const netSell = reference * (1 - pct) - withdraw;
  const profit = netSell - buy;
  const profitPct = profit / buy * 100;
  return { buy, reference, gross, profit, profitPct, feePct: pct * 100, withdraw, sellMarket: d.next_market || d.market };
}
async function scan() {
  const { collections: allCollections, feeMap } = await getResources();
  reserveDailyDealsScan();
  const collections = allCollections
    .filter(c => c.coll && num(c.listed) > 0)
    .sort((a,b) => num(b.volume_7d) - num(a.volume_7d))
    .slice(0, state.maxCollections);
  const found = [];
  for (const c of collections) {
    try {
      const data = await api("/deals", { coll: c.coll, min_discount: state.minDiscountPct });
      for (const d of (data.deals || [])) {
        const enriched = { ...d, coll: c.coll, collectionName: c.name || c.coll };
        if (!state.markets.includes(String(d.market).toLowerCase())) continue;
        const calc = estimate(enriched, feeMap);
        if (!calc) continue;
        if (calc.profit >= state.minProfitTon && calc.profitPct >= state.minProfitPct) {
          found.push({ ...enriched, calc });
        }
      }
    } catch (e) { console.error("Collection scan failed:", c.coll, e.message); }
  }
  found.sort((a,b) => b.calc.profitPct - a.calc.profitPct);
  state.lastScanAt = new Date().toISOString();
  saveState();
  return found;
}
function renderDeal(d) {
  const c = d.calc;
  const traits = [d.model, d.backdrop, d.symbol].filter(Boolean).join(" · ");
  const url = d.url || `https://giftsniper.com/${encodeURIComponent(d.coll)}`;
  return [
    `🎯 <b>${escapeHtml(d.collectionName)} #${escapeHtml(d.n)}</b>`,
    traits ? `<i>${escapeHtml(traits)}</i>` : "",
    `Покупка: <b>${fmt(c.buy)} TON</b> · ${marketName(d.market)}`,
    `Ориентир продажи: <b>${fmt(c.reference)} TON</b> · ${marketName(c.sellMarket)}`,
    `Комиссия продажи: ${fmt(c.feePct,2)}%${c.withdraw ? ` + вывод ${fmt(c.withdraw)} TON` : ""}`,
    `Чистая оценка: <b>${c.profit >= 0 ? "+" : ""}${fmt(c.profit)} TON (${fmt(c.profitPct,1)}%)</b>`,
    `Скидка к следующему лоту: ${fmt(d.discount_pct,1)}%`,
    `<a href="${escapeAttr(url)}">Открыть лот</a>`,
    `⚠️ Это оценка по листингам, не гарантия продажи по этой цене.`
  ].filter(Boolean).join("\n");
}
function escapeHtml(s) { return String(s ?? "").replace(/[&<>]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;"}[c])); }
function escapeAttr(s) { return String(s ?? "").replace(/["<>]/g, ""); }

async function sendDeals(chatId, deals, onlyNew = false) {
  let sentCount = 0;
  for (const d of deals.slice(0, MAX_RESULTS)) {
    const k = keyFor(d);
    if (onlyNew && state.sent.includes(k)) continue;
    await bot.telegram.sendMessage(chatId, renderDeal(d), { parse_mode: "HTML", disable_web_page_preview: true });
    state.sent.push(k);
    sentCount++;
  }
  state.sent = state.sent.slice(-5000);
  saveState();
  return sentCount;
}
async function scanAndNotify() {
  if (!state.enabled || state.chats.length === 0) return;
  try {
    const deals = await scan();
    for (const chatId of state.chats) {
      const count = await sendDeals(chatId, deals, true);
      if (count) console.log(`Sent ${count} signals to ${chatId}`);
    }
  } catch (e) {
    console.error("Scan error:", e.message);
    for (const chatId of state.chats) {
      try { await bot.telegram.sendMessage(chatId, `⚠️ Ошибка сканирования: ${escapeHtml(e.message)}`); } catch {}
    }
  }
}

bot.start(async ctx => {
  if (!allowed(ctx)) return;
  if (!state.chats.includes(ctx.chat.id)) state.chats.push(ctx.chat.id);
  saveState();
  await ctx.reply(
    "🎯 <b>GIFT SNIPER запущен</b>\n\nЯ отслеживаю Portals, MRKT, Telegram, Fragment и Getgems через агрегированные данные GiftSniper.\n\n" +
    "Команды:\n/scan — проверить рынок сейчас\n/settings — текущие фильтры\n/minprofit 1 — минимум прибыли в TON\n/minpct 7 — минимум доходности в %\n/discount 10 — минимальная скидка к следующему лоту\n/collections 12 — сколько коллекций проверять\n/markets — список рынков\n/pause — остановить уведомления\n/resume — включить уведомления\n/status — состояние бота\n\n<b>Важно:</b> бот не покупает и не продаёт подарки.",
    { parse_mode: "HTML" }
  );
});
bot.command("scan", async ctx => {
  if (!allowed(ctx)) return;
  await ctx.reply("🔎 Сканирую коллекции. Это может занять некоторое время…");
  try {
    const deals = await scan();
    if (!deals.length) return ctx.reply("Пока нет лотов, проходящих все фильтры. Попробуй снизить пороги.");
    const count = await sendDeals(ctx.chat.id, deals, false);
    await ctx.reply(`Готово. Подходящих сигналов: ${deals.length}. Показано: ${count}.`);
  } catch (e) { await ctx.reply(`Не удалось завершить сканирование: ${e.message}`); }
});
bot.command("settings", ctx => {
  if (!allowed(ctx)) return;
  ctx.reply(
    `⚙️ <b>Фильтры GIFT SNIPER</b>\nСкидка: ${fmt(state.minDiscountPct,1)}%\nМинимальная чистая прибыль: ${fmt(state.minProfitTon)} TON\nМинимальная доходность: ${fmt(state.minProfitPct,1)}%\nКоллекций за проход: ${state.maxCollections}\nРынки: ${state.markets.map(marketName).join(", ")}\nИнтервал: ${INTERVAL} сек.`,
    { parse_mode: "HTML" }
  );
});
bot.command("minprofit", ctx => {
  if (!allowed(ctx)) return;
  const v = num(ctx.message.text.split(/\s+/)[1], NaN);
  if (!(v >= 0 && v <= 100000)) return ctx.reply("Формат: /minprofit 1");
  state.minProfitTon = v; saveState(); ctx.reply(`Минимальная чистая прибыль: ${fmt(v)} TON`);
});
bot.command("minpct", ctx => {
  if (!allowed(ctx)) return;
  const v = num(ctx.message.text.split(/\s+/)[1], NaN);
  if (!(v >= 0 && v <= 500)) return ctx.reply("Формат: /minpct 7");
  state.minProfitPct = v; saveState(); ctx.reply(`Минимальная доходность: ${fmt(v,1)}%`);
});
bot.command("discount", ctx => {
  if (!allowed(ctx)) return;
  const v = num(ctx.message.text.split(/\s+/)[1], NaN);
  if (!(v >= 1 && v <= 90)) return ctx.reply("Формат: /discount 10");
  state.minDiscountPct = v; saveState(); ctx.reply(`Минимальная скидка: ${fmt(v,1)}%`);
});
bot.command("collections", ctx => {
  if (!allowed(ctx)) return;
  const v = num(ctx.message.text.split(/\s+/)[1], NaN);
  if (!(v >= 1 && v <= 30)) return ctx.reply("Формат: /collections 12 (от 1 до 30)");
  state.maxCollections = v; saveState(); ctx.reply(`Теперь проверяю до ${v} коллекций за проход.`);
});
bot.command("markets", ctx => {
  if (!allowed(ctx)) return;
  ctx.reply(`Отслеживаемые рынки: ${state.markets.map(marketName).join(", ")}`);
});
bot.command("pause", ctx => {
  if (!allowed(ctx)) return;
  state.enabled = false; saveState(); ctx.reply("⏸ Уведомления приостановлены. /resume — включить.");
});
bot.command("resume", ctx => {
  if (!allowed(ctx)) return;
  state.enabled = true;
  if (!state.chats.includes(ctx.chat.id)) state.chats.push(ctx.chat.id);
  saveState(); ctx.reply("▶️ Уведомления включены.");
});
bot.command("status", async ctx => {
  if (!allowed(ctx)) return;
  try {
    const me = await api("/me");
    const today = new Date().toISOString().slice(0, 10);
    const used = state.dealScanDay === today ? state.dealScansToday : 0;
    ctx.reply(`🟢 Бот работает\nУведомления: ${state.enabled ? "включены" : "пауза"}\nПодписчиков: ${state.chats.length}\nПоследний проход: ${state.lastScanAt || "ещё не запускался"}\nПроверок /deals сегодня: ${used}/${DAILY_DEALS_LIMIT}\nAPI: ${me.plan || "доступен"} · осталось ${me.units_left ?? "?"} единиц`);
  } catch (e) { ctx.reply(`Бот работает, но API недоступен: ${e.message}`); }
});
bot.catch((err, ctx) => console.error(`Telegram error for ${ctx.updateType}:`, err));

(async () => {
  await bot.launch();
  console.log("GIFT SNIPER bot started");
  const scheduleNextScan = () => setTimeout(async () => {
    await scanAndNotify();
    scheduleNextScan();
  }, INTERVAL * 1000);
  setTimeout(async () => {
    await scanAndNotify();
    scheduleNextScan();
  }, 5000);
})();
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
