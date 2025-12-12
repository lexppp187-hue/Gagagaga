
import { Telegraf, Markup } from 'telegraf';
import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;

if (!BOT_TOKEN || !DATABASE_URL) {
  console.error('Set BOT_TOKEN and DATABASE_URL environment variables');
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);
const pool = new Pool({ connectionString: DATABASE_URL });

// rarities / value per hour
const RARITIES: { [k: string]: number } = {
  common: 1,
  rare: 3,
  epic: 7,
  legendary: 15,
};

const PACKS: any = {
  pack_free: { cards: 5, cost: 0 },
  pack_2: { cards: 2, cost: 50 },
  pack_3: { cards: 3, cost: 100 },
  pack_10: { cards: 10, cost: 250 },
};

function randChoice<T>(arr: T[], weights?: number[]) {
  if (!weights) return arr[Math.floor(Math.random() * arr.length)];
  const sum = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * sum;
  for (let i = 0; i < arr.length; i++) {
    if (r < weights[i]) return arr[i];
    r -= weights[i];
  }
  return arr[arr.length - 1];
}

function generateCard() {
  const rarity = randChoice(Object.keys(RARITIES), [70, 20, 8, 2]);
  return { rarity, value_per_hour: RARITIES[rarity] };
}

// --- DB init ---
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      user_id BIGINT PRIMARY KEY,
      coins BIGINT DEFAULT 0,
      last_pack TIMESTAMPTZ DEFAULT '1970-01-01 00:00:00+00',
      last_claim TIMESTAMPTZ DEFAULT '1970-01-01 00:00:00+00'
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory (
      id SERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      rarity TEXT NOT NULL,
      value_per_hour INT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
}

// --- Helpers ---
async function ensureUser(userId: number) {
  await pool.query(
    'INSERT INTO users (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
    [userId]
  );
}

async function addCards(userId: number, cards: { rarity: string; value_per_hour: number }[]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const c of cards) {
      await client.query(
        'INSERT INTO inventory (user_id, rarity, value_per_hour) VALUES ($1,$2,$3)',
        [userId, c.rarity, c.value_per_hour]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function getInventory(userId: number) {
  const res = await pool.query('SELECT id, rarity, value_per_hour, created_at FROM inventory WHERE user_id=$1 ORDER BY id', [userId]);
  return res.rows;
}

async function getCoins(userId: number) {
  const res = await pool.query('SELECT coins FROM users WHERE user_id=$1', [userId]);
  return res.rows[0] ? Number(res.rows[0].coins) : 0;
}

async function changeCoins(userId: number, delta: number) {
  await pool.query('UPDATE users SET coins = coins + $1 WHERE user_id=$2', [delta, userId]);
}

async function getLastPack(userId: number) {
  const res = await pool.query('SELECT last_pack FROM users WHERE user_id=$1', [userId]);
  return res.rows[0] ? res.rows[0].last_pack : null;
}

async function setLastPack(userId: number, ts: Date) {
  await pool.query('UPDATE users SET last_pack=$1 WHERE user_id=$2', [ts.toISOString(), userId]);
}

async function getLastClaim(userId: number) {
  const res = await pool.query('SELECT last_claim FROM users WHERE user_id=$1', [userId]);
  return res.rows[0] ? res.rows[0].last_claim : null;
}

async function setLastClaim(userId: number, ts: Date) {
  await pool.query('UPDATE users SET last_claim=$1 WHERE user_id=$2', [ts.toISOString(), userId]);
}

async function transferCard(fromId: number, toId: number, cardId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await client.query('SELECT user_id FROM inventory WHERE id=$1 FOR UPDATE', [cardId]);
    if (!row.rows[0]) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'Card not found' };
    }
    if (Number(row.rows[0].user_id) !== fromId) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'You are not owner of this card' };
    }
    await client.query('UPDATE inventory SET user_id=$1 WHERE id=$2', [toId, cardId]);
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function calcAccruedCoins(userId: number) {
  const lastClaimRes = await pool.query('SELECT last_claim FROM users WHERE user_id=$1', [userId]);
  let lastClaim = lastClaimRes.rows[0] ? new Date(lastClaimRes.rows[0].last_claim) : new Date(0);
  const now = new Date();
  const seconds = (now.getTime() - lastClaim.getTime()) / 1000;
  if (seconds <= 0) return 0;
  const incomeRes = await pool.query('SELECT COALESCE(SUM(value_per_hour),0) AS s FROM inventory WHERE user_id=$1', [userId]);
  const incomePerHour = Number(incomeRes.rows[0].s || 0);
  const coins = Math.floor(incomePerHour * (seconds / 3600));
  return coins;
}

// --- Keyboards ---
function mainMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎁 Открыть бесплатный пак', 'free_pack')],
    [Markup.button.callback('🛒 Магазин паков', 'shop')],
    [Markup.button.callback('📦 Инвентарь', 'inventory')],
    [Markup.button.callback('💰 Забрать монеты', 'claim')],
  ]);
}

function shopMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('Пак x2 — 50', 'buy_pack_2')],
    [Markup.button.callback('Пак x3 — 100', 'buy_pack_3')],
    [Markup.button.callback('Пак x10 — 250', 'buy_pack_10')],
    [Markup.button.callback('⬅️ Назад', 'back')],
  ]);
}

// --- Handlers ---
bot.start(async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  await ensureUser(userId);
  await ctx.reply(
    '👋 Добро пожаловать!\\nОткрывай паки, собирай карточки, получай пассивный доход.\\nКоманды:\\n/claim — забрать накопленные монеты\\n/trade <user_id> <card_id> — отправить карту другому игроку',
    mainMenu()
  );
});

bot.action('free_pack', async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  await ensureUser(userId);
  const lastPack = await getLastPack(userId);
  const now = new Date();
  const cooldown = 30 * 60 * 1000; // 30 min ms
  if (lastPack && now.getTime() - new Date(lastPack).getTime() < cooldown) {
    const remainingMs = cooldown - (now.getTime() - new Date(lastPack).getTime());
    const mins = Math.floor(remainingMs / 60000);
    const secs = Math.floor((remainingMs % 60000) / 1000);
    return ctx.reply(`❌ Бесплатный пак будет доступен через ${mins} минут ${secs} секунд.`);
  }
  const cards = Array.from({ length: PACKS.pack_free.cards }).map(() => generateCard());
  await addCards(userId, cards);
  await setLastPack(userId, now);
  const text = '🎁 Ты открыл бесплатный пак!\\n' + cards.map((c) => `→ ${c.rarity} (+${c.value_per_hour}/ч)`).join('\\n');
  await ctx.reply(text);
});

bot.action('shop', async (ctx) => {
  await ctx.reply('🛒 Магазин паков:', shopMenu());
});

bot.action(/buy_pack_\\d+/, async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  await ensureUser(userId);
  const key = ctx.update.callback_query?.data?.replace('buy_', '') || '';
  const info = PACKS[key];
  if (!info) return ctx.reply('Неизвестный пак');
  const coins = await getCoins(userId);
  if (coins < info.cost) return ctx.reply('❌ Недостаточно монет!');
  await changeCoins(userId, -info.cost);
  const cards = Array.from({ length: info.cards }).map(() => generateCard());
  await addCards(userId, cards);
  const text = `🎉 Ты купил пак на ${info.cards} карт!\\n` + cards.map((c) => `→ ${c.rarity} (+${c.value_per_hour}/ч)`).join('\\n');
  await ctx.reply(text);
});

bot.action('inventory', async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  await ensureUser(userId);
  const rows = await getInventory(userId);
  if (!rows.length) return ctx.reply('📦 Инвентарь пуст!');
  const lines = rows.map((r: any) => `ID:${r.id} — ${r.rarity} (+${r.value_per_hour}/ч) — добавлена ${r.created_at ? new Date(r.created_at).toISOString().replace('T', ' ').substring(0, 19) : 'н/д'}`);
  const incomeRes = await pool.query('SELECT COALESCE(SUM(value_per_hour),0) AS s FROM inventory WHERE user_id=$1', [userId]);
  const income = Number(incomeRes.rows[0].s || 0);
  const coins = await getCoins(userId);
  const text = '📦 Твой инвентарь:\\n' + lines.join('\\n') + `\\n\\n💰 Всего доход: ${income} / час\\n💵 Баланс: ${coins}`;
  await ctx.reply(text);
});

bot.action('claim', async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  await ensureUser(userId);
  const coins = await calcAccruedCoins(userId);
  if (coins <= 0) return ctx.reply('Нет накопленных монет прямо сейчас.');
  await changeCoins(userId, coins);
  await setLastClaim(userId, new Date());
  const newBal = await getCoins(userId);
  await ctx.reply(`✅ Ты забрал ${coins} монет. Текущий баланс: ${newBal}`);
});

bot.action('back', async (ctx) => {
  await ctx.reply('Главное меню', mainMenu());
});

// trade command: /trade <target_user_id> <card_id>
bot.hears(/^\\/trade\\s+(\\d+)\\s+(\\d+)$/i, async (ctx) => {
  const fromId = ctx.from?.id;
  if (!fromId) return;
  const matches = ctx.message?.text?.match(/^(?:\\/trade)\\s+(\\d+)\\s+(\\d+)$/i);
  if (!matches) return;
  const targetId = Number(matches[1]);
  const cardId = Number(matches[2]);
  await ensureUser(fromId);
  await ensureUser(targetId);
  const res = await transferCard(fromId, targetId, cardId);
  if (!res.ok) return ctx.reply(`❌ Ошибка: ${res.error}`);
  await ctx.reply(`✅ Вы успешно отправили карту ${cardId} пользователю ${targetId}.`);
});

bot.command('balance', async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  await ensureUser(userId);
  const coins = await getCoins(userId);
  await ctx.reply(`💵 Ваш баланс: ${coins}`);
});

// --- Startup ---
(async () => {
  try {
    await initDb();
    await bot.launch();
    console.log('Bot started');

    // graceful shutdown
    process.once('SIGINT', () => { bot.stop('SIGINT'); pool.end(); });
    process.once('SIGTERM', () => { bot.stop('SIGTERM'); pool.end(); });
  } catch (e) {
    console.error('Startup error', e);
    process.exit(1);
  }
})();
