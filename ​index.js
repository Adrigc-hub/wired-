const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ChannelType,
  MessageFlags
} = require('discord.js');

const TOKEN = process.env.TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;

if (!TOKEN || !CLIENT_ID) {
  console.error('Falta TOKEN o CLIENT_ID en las variables de entorno.');
  process.exit(1);
}

process.on('unhandledRejection', (err) => {
  console.error('UnhandledRejection:', err);
});
process.on('uncaughtException', (err) => {
  console.error('UncaughtException:', err);
});

const DATA_FILE = path.join(__dirname, 'bot_data.json');
const ECONOMY_BACKUP_FILE = path.join(__dirname, 'economy_backup.json');
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const STARTING_BALANCE = 1000n;
const DAILY_REWARD = 500n;
const DAILY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DUEL_TIMEOUT_MS = 60 * 1000;
const POOLBET_DURATION_MS = 60 * 1000;
const LOAN_INTEREST_INTERVAL_MS = 5 * 60 * 1000;
const LOAN_DURATION_MS = 60 * 60 * 1000;
const GAMBLING_BAN_MS = 24 * 60 * 60 * 1000;
const BLACKLIST_ROLE_NAME = 'black listed from gambling';

function parseBigIntAmount(rawInput) {
  if (typeof rawInput === 'bigint') return rawInput >= 0n ? rawInput : null;
  if (typeof rawInput === 'number') {
    if (!Number.isFinite(rawInput) || rawInput < 0) return null;
    return BigInt(Math.floor(rawInput));
  }
  const clean = String(rawInput ?? '').replace(/[,\s_]/g, '').trim();
  if (!/^\d+$/.test(clean)) return null;
  try {
    return BigInt(clean);
  } catch {
    return null;
  }
}

function formatCoins(val) {
  const bi = parseBigIntAmount(val) ?? 0n;
  const s = bi.toString();
  if (s.length <= 36) {
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  return s;
}

function multiplyBigIntPercent(amountBig, num, den) {
  return (amountBig * BigInt(num)) / BigInt(den);
}

function createDefaultState() {
  return {
    grantedUsers: [],
    videoConfigs: {},
    reactionPanels: {},
    autoRoles: {},
    economy: {},
    loans: {},
    gamblingBlacklist: {},
    managedRoles: {}
  };
}

function loadBackupEconomy() {
  try {
    if (fs.existsSync(ECONOMY_BACKUP_FILE)) {
      const raw = JSON.parse(fs.readFileSync(ECONOMY_BACKUP_FILE, 'utf8'));
      if (raw && typeof raw === 'object') return raw;
    }
  } catch (err) {
    console.error('Error loading economy_backup.json:', err);
  }
  return {};
}

function loadState() {
  const backupEcon = loadBackupEconomy();
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      const mergedEconomy = {
        ...backupEcon,
        ...(raw.economy && typeof raw.economy === 'object' ? raw.economy : {})
      };
      return {
        grantedUsers: Array.isArray(raw.grantedUsers) ? raw.grantedUsers : [],
        videoConfigs: raw.videoConfigs && typeof raw.videoConfigs === 'object' ? raw.videoConfigs : {},
        reactionPanels: raw.reactionPanels && typeof raw.reactionPanels === 'object' ? raw.reactionPanels : {},
        autoRoles: raw.autoRoles && typeof raw.autoRoles === 'object' ? raw.autoRoles : {},
        economy: mergedEconomy,
        loans: raw.loans && typeof raw.loans === 'object' ? raw.loans : {},
        gamblingBlacklist:
          raw.gamblingBlacklist && typeof raw.gamblingBlacklist === 'object' ? raw.gamblingBlacklist : {},
        managedRoles: raw.managedRoles && typeof raw.managedRoles === 'object' ? raw.managedRoles : {}
      };
    }
  } catch (err) {
    console.error('Error loading bot_data.json:', err);
  }
  const def = createDefaultState();
  def.economy = backupEcon;
  return def;
}

const persistedState = loadState();

function saveEconomyBackup() {
  try {
    fs.writeFileSync(ECONOMY_BACKUP_FILE, JSON.stringify(persistedState.economy, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving economy_backup.json:', err);
  }
}

function saveState() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(persistedState, null, 2), 'utf8');
    saveEconomyBackup();
  } catch (err) {
    console.error('Error saving bot_data.json:', err);
  }
}

const grantedCommandUsers = new Set(persistedState.grantedUsers);
const rrWizardSessions = new Map();
const activeDuels = new Map();
const activePoolBets = new Map();
const snipeStore = new Map();
const offlineGamblingSessions = new Map();

const ALLOWED_STAFF_ROLES = ['co owner', 'owner', 'staff', 'control', "kurixxa's helper"];
const OP_DISCORD_PERMS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels
];

function syncGrantedUsersToState() {
  persistedState.grantedUsers = Array.from(grantedCommandUsers);
  saveState();
}

async function fetchFreshMember(guild, userId) {
  if (!guild || !userId) return null;
  const cached = guild.members.cache.get(userId);
  if (cached) return cached;
  return guild.members.fetch(userId).catch(() => null);
}

function hasStaffRoleName(member) {
  if (!member || !member.roles || !member.roles.cache) return false;
  return member.roles.cache.some((role) =>
    ALLOWED_STAFF_ROLES.includes(String(role.name || '').toLowerCase().trim())
  );
}

function hasOpDiscordPermission(member) {
  if (!member || !member.permissions) return false;
  return OP_DISCORD_PERMS.some((perm) => member.permissions.has(perm));
}

function isStaff(member) {
  if (!member) return false;
  if (member.guild && member.guild.ownerId === member.id) return true;
  return hasStaffRoleName(member) || hasOpDiscordPermission(member);
}

function canUseRestrictedCommands(member, userId) {
  if (grantedCommandUsers.has(userId)) return true;
  return isStaff(member);
}

function canModifyProtectedRole(member, targetRole) {
  if (!member || !targetRole) return false;
  if (!member.roles || !member.roles.cache) return false;
  const hasExact = member.roles.cache.has(targetRole.id);
  const hasHigher = member.roles.highest && member.roles.highest.position > targetRole.position;
  return hasExact || hasHigher;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getUserEconomy(userId) {
  if (!persistedState.economy[userId] || typeof persistedState.economy[userId] !== 'object') {
    persistedState.economy[userId] = {
      balance: STARTING_BALANCE.toString(),
      lastDaily: 0,
      luckPercent: null,
      godMode: false
    };
    saveState();
  }
  const entry = persistedState.economy[userId];
  const parsedBal = parseBigIntAmount(entry.balance);
  entry.balance = parsedBal === null ? STARTING_BALANCE.toString() : parsedBal.toString();
  if (typeof entry.lastDaily !== 'number') entry.lastDaily = 0;
  if (typeof entry.luckPercent !== 'number') entry.luckPercent = null;
  if (typeof entry.godMode !== 'boolean') entry.godMode = false;
  return entry;
}

function getBalance(userId) {
  return parseBigIntAmount(getUserEconomy(userId).balance) ?? 0n;
}

function setBalance(userId, nextVal) {
  const acc = getUserEconomy(userId);
  const bi = typeof nextVal === 'bigint' ? nextVal : (parseBigIntAmount(nextVal) ?? 0n);
  const clamped = bi < 0n ? 0n : bi;
  acc.balance = clamped.toString();
  saveState();
  return clamped;
}

function addUserBalance(userId, delta) {
  const d = typeof delta === 'bigint' ? delta : BigInt(Math.trunc(Number(delta) || 0));
  return setBalance(userId, getBalance(userId) + d);
}

function getLuckPercent(userId) {
  return getUserEconomy(userId).luckPercent;
}

function setLuckPercent(userId, pct) {
  const acc = getUserEconomy(userId);
  acc.luckPercent = pct;
  saveState();
  return acc.luckPercent;
}

function isGodMode(userId) {
  return Boolean(getUserEconomy(userId).godMode);
}

function setGodMode(userId, enabled) {
  const acc = getUserEconomy(userId);
  acc.godMode = Boolean(enabled);
  saveState();
  return acc.godMode;
}

function rollWin(userId, baseChance) {
  if (isGodMode(userId)) return true;
  const luck = getLuckPercent(userId);
  if (typeof luck === 'number') {
    return Math.random() * 100 < luck;
  }
  const harderChance = Math.max(0.01, baseChance * 0.5);
  return Math.random() < harderChance;
}

function simulateAutoGambleRound(userId, betBig) {
  const games = [
    { name: 'Coinflip', chance: 0.5, multNum: 2, multDen: 1 },
    { name: 'Slots', chance: 0.25, multNum: 5, multDen: 2 },
    { name: 'Dice', chance: 0.5, multNum: 2, multDen: 1 },
    { name: 'Roulette', chance: 0.48, multNum: 2, multDen: 1 },
    { name: 'Blackjack', chance: 0.48, multNum: 2, multDen: 1 },
    { name: 'HighLow', chance: 0.49, multNum: 2, multDen: 1 },
    { name: 'Mines', chance: 0.5, multNum: 2, multDen: 1 },
    { name: 'Tower', chance: 0.45, multNum: 5, multDen: 2 },
    { name: 'Wheel', chance: 0.4, multNum: 2, multDen: 1 },
    { name: 'Scratch', chance: 0.3, multNum: 3, multDen: 1 },
    { name: 'RPS', chance: 0.34, multNum: 2, multDen: 1 },
    { name: 'Keno', chance: 0.25, multNum: 4, multDen: 1 },
    { name: 'Plinko', chance: 0.35, multNum: 2, multDen: 1 },
    { name: 'Baccarat', chance: 0.48, multNum: 2, multDen: 1 },
    { name: 'Jackpot', chance: 0.1, multNum: 9, multDen: 1 }
  ];

  const picked = games[Math.floor(Math.random() * games.length)];
  const won = rollWin(userId, picked.chance);
  if (won) {
    const totalReturn = multiplyBigIntPercent(betBig, picked.multNum * 100, picked.multDen * 100);
    const netProfit = totalReturn > betBig ? totalReturn - betBig : betBig;
    const newBal = addUserBalance(userId, netProfit);
    return { won: true, game: picked.name, delta: netProfit, newBal };
  }
  const newBal = addUserBalance(userId, -betBig);
  return { won: false, game: picked.name, delta: -betBig, newBal };
}

async function stopOfflineGamblingSession(userId, stopReason = 'Activity detected') {
  const session = offlineGamblingSessions.get(userId);
  if (!session || session.stopped) return;
  session.stopped = true;
  if (session.timer) clearInterval(session.timer);
  offlineGamblingSessions.delete(userId);

  const finalBal = getBalance(userId);
  const netDelta = finalBal - session.startBalance;
  const netPrefix = netDelta >= 0n ? '+' : '-';
  const absDelta = netDelta >= 0n ? netDelta : -netDelta;

  const summary =
    `🛑 **Offline Auto-Gamble Stopped** (<@${userId}>)\n` +
    `• **Reason:** ${stopReason}\n` +
    `• **Rounds Played:** **${session.rounds}** (**${session.wins}W** / **${session.losses}L**)\n` +
    `• **Net Change:** **${netPrefix}${formatCoins(absDelta)}** coins\n` +
    `• **Final Balance:** **${formatCoins(finalBal)}** coins`;

  const ch = client.channels.cache.get(session.channelId);
  if (ch && ch.isTextBased()) {
    await ch.send({ content: summary }).catch(() => {});
  }
}

async function assignBlacklistRoleInGuilds(userId, reason = 'Unpaid loan after 1 hour') {
  for (const guild of client.guilds.cache.values()) {
    try {
      const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
      if (!me || !me.permissions.has(PermissionFlagsBits.ManageRoles)) continue;
      const member = await fetchFreshMember(guild, userId);
      if (!member) continue;
      let role = guild.roles.cache.find(
        (r) => String(r.name || '').toLowerCase() === BLACKLIST_ROLE_NAME.toLowerCase()
      );
      if (!role) {
        role = await guild.roles
          .create({ name: BLACKLIST_ROLE_NAME, reason: 'Role for users blacklisted from gambling' })
          .catch(() => null);
      }
      if (role && me.roles.highest.position > role.position) {
        await member.roles.add(role, reason).catch(() => {});
      }
    } catch {
      // Ignore role errors
    }
  }
}

async function removeBlacklistRoleInGuilds(userId, reason = 'Gambling ban lifted') {
  for (const guild of client.guilds.cache.values()) {
    try {
      const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
      if (!me || !me.permissions.has(PermissionFlagsBits.ManageRoles)) continue;
      const member = await fetchFreshMember(guild, userId);
      if (!member) continue;
      const role = guild.roles.cache.find(
        (r) => String(r.name || '').toLowerCase() === BLACKLIST_ROLE_NAME.toLowerCase()
      );
      if (role && member.roles.cache.has(role.id) && me.roles.highest.position > role.position) {
        await member.roles.remove(role, reason).catch(() => {});
      }
    } catch {
      // Ignore role errors
    }
  }
}

function getActiveGamblingBan(userId, now = Date.now()) {
  const entry = persistedState.gamblingBlacklist[userId];
  if (!entry || typeof entry.expiresAt !== 'number') return null;
  if (now >= entry.expiresAt) {
    delete persistedState.gamblingBlacklist[userId];
    saveState();
    removeBlacklistRoleInGuilds(userId, 'Gambling ban expired').catch(() => {});
    return null;
  }
  return entry;
}

async function applyGamblingBlacklist(userId, now = Date.now()) {
  persistedState.gamblingBlacklist[userId] = {
    bannedAt: now,
    expiresAt: now + GAMBLING_BAN_MS
  };
  saveState();
  await assignBlacklistRoleInGuilds(userId, 'Failed to repay loan within 1 hour');
}

function processLoansTick(now = Date.now()) {
  let changed = false;
  for (const [userId, loan] of Object.entries(persistedState.loans)) {
    if (!loan || typeof loan !== 'object') {
      delete persistedState.loans[userId];
      changed = true;
      continue;
    }
    if (typeof loan.nextInterestAt !== 'number') {
      loan.nextInterestAt = (loan.createdAt || now) + LOAN_INTEREST_INTERVAL_MS;
      changed = true;
    }
    if (typeof loan.expiresAt !== 'number') {
      loan.expiresAt = (loan.createdAt || now) + LOAN_DURATION_MS;
      changed = true;
    }
    if (now >= loan.expiresAt) {
      delete persistedState.loans[userId];
      changed = true;
      applyGamblingBlacklist(userId, now).catch(() => {});
      continue;
    }
    let owed = parseBigIntAmount(loan.amountOwed) ?? 0n;
    while (now >= loan.nextInterestAt && loan.nextInterestAt <= loan.expiresAt) {
      owed = (owed * 105n + 99n) / 100n;
      loan.amountOwed = owed.toString();
      loan.nextInterestAt += LOAN_INTEREST_INTERVAL_MS;
      changed = true;
    }
  }

  for (const [userId, ban] of Object.entries(persistedState.gamblingBlacklist)) {
    if (!ban || typeof ban.expiresAt !== 'number' || now >= ban.expiresAt) {
      delete persistedState.gamblingBlacklist[userId];
      changed = true;
      removeBlacklistRoleInGuilds(userId, 'Gambling ban expired').catch(() => {});
    }
  }

  if (changed) saveState();
}

let loanWatcherStarted = false;
function startLoanWatcher() {
  if (loanWatcherStarted) return;
  loanWatcherStarted = true;
  processLoansTick(Date.now());
  setInterval(() => processLoansTick(Date.now()), 10 * 1000);
}

function buildPoolBetEmbed(pool) {
  const sideLabel = pool.hostSide === 'heads' ? 'Heads' : 'Tails';
  const counterLabel = pool.hostSide === 'heads' ? 'Tails' : 'Heads';
  const entrantsList = Array.from(pool.entrants);
  const entrantsText = entrantsList.length
    ? entrantsList.map((id) => `<@${id}>`).join(', ')
    : 'Nobody yet — click **Join** to bet against!';

  return new EmbedBuilder()
    .setTitle('🎲 Open Pool Bet — Click Join to Bet Against!')
    .setDescription(
      `<@${pool.hostId}> started a bet for **${formatCoins(pool.amount)}** coins per player!\n` +
      `• **Host pick:** **${sideLabel}** (Challengers take **${counterLabel}**)\n` +
      `• **Players against (${entrantsList.length}):** ${entrantsText}\n` +
      `• **Window:** 60 seconds`
    )
    .setColor(0x5865f2);
}

async function settlePoolBet(interaction, poolId) {
  const pool = activePoolBets.get(poolId);
  if (!pool || pool.settled) return;
  pool.settled = true;
  activePoolBets.delete(poolId);

  const betAmt = parseBigIntAmount(pool.amount) ?? 0n;
  const validEntrants = Array.from(pool.entrants).filter((userId) => getBalance(userId) >= betAmt);
  const hostBal = getBalance(pool.hostId);
  const maxAffordableHost = betAmt > 0n ? Number(hostBal / betAmt) : 0;
  const finalEntrants = validEntrants.slice(0, Math.max(0, maxAffordableHost));

  if (finalEntrants.length === 0) {
    await interaction
      .editReply({
        content: `⏹️ Pool bet ended with **0** eligible challengers against <@${pool.hostId}>. No coins moved.`,
        embeds: [],
        components: []
      })
      .catch(() => {});
    return;
  }

  let outcome = Math.random() < 0.5 ? 'heads' : 'tails';
  if (isGodMode(pool.hostId)) outcome = pool.hostSide;

  const outcomeLabel = outcome === 'heads' ? 'Heads' : 'Tails';
  const hostWon = outcome === pool.hostSide;
  const totalPot = betAmt * BigInt(finalEntrants.length);

  if (hostWon) {
    const newHostBal = addUserBalance(pool.hostId, totalPot);
    for (const entrantId of finalEntrants) addUserBalance(entrantId, -betAmt);

    await interaction
      .editReply({
        content:
          `🪙 Coin landed on **${outcomeLabel}**!\n` +
          `🏆 <@${pool.hostId}> won **+${formatCoins(totalPot)}** coins against ${finalEntrants.map((id) => `<@${id}>`).join(', ')}!\n` +
          `• **Host balance:** **${formatCoins(newHostBal)}**`,
        embeds: [],
        components: []
      })
      .catch(() => {});
  } else {
    const newHostBal = addUserBalance(pool.hostId, -totalPot);
    const winnersSummary = finalEntrants
      .map((id) => {
        const nextBal = addUserBalance(id, betAmt);
        return `<@${id}> (**+${formatCoins(betAmt)}**, bal: **${formatCoins(nextBal)}**)`;
      })
      .join(', ');

    await interaction
      .editReply({
        content:
          `🪙 Coin landed on **${outcomeLabel}**!\n` +
          `🎉 Challengers beat <@${pool.hostId}> (**-${formatCoins(totalPot)}** total)!\n` +
          `• **Winners:** ${winnersSummary}\n` +
          `• **Host balance:** **${formatCoins(newHostBal)}**`,
        embeds: [],
        components: []
      })
      .catch(() => {});
  }
}

function pruneExpiredSnipes(channelId, now = Date.now()) {
  const list = snipeStore.get(channelId);
  if (!list) return [];
  const filtered = list.filter((item) => now - item.deletedAt <= FIVE_HOURS_MS);
  if (filtered.length === 0) {
    snipeStore.delete(channelId);
    return [];
  }
  snipeStore.set(channelId, filtered);
  return filtered;
}

function recordSnipedMessage(msg, now = Date.now()) {
  if (!msg || !msg.channelId || msg.author?.bot) return;
  const content = msg.content && msg.content.trim().length > 0 ? msg.content.trim() : null;
  const attachments =
    msg.attachments && msg.attachments.size > 0
      ? Array.from(msg.attachments.values()).map((a) => a.url)
      : [];
  if (!content && attachments.length === 0) return;

  const existing = pruneExpiredSnipes(msg.channelId, now);
  existing.unshift({
    messageId: msg.id,
    authorTag: msg.author ? msg.author.globalName || msg.author.username : 'Unknown User',
    authorId: msg.author ? msg.author.id : null,
    content: content || '[No text, attachment only]',
    attachments,
    deletedAt: now
  });
  snipeStore.set(msg.channelId, existing.slice(0, 50));
}

function formatTimeAgo(msAgo) {
  const totalSec = Math.max(1, Math.floor(msAgo / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function getGuildVideoConfig(guildId) {
  if (!persistedState.videoConfigs[guildId]) {
    persistedState.videoConfigs[guildId] = { announcementChannelId: null, channels: [] };
    saveState();
  }
  return persistedState.videoConfigs[guildId];
}

function decodeXml(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function normalizeYouTubeUrl(raw = '') {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  return `https://www.youtube.com/@${clean.replace(/^@/, '')}`;
}

async function resolveYouTubeChannelId(input = '') {
  const clean = String(input || '').trim();
  if (!clean) return null;
  const directUcMatch = clean.match(/(UC[\w-]{20,})/);
  if (directUcMatch) return directUcMatch[1];

  const handleMatch = clean.match(/@([\w.-]+)/);
  const targetUrl = clean.startsWith('http')
    ? clean
    : handleMatch
      ? `https://www.youtube.com/@${handleMatch[1]}`
      : null;
  if (!targetUrl) return null;

  const resp = await fetch(targetUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }).catch(() => null);
  if (!resp || !resp.ok) return null;
  const html = await resp.text();
  const idMatch =
    html.match(/"channelId":"(UC[\w-]{20,})"/) ||
    html.match(/\/channel\/(UC[\w-]{20,})/) ||
    html.match(/data-channel-external-id="(UC[\w-]{20,})"/) ||
    html.match(/"externalId":"(UC[\w-]{20,})"/);
  return idMatch ? idMatch[1] : null;
}

async function fetchYouTubeFeedEntries(channelId) {
  if (!channelId) return [];
  const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}&t=${Date.now()}`;
  const resp = await fetch(feedUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache'
    }
  }).catch(() => null);
  if (!resp || !resp.ok) return [];

  const xml = await resp.text();
  const entries = [];
  const entryRegex = /<entry>([\s\S]*?)<\/entry>/gi;
  let match;
  while ((match = entryRegex.exec(xml)) !== null) {
    const entry = match[1];
    const videoId = (entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/i) || [])[1]?.trim();
    const rawTitle = (entry.match(/<title>([\s\S]*?)<\/title>/i) || [])[1]?.trim() || 'New YouTube Video';
    const rawAuthor = (entry.match(/<name>([\s\S]*?)<\/name>/i) || [])[1]?.trim() || 'YouTube Channel';
    const publishedStr = (entry.match(/<published>([^<]+)<\/published>/i) || [])[1]?.trim();
    const link =
      (entry.match(/<link[^>]*href="([^"]+)"/i) || [])[1]?.trim() ||
      (videoId ? `https://www.youtube.com/watch?v=${videoId}` : '');
    if (videoId && link) {
      entries.push({
        videoId,
        title: decodeXml(rawTitle),
        author: decodeXml(rawAuthor),
        publishedAt: publishedStr ? Date.parse(publishedStr) : 0,
        url: link
      });
    }
  }
  entries.sort((a, b) => a.publishedAt - b.publishedAt);
  return entries;
}

async function addYouTubeLinkToGuild(guildId, rawUrl) {
  const normalized = normalizeYouTubeUrl(rawUrl);
  if (!normalized) return { ok: false, error: 'Invalid link.' };
  const cfg = getGuildVideoConfig(guildId);
  if (cfg.channels.some((c) => c.url.toLowerCase() === normalized.toLowerCase())) {
    return { ok: false, error: 'That link is already in the list.' };
  }
  const channelId = await resolveYouTubeChannelId(normalized);
  if (!channelId) {
    return {
      ok: false,
      error: 'Could not find the YouTube channel ID. Use a link like `https://www.youtube.com/@channel`.'
    };
  }
  const existingEntries = await fetchYouTubeFeedEntries(channelId);
  const seenIds = existingEntries.map((e) => e.videoId);
  cfg.channels.push({ url: normalized, channelId, addedAt: Date.now(), announcedVideoIds: seenIds });
  saveState();
  return { ok: true, url: normalized };
}

function buildVideoConfigUI(guildId) {
  const cfg = getGuildVideoConfig(guildId);
  const linksText = cfg.channels.length
    ? cfg.channels.map((c, idx) => `${idx + 1}. ${c.url}`).join('\n')
    : 'No links added yet.';

  const embed = new EmbedBuilder()
    .setTitle('📺 YouTube Announcements Config')
    .setColor(0xff0000)
    .addFields(
      {
        name: 'Announcement Channel',
        value: cfg.announcementChannelId ? `<#${cfg.announcementChannelId}>` : 'Not selected',
        inline: false
      },
      {
        name: `Monitored Channels (every 10s, new videos only) — ${cfg.channels.length}`,
        value: linksText.slice(0, 1024),
        inline: false
      }
    )
    .setFooter({ text: 'Use "+add" to add more YouTube links' });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`yt_add_btn_${guildId}`)
      .setLabel('+add')
      .setStyle(ButtonStyle.Success)
  );
  return { embeds: [embed], components: [row] };
}

let watcherRunning = false;
let watcherStarted = false;
function startVideoWatcher10s() {
  if (watcherStarted) return;
  watcherStarted = true;

  setInterval(async () => {
    if (watcherRunning) return;
    watcherRunning = true;
    try {
      for (const [guildId, cfg] of Object.entries(persistedState.videoConfigs)) {
        if (!cfg.announcementChannelId || !Array.isArray(cfg.channels) || cfg.channels.length === 0) {
          continue;
        }
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;
        const targetChannel = guild.channels.cache.get(cfg.announcementChannelId);
        if (!targetChannel || !targetChannel.isTextBased()) continue;

        for (const item of cfg.channels) {
          try {
            if (!item.channelId) {
              item.channelId = await resolveYouTubeChannelId(item.url);
              if (!item.channelId) continue;
            }
            if (!Array.isArray(item.announcedVideoIds)) item.announcedVideoIds = [];
            const entries = await fetchYouTubeFeedEntries(item.channelId);
            if (entries.length === 0) continue;

            if (item.announcedVideoIds.length === 0) {
              item.announcedVideoIds = entries.map((e) => e.videoId);
              saveState();
              continue;
            }

            const seenSet = new Set(item.announcedVideoIds);
            const newVideos = entries.filter(
              (entry) =>
                !seenSet.has(entry.videoId) &&
                (!item.addedAt || !entry.publishedAt || entry.publishedAt >= item.addedAt - 60000)
            );

            for (const video of newVideos) {
              seenSet.add(video.videoId);
              item.announcedVideoIds = Array.from(seenSet).slice(-100);
              saveState();

              const embed = new EmbedBuilder()
                .setTitle(`🎬 New video from ${video.author}!`)
                .setDescription(`**${video.title}**\n\n👉 [Watch on YouTube](${video.url})`)
                .setColor(0xff0000)
                .setTimestamp();

              const linkRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Watch Video').setStyle(ButtonStyle.Link).setURL(video.url)
              );

              await targetChannel
                .send({
                  content: `🔔 New video uploaded: ${video.url}`,
                  embeds: [embed],
                  components: [linkRow]
                })
                .catch(() => {});
            }
          } catch {
            // Ignore feed errors
          }
        }
      }
    } finally {
      watcherRunning = false;
    }
  }, 10 * 1000);
}

function getEmojiKey(emoji) {
  const match = String(emoji || '').match(/^<a?:\w+:(\d+)>$/);
  return match ? match[1] : String(emoji || '').trim();
}

function resolveGuildRole(guild, rawRoleText) {
  const clean = String(rawRoleText || '').trim();
  if (!clean) return null;
  const mentionMatch = clean.match(/^<@&(\d+)>$/);
  if (mentionMatch) return guild.roles.cache.get(mentionMatch[1]) || null;
  if (/^\d{15,22}$/.test(clean)) return guild.roles.cache.get(clean) || null;
  const withoutAt = clean.replace(/^@+/, '').trim().toLowerCase();
  return (
    guild.roles.cache.find((r) => r.name.toLowerCase() === withoutAt) ||
    guild.roles.cache.find((r) => r.name.toLowerCase().includes(withoutAt)) ||
    null
  );
}

async function parseEmojiRoleLines(guild, rawLines) {
  await guild.roles.fetch().catch(() => {});
  const lines = String(rawLines || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const mappings = [];
  const errors = [];

  for (let i = 0; i < lines.length; i++) {
    const eqIndex = lines[i].indexOf('=');
    if (eqIndex === -1) {
      errors.push(`Line ${i + 1}: missing \`=\` (use \`emoji = @role\`).`);
      continue;
    }
    const emoji = lines[i].slice(0, eqIndex).trim();
    const roleRaw = lines[i].slice(eqIndex + 1).trim();
    if (!emoji || !roleRaw) {
      errors.push(`Line ${i + 1}: missing emoji or role.`);
      continue;
    }
    const role = resolveGuildRole(guild, roleRaw);
    if (!role) {
      errors.push(`Line ${i + 1}: could not find role \`${roleRaw}\`.`);
      continue;
    }
    mappings.push({ emoji, emojiKey: getEmojiKey(emoji), roleId: role.id });
  }
  return { mappings, errors };
}

function buildReactionRoleEmbed(title, description, mappings) {
  const lines = mappings.map((m) => `${m.emoji} = <@&${m.roleId}>`);
  return new EmbedBuilder()
    .setTitle(title)
    .setDescription(`${description}\n\n${lines.join('\n')}`)
    .setColor(0x5865f2)
    .setFooter({ text: 'React below to toggle your role' });
}

function buildReactionRolesModal(mode, defaults = {}) {
  const modal = new ModalBuilder()
    .setCustomId('rr_template_modal')
    .setTitle(mode === 'edit' ? 'Edit Reaction Roles — Template' : 'Reaction Roles — Template');

  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('rr_title')
        .setLabel('Title')
        .setStyle(TextInputStyle.Short)
        .setValue((defaults.title || '').slice(0, 256))
        .setRequired(true)
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('rr_description')
        .setLabel('Description')
        .setStyle(TextInputStyle.Paragraph)
        .setValue((defaults.description || '').slice(0, 1000))
        .setRequired(true)
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('rr_pairs')
        .setLabel('Roles (one per line: emoji = @role)')
        .setStyle(TextInputStyle.Paragraph)
        .setValue((defaults.pairsText || '🎉 = @announcement🎉\n👀 = @sneak peaks👀\n🥹 = @OG🥹').slice(0, 4000))
        .setRequired(true)
    )
  );
  return modal;
}

function emojiGrid(rows, cols, palette) {
  const lines = [];
  for (let r = 0; r < rows; r++) {
    let line = '';
    for (let c = 0; c < cols; c++) line += palette[(r + c) % palette.length];
    lines.push(line);
  }
  return lines.join('\n');
}

function buildBlackHoleArt(size = 18) {
  const lines = [];
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    let row = '';
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x - center, y - center);
      if (dist < 2.2) row += '🌀';
      else if (dist < 4.5) row += '⚫';
      else if (dist < 6.8) row += '🕳️';
      else if (dist < 8.4) row += '🌌';
      else row += (x + y) % 2 === 0 ? '✨' : '🌑';
    }
    lines.push(row);
  }
  return lines.join('\n');
}

const TUNGTUNG_VARIATIONS = [
  'what if, what if you tung tung shut up',
  'what if... tung tung sahur decided to take a 5 minute nap instead of yelling?',
  'what if you tung tung muted yourself before the bass drops?',
  'what if tung tung sahur went on silent mode for once?',
  'what if instead of tung tung tung... just silence for a second?',
  'what if you tung tung chilled out right before the mute hits?',
  'what if the wooden bat went tung tung... and then total quiet?',
  'what if you tung tung paused for 2 seconds and let everyone breathe?',
  'what if tung tung sahur whispered instead of screaming?',
  'what if you tung tung took a tactical mute right now?'
];

async function executeGamblingGame(interaction, gameKey, amountBig) {
  const userId = interaction.user.id;
  const bal = getBalance(userId);
  if (amountBig <= 0n) {
    return interaction.reply({ content: '❌ Bet amount must be greater than 0.', flags: MessageFlags.Ephemeral });
  }
  if (amountBig > bal) {
    return interaction.reply({
      content: `❌ Not enough coins. Your balance is **${formatCoins(bal)}**.`,
      flags: MessageFlags.Ephemeral
    });
  }

  if (gameKey === 'coinflip') {
    const side = interaction.options.getString('side') || (Math.random() < 0.5 ? 'heads' : 'tails');
    const won = rollWin(userId, 0.5);
    const result = won ? side : side === 'heads' ? 'tails' : 'heads';
    const nextBal = addUserBalance(userId, won ? amountBig : -amountBig);
    return interaction.reply({
      content: won
        ? `🪙 It landed on **${result === 'heads' ? 'Heads' : 'Tails'}**! You won **+${formatCoins(amountBig)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
        : `🪙 It landed on **${result === 'heads' ? 'Heads' : 'Tails'}**... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'slots') {
    const symbols = ['🍒', '🍋', '💎', '🔔', '🍀'];
    let r1 = symbols[Math.floor(Math.random() * symbols.length)];
    let r2 = symbols[Math.floor(Math.random() * symbols.length)];
    let r3 = symbols[Math.floor(Math.random() * symbols.length)];

    if (rollWin(userId, 0.14)) {
      r1 = '💎';
      r2 = '💎';
      r3 = '💎';
    } else if (rollWin(userId, 0.25)) {
      r1 = '🍀';
      r2 = '🍀';
      r3 = '🍋';
    }

    let totalReturn = 0n;
    let outcomeText = `You lost **-${formatCoins(amountBig)}** coins.`;
    if (r1 === r2 && r2 === r3) {
      totalReturn = amountBig * 4n;
      const netProfit = totalReturn - amountBig;
      outcomeText = `🎉 **TRIPLE JACKPOT!** Total return **${formatCoins(totalReturn)}** (**+${formatCoins(netProfit)}** net profit).`;
    } else if (r1 === r2 || r2 === r3 || r1 === r3) {
      const oneHalf = multiplyBigIntPercent(amountBig, 150, 100);
      totalReturn = oneHalf > amountBig ? oneHalf : amountBig;
      const netProfit = totalReturn - amountBig;
      outcomeText = `✨ **PAIR WIN!** Total return **${formatCoins(totalReturn)}** (**+${formatCoins(netProfit)}** net profit).`;
    }
    const nextBal = addUserBalance(userId, totalReturn - amountBig);
    return interaction.reply({
      content: `🎰 [ ${r1} | ${r2} | ${r3} ]\n${outcomeText} Current balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'dice') {
    const won = rollWin(userId, 0.5);
    const roll = won ? 6 : Math.floor(Math.random() * 3) + 1;
    if (roll >= 4) {
      const win = roll === 6 ? amountBig * 2n : amountBig;
      const nextBal = addUserBalance(userId, win);
      return interaction.reply({
        content: `🎲 You rolled **${roll}**! You won **+${formatCoins(win)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🎲 You rolled **${roll}**... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'roulette') {
    const colors = ['red', 'black', 'green'];
    const color = interaction.options.getString('color') || colors[Math.floor(Math.random() * 2)];
    const baseChance = color === 'green' ? 0.08 : 0.48;
    const won = rollWin(userId, baseChance);
    const landed = won ? color : color === 'red' ? 'black' : 'red';
    const emoji = landed === 'red' ? '🔴' : landed === 'black' ? '⚫' : '🟢';
    if (won) {
      const profit = color === 'green' ? amountBig * 9n : amountBig;
      const nextBal = addUserBalance(userId, profit);
      return interaction.reply({
        content: `🎡 Landed on ${emoji} **${landed.toUpperCase()}**! You won **+${formatCoins(profit)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🎡 Landed on ${emoji} **${landed.toUpperCase()}**... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'crash') {
    const target = interaction.options.getNumber('multiplier') || Number((1.5 + Math.random() * 2.5).toFixed(1));
    const baseChance = Math.max(0.12, Math.min(0.75, 0.9 / target));
    const won = rollWin(userId, baseChance);
    if (won) {
      const multPct = Math.max(10, Math.round((target - 1) * 100));
      const profit = multiplyBigIntPercent(amountBig, multPct, 100) || 1n;
      const nextBal = addUserBalance(userId, profit);
      return interaction.reply({
        content: `🚀 Cashed out at **${target.toFixed(1)}x**! You won **+${formatCoins(profit)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const crashAt = Math.max(1.0, Number((target - 0.3 - Math.random() * 0.7).toFixed(1)));
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `💥 Crashed at **${crashAt.toFixed(1)}x** (target **${target.toFixed(1)}x**). You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'blackjack') {
    const won = rollWin(userId, 0.48);
    const playerScore = won ? 21 : Math.floor(Math.random() * 6) + 12;
    const dealerScore = won ? 19 : 20;
    if (won) {
      const nextBal = addUserBalance(userId, amountBig);
      return interaction.reply({
        content: `🃏 You: **${playerScore}** vs Dealer: **${dealerScore}** — You won **+${formatCoins(amountBig)}** coins (net)! Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🃏 You: **${playerScore}** vs Dealer: **${dealerScore}** — You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'highlow') {
    const guess = interaction.options.getString('guess') || (Math.random() < 0.5 ? 'higher' : 'lower');
    const won = rollWin(userId, 0.49);
    const num = won
      ? guess === 'higher'
        ? Math.floor(Math.random() * 49) + 52
        : Math.floor(Math.random() * 49) + 1
      : guess === 'higher'
        ? Math.floor(Math.random() * 50) + 1
        : Math.floor(Math.random() * 50) + 51;
    if (won) {
      const nextBal = addUserBalance(userId, amountBig);
      return interaction.reply({
        content: `📈 Number was **${num}** (${guess.toUpperCase()})! You won **+${formatCoins(amountBig)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `📉 Number was **${num}**... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'mines') {
    const tile = interaction.options.getInteger('tile') || Math.floor(Math.random() * 5) + 1;
    const won = rollWin(userId, 0.5);
    if (won) {
      const nextBal = addUserBalance(userId, amountBig);
      return interaction.reply({
        content: `💎 Tile **#${tile}** was safe! You won **+${formatCoins(amountBig)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `💣 Tile **#${tile}** had a mine! You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'tower') {
    const door = interaction.options.getInteger('door') || Math.floor(Math.random() * 4) + 1;
    const won = rollWin(userId, 0.45);
    if (won) {
      const profit = multiplyBigIntPercent(amountBig, 150, 100) || 1n;
      const nextBal = addUserBalance(userId, profit);
      return interaction.reply({
        content: `🏰 Door **#${door}** opened to the next floor! You won **+${formatCoins(profit)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🪤 Door **#${door}** was a trap! You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'wheel') {
    const won = rollWin(userId, 0.4);
    if (won) {
      const mult = Math.random() < 0.25 ? 5n : 2n;
      const profit = amountBig * (mult - 1n);
      const nextBal = addUserBalance(userId, profit);
      return interaction.reply({
        content: `🎡 Wheel stopped on **${mult}x**! You won **+${formatCoins(profit)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🎡 Wheel stopped on **0x**... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'scratch') {
    const won = rollWin(userId, 0.3);
    if (won) {
      const profit = amountBig * 2n;
      const nextBal = addUserBalance(userId, profit);
      return interaction.reply({
        content: `🎟️ [ ⭐ | ⭐ | ⭐ ] 3 matching stars! You won **+${formatCoins(profit)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🎟️ [ ⭐ | ❄️ | 🔔 ] No match... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'rps') {
    const choices = ['rock', 'paper', 'scissors'];
    const choice = interaction.options.getString('choice') || choices[Math.floor(Math.random() * 3)];
    const beats = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
    const losesTo = { rock: 'paper', paper: 'scissors', scissors: 'rock' };
    const won = rollWin(userId, 0.34);
    const botPick = won ? beats[choice] : losesTo[choice];
    if (won) {
      const nextBal = addUserBalance(userId, amountBig);
      return interaction.reply({
        content: `✊ You chose **${choice}**, bot chose **${botPick}** — You won **+${formatCoins(amountBig)}** coins (net)! Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `✊ You chose **${choice}**, bot chose **${botPick}** — You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'limbo') {
    const target = interaction.options.getNumber('target') || Number((2.0 + Math.random() * 4.0).toFixed(1));
    const baseChance = Math.max(0.08, Math.min(0.6, 0.85 / target));
    const won = rollWin(userId, baseChance);
    if (won) {
      const multPct = Math.max(10, Math.round((target - 1) * 100));
      const profit = multiplyBigIntPercent(amountBig, multPct, 100) || 1n;
      const nextBal = addUserBalance(userId, profit);
      return interaction.reply({
        content: `🎯 Limbo hit **${target.toFixed(1)}x**! You won **+${formatCoins(profit)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const rolled = Math.max(1.0, Number((target * (0.4 + Math.random() * 0.5)).toFixed(2)));
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🎯 Limbo stopped at **${rolled.toFixed(2)}x** (needed **${target.toFixed(1)}x**). You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'keno') {
    const pick = interaction.options.getInteger('number') || Math.floor(Math.random() * 10) + 1;
    const won = rollWin(userId, 0.25);
    if (won) {
      const profit = amountBig * 3n;
      const nextBal = addUserBalance(userId, profit);
      return interaction.reply({
        content: `🔢 Keno drew **#${pick}**! You won **+${formatCoins(profit)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const other = pick === 10 ? 1 : pick + 1;
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🔢 Keno drew **#${other}** (you picked **#${pick}**). You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'plinko') {
    const won = rollWin(userId, 0.35);
    if (won) {
      const mult = Math.random() < 0.2 ? 4n : 2n;
      const profit = amountBig * (mult - 1n);
      const nextBal = addUserBalance(userId, profit);
      return interaction.reply({
        content: `🟡 Plinko ball landed in **${mult}x** bucket! You won **+${formatCoins(profit)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🟡 Plinko ball landed in **0x** bucket... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  if (gameKey === 'baccarat') {
    const side = interaction.options.getString('side') || (Math.random() < 0.5 ? 'player' : 'banker');
    const won = rollWin(userId, 0.48);
    if (won) {
      const nextBal = addUserBalance(userId, amountBig);
      return interaction.reply({
        content: `🎴 Baccarat **${side.toUpperCase()}** hit Natural 9! You won **+${formatCoins(amountBig)}** coins (net). Balance: **${formatCoins(nextBal)}**.`
      });
    }
    const nextBal = addUserBalance(userId, -amountBig);
    return interaction.reply({
      content: `🎴 Baccarat **${side.toUpperCase()}** lost with 3... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
    });
  }

  const won = rollWin(userId, 0.1);
  if (won) {
    const profit = amountBig * 8n;
    const nextBal = addUserBalance(userId, profit);
    return interaction.reply({
      content: `👑 **MEGA JACKPOT HIT!** You won **+${formatCoins(profit)}** coins (net)! Balance: **${formatCoins(nextBal)}**.`
    });
  }
  const nextBal = addUserBalance(userId, -amountBig);
  return interaction.reply({
    content: `👑 Jackpot missed... You lost **-${formatCoins(amountBig)}** coins. Balance: **${formatCoins(nextBal)}**.`
  });
}

const commandBuilders = [
  new SlashCommandBuilder().setName('a').setDescription('Replies with a'),
  new SlashCommandBuilder()
    .setName('luck')
    .setDescription('[Staff] Set luck percentage (1-100) for yourself or another user')
    .addIntegerOption((opt) =>
      opt.setName('percent').setDescription('Luck percentage (1-100)').setRequired(true).setMinValue(1).setMaxValue(100)
    )
    .addUserOption((opt) =>
      opt.setName('user').setDescription('User to give luck to (optional, defaults to you)')
    ),
  new SlashCommandBuilder().setName('godmode').setDescription('[Staff] Toggle God Mode'),
  new SlashCommandBuilder()
    .setName('coins')
    .setDescription('[Staff] Add, remove, or set any amount of coins for a user')
    .addStringOption((opt) =>
      opt
        .setName('action')
        .setDescription('Add, remove, or set coins')
        .setRequired(true)
        .addChoices(
          { name: 'Add', value: 'add' },
          { name: 'Remove', value: 'remove' },
          { name: 'Set', value: 'set' }
        )
    )
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true))
    .addStringOption((opt) =>
      opt.setName('amount').setDescription('Any positive integer amount').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('money')
    .setDescription('Money & economy rankings')
    .addSubcommand((sub) =>
      sub.setName('leaderboard').setDescription('View the richest users leaderboard')
    ),
  new SlashCommandBuilder()
    .setName('gamble')
    .setDescription('Automated gambling modes')
    .addSubcommand((sub) =>
      sub
        .setName('offline')
        .setDescription('Auto-gamble automatically until you send a message or run any command')
        .addStringOption((opt) =>
          opt.setName('amount').setDescription('Amount to bet each round').setRequired(true)
        )
    ),
  new SlashCommandBuilder()
    .setName('unblacklist')
    .setDescription('[Staff] Remove gambling blacklist from a user')
    .addUserOption((opt) => opt.setName('user').setDescription('User to unblacklist').setRequired(true)),
  new SlashCommandBuilder()
    .setName('role')
    .setDescription('Role management commands')
    .addSubcommand((sub) =>
      sub
        .setName('create')
        .setDescription('Create a role and lock edits to users with this role or higher')
        .addStringOption((opt) => opt.setName('name').setDescription('Role name').setRequired(true))
        .addStringOption((opt) => opt.setName('color').setDescription('Hex color e.g. #ff5500 (optional)'))
        .addIntegerOption((opt) => opt.setName('position').setDescription('Target position (optional)').setMinValue(1))
    ),
  new SlashCommandBuilder()
    .setName('reaction_roles')
    .setDescription('Create a Reaction Roles panel using a template (title, description, roles)'),
  new SlashCommandBuilder()
    .setName('rredit')
    .setDescription('Edit an existing Reaction Roles panel using a template (emoji = @role)')
    .addStringOption((opt) =>
      opt.setName('message_id').setDescription('Message ID of the Reaction Roles panel to edit').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('instaroleadd')
    .setDescription('Set the role automatically added when someone joins the server')
    .addRoleOption((opt) => opt.setName('role').setDescription('Role to grant automatically on join'))
    .addBooleanOption((opt) => opt.setName('clear').setDescription('Set to True to clear the configured auto-role')),
  new SlashCommandBuilder()
    .setName('videoannouncementsconfig')
    .setDescription('Configure announcement channel and YouTube links (checks every 10s, no duplicates)')
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Channel where new videos will be announced')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('youtube_url').setDescription('YouTube channel URL').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('snipe')
    .setDescription('Check deleted messages in this channel from the past 5 hours')
    .addIntegerOption((opt) =>
      opt.setName('amount').setDescription('How many deleted messages to show (1 to 10)').setMinValue(1).setMaxValue(10)
    ),
  new SlashCommandBuilder().setName('balance').setDescription('Check your gambling coins and active loan'),
  new SlashCommandBuilder().setName('daily').setDescription('Claim your daily gambling coins'),
  new SlashCommandBuilder()
    .setName('random_gamble')
    .setDescription('Pick a random gambling game and bet the given amount')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true)),
  new SlashCommandBuilder()
    .setName('coinflip')
    .setDescription('Bet coins on heads or tails (2x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addStringOption((opt) =>
      opt
        .setName('side')
        .setDescription('Choose heads or tails')
        .setRequired(true)
        .addChoices({ name: 'Heads', value: 'heads' }, { name: 'Tails', value: 'tails' })
    ),
  new SlashCommandBuilder()
    .setName('slots')
    .setDescription('Play the slot machine and bet coins')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true)),
  new SlashCommandBuilder()
    .setName('dice')
    .setDescription('Roll a die and bet coins (roll 4, 5, or 6 to win)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true)),
  new SlashCommandBuilder()
    .setName('roulette')
    .setDescription('Bet on red, black (2x) or green (10x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addStringOption((opt) =>
      opt
        .setName('color')
        .setDescription('Choose color')
        .setRequired(true)
        .addChoices(
          { name: 'Red (2x)', value: 'red' },
          { name: 'Black (2x)', value: 'black' },
          { name: 'Green (10x)', value: 'green' }
        )
    ),
  new SlashCommandBuilder()
    .setName('crash')
    .setDescription('Bet on a target multiplier (1.2x to 5.0x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addNumberOption((opt) =>
      opt.setName('multiplier').setDescription('Target multiplier (1.2 - 5.0)').setRequired(true).setMinValue(1.2).setMaxValue(5.0)
    ),
  new SlashCommandBuilder()
    .setName('blackjack')
    .setDescription('Play a quick hand of Blackjack (2x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true)),
  new SlashCommandBuilder()
    .setName('highlow')
    .setDescription('Guess if the next number (1-100) is higher or lower than 50 (2x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addStringOption((opt) =>
      opt
        .setName('guess')
        .setDescription('Higher or Lower')
        .setRequired(true)
        .addChoices({ name: 'Higher (>50)', value: 'higher' }, { name: 'Lower (<50)', value: 'lower' })
    ),
  new SlashCommandBuilder()
    .setName('mines')
    .setDescription('Pick a safe tile out of 5 (2x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addIntegerOption((opt) =>
      opt.setName('tile').setDescription('Tile number (1 to 5)').setRequired(true).setMinValue(1).setMaxValue(5)
    ),
  new SlashCommandBuilder()
    .setName('tower')
    .setDescription('Climb a tower floor (1 to 4) without hitting the trap (2.5x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addIntegerOption((opt) =>
      opt.setName('door').setDescription('Door (1 to 4)').setRequired(true).setMinValue(1).setMaxValue(4)
    ),
  new SlashCommandBuilder()
    .setName('wheel')
    .setDescription('Spin the prize wheel')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true)),
  new SlashCommandBuilder()
    .setName('scratch')
    .setDescription('Scratch a card to match 3 symbols (3x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true)),
  new SlashCommandBuilder()
    .setName('rps')
    .setDescription('Rock Paper Scissors against the bot (2x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addStringOption((opt) =>
      opt
        .setName('choice')
        .setDescription('Rock, Paper, or Scissors')
        .setRequired(true)
        .addChoices(
          { name: 'Rock', value: 'rock' },
          { name: 'Paper', value: 'paper' },
          { name: 'Scissors', value: 'scissors' }
        )
    ),
  new SlashCommandBuilder()
    .setName('limbo')
    .setDescription('Bet on a Limbo multiplier (1.5x to 10.0x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addNumberOption((opt) =>
      opt.setName('target').setDescription('Target multiplier (1.5 - 10.0)').setRequired(true).setMinValue(1.5).setMaxValue(10.0)
    ),
  new SlashCommandBuilder()
    .setName('keno')
    .setDescription('Pick a Keno number from 1 to 10 (4x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addIntegerOption((opt) =>
      opt.setName('number').setDescription('Pick a number (1 to 10)').setRequired(true).setMinValue(1).setMaxValue(10)
    ),
  new SlashCommandBuilder()
    .setName('plinko')
    .setDescription('Drop a Plinko ball for up to 4x')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true)),
  new SlashCommandBuilder()
    .setName('baccarat')
    .setDescription('Bet on Player or Banker in Baccarat (2x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true))
    .addStringOption((opt) =>
      opt
        .setName('side')
        .setDescription('Player or Banker')
        .setRequired(true)
        .addChoices({ name: 'Player', value: 'player' }, { name: 'Banker', value: 'banker' })
    ),
  new SlashCommandBuilder()
    .setName('jackpot')
    .setDescription('High-risk Mega Jackpot spin (9x)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Amount to bet').setRequired(true)),
  new SlashCommandBuilder()
    .setName('duel')
    .setDescription('Challenge another user to a 1v1 coin bet')
    .addUserOption((opt) => opt.setName('user').setDescription('User to bet against').setRequired(true))
    .addStringOption((opt) => opt.setName('amount').setDescription('Coins each player bets').setRequired(true))
    .addStringOption((opt) =>
      opt
        .setName('side')
        .setDescription('Your coin side (optional)')
        .addChoices({ name: 'Heads', value: 'heads' }, { name: 'Tails', value: 'tails' })
    ),
  new SlashCommandBuilder()
    .setName('transfer')
    .setDescription('Transfer any amount of coins from your balance to another user')
    .addUserOption((opt) => opt.setName('user').setDescription('User to receive coins').setRequired(true))
    .addStringOption((opt) => opt.setName('amount').setDescription('Coins to send (any length)').setRequired(true)),
  new SlashCommandBuilder()
    .setName('poolbet')
    .setDescription('Start an open bet so anyone can click Join to bet against you')
    .addStringOption((opt) => opt.setName('amount').setDescription('Coins per player').setRequired(true))
    .addStringOption((opt) =>
      opt
        .setName('side')
        .setDescription('Your coin side (optional)')
        .addChoices({ name: 'Heads', value: 'heads' }, { name: 'Tails', value: 'tails' })
    ),
  new SlashCommandBuilder()
    .setName('loan')
    .setDescription('Take a loan (+5% every 5m; unpaid after 1h = gambling ban for 1 day)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Coins to borrow').setRequired(true)),
  new SlashCommandBuilder()
    .setName('repay')
    .setDescription('Repay your active loan (full or partial)')
    .addStringOption((opt) => opt.setName('amount').setDescription('Coins to repay (optional)')),
  new SlashCommandBuilder()
    .setName('dm_ghost')
    .setDescription('Send an anonymous mysterious DM to a user outside the server')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true))
    .addStringOption((opt) => opt.setName('text').setDescription('Custom message (optional)')),
  new SlashCommandBuilder()
    .setName('dm_fakeban')
    .setDescription('Troll a user via DM with a fake server ban notice')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true))
    .addStringOption((opt) => opt.setName('reason').setDescription('Fake reason (optional)')),
  new SlashCommandBuilder()
    .setName('dm_fakenitro')
    .setDescription('Troll a user via DM with a fake Discord Nitro gift drop')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true)),
  new SlashCommandBuilder()
    .setName('dm_rickroll')
    .setDescription('Send a disguised Rickroll DM to a user')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true)),
  new SlashCommandBuilder()
    .setName('dm_virus')
    .setDescription('Troll a user via DM with a fake system scan alert')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true)),
  new SlashCommandBuilder()
    .setName('dm_ping')
    .setDescription('Send a quick multi-ping wake-up call to a user in DMs')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true)),
  new SlashCommandBuilder()
    .setName('dm_fakewarn')
    .setDescription('Troll a user via DM with a fake official warning')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true))
    .addStringOption((opt) => opt.setName('reason').setDescription('Funny fake reason (optional)')),
  new SlashCommandBuilder()
    .setName('dm_jumpscare')
    .setDescription('Send a sudden text jumpscare in DMs')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true)),
  new SlashCommandBuilder()
    .setName('dm_tax')
    .setDescription('Send a fake Discord Breathing Tax bill in DMs')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true)),
  new SlashCommandBuilder()
    .setName('dm_spamemoji')
    .setDescription('Send a chaotic wall of random emojis to a user in DMs')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user').setRequired(true)),
  new SlashCommandBuilder().setName('nuke').setDescription('Launch a tactical nuke countdown in this channel'),
  new SlashCommandBuilder()
    .setName('fortnite')
    .setDescription('Recreates Fortnite Chapter 1 The End (Black Hole) event in English with 1,000+ emojis'),
  new SlashCommandBuilder()
    .setName('dm')
    .setDescription('Send a direct message to a user via the bot')
    .addUserOption((opt) => opt.setName('user').setDescription('Recipient').setRequired(true))
    .addStringOption((opt) => opt.setName('message').setDescription('Message to send').setRequired(true)),
  new SlashCommandBuilder()
    .setName('givecommandspermission')
    .setDescription('Grant or revoke permission for a user to run restricted commands')
    .addUserOption((opt) => opt.setName('user').setDescription('Select the user'))
    .addStringOption((opt) => opt.setName('username').setDescription('Username or User ID')),
  new SlashCommandBuilder()
    .setName('tungtungmute')
    .setDescription('Says a tung tung phrase 2 seconds before timing out a user')
    .addUserOption((opt) => opt.setName('user').setDescription('User to mute').setRequired(true))
    .addIntegerOption((opt) => opt.setName('minutes').setDescription('Timeout duration in minutes (default 5)'))
];

const commandsJSON = commandBuilders.slice(0, 100).map((c) => c.toJSON());

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction]
});

client.once('clientReady', async () => {
  const panelsCount = Object.keys(persistedState.reactionPanels || {}).length;
  console.log(`Logged in as ${client.user.tag} | Loaded reaction role panels: ${panelsCount}`);
  startVideoWatcher10s();
  startLoanWatcher();

  const rest = new REST({ version: '10' }).setToken(TOKEN);
  try {
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commandsJSON });
      console.log(`Registered ${commandsJSON.length} commands in guild ${GUILD_ID}.`);
    } else {
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commandsJSON });
      console.log(`Registered ${commandsJSON.length} global commands.`);
    }
  } catch (err) {
    console.error('Error registering commands:', err);
  }
});

client.on('messageCreate', async (message) => {
  if (!message || message.author?.bot) return;
  const userId = message.author.id;
  if (offlineGamblingSessions.has(userId)) {
    await stopOfflineGamblingSession(userId, 'You sent a message');
  }
});

client.on('messageDelete', (message) => recordSnipedMessage(message, Date.now()));
client.on('messageDeleteBulk', (messages) => {
  const now = Date.now();
  for (const msg of messages.values()) recordSnipedMessage(msg, now);
});

client.on('guildMemberAdd', async (member) => {
  if (!member || !member.guild) return;
  const roleId = persistedState.autoRoles[member.guild.id];
  if (!roleId) return;
  const role = member.guild.roles.cache.get(roleId) || (await member.guild.roles.fetch(roleId).catch(() => null));
  if (role) await member.roles.add(role, 'Auto-role configured via /instaroleadd').catch(() => {});
});

client.on('roleUpdate', async (oldRole, newRole) => {
  const guild = newRole.guild;
  const protectedInfo = persistedState.managedRoles[newRole.id];
  if (!protectedInfo || protectedInfo.guildId !== guild.id) return;

  try {
    const auditLogs = await guild.fetchAuditLogs({ limit: 5 }).catch(() => null);
    const entry = auditLogs?.entries.find(
      (e) => e.targetId === newRole.id && Date.now() - e.createdTimestamp < 10000
    );
    if (!entry || !entry.executorId || entry.executorId === client.user.id) return;

    const executorMember = await fetchFreshMember(guild, entry.executorId);
    if (!executorMember) return;

    if (!canModifyProtectedRole(executorMember, newRole)) {
      await newRole
        .edit({
          name: oldRole.name,
          color: oldRole.color,
          hoist: oldRole.hoist,
          mentionable: oldRole.mentionable,
          permissions: oldRole.permissions,
          reason: 'Blocked: user does not have this role or a higher role'
        })
        .catch(() => {});
      if (oldRole.position !== newRole.position) {
        await newRole.setPosition(oldRole.position).catch(() => {});
      }
    }
  } catch {
    // Ignore audit/revert errors
  }
});

client.on('messageReactionAdd', async (reaction, user) => {
  if (user.bot) return;
  if (reaction.partial) await reaction.fetch().catch(() => null);
  const msg = reaction.message;
  if (!msg || !msg.guild) return;
  const panel = persistedState.reactionPanels[msg.id];
  if (!panel) return;
  const key = reaction.emoji.id || reaction.emoji.name;
  const mapping = panel.mappings.find((m) => m.emojiKey === key);
  if (!mapping) return;
  const member = await fetchFreshMember(msg.guild, user.id);
  if (member) await member.roles.add(mapping.roleId).catch(() => {});
});

client.on('messageReactionRemove', async (reaction, user) => {
  if (user.bot) return;
  if (reaction.partial) await reaction.fetch().catch(() => null);
  const msg = reaction.message;
  if (!msg || !msg.guild) return;
  const panel = persistedState.reactionPanels[msg.id];
  if (!panel) return;
  const key = reaction.emoji.id || reaction.emoji.name;
  const mapping = panel.mappings.find((m) => m.emojiKey === key);
  if (!mapping) return;
  const member = await fetchFreshMember(msg.guild, user.id);
  if (member) await member.roles.remove(mapping.roleId).catch(() => {});
});

client.on('interactionCreate', async (interaction) => {
  try {
    processLoansTick(Date.now());

    if (interaction.user && offlineGamblingSessions.has(interaction.user.id)) {
      const isStartingOffline =
        interaction.isChatInputCommand() &&
        interaction.commandName === 'gamble' &&
        interaction.options.getSubcommand(false) === 'offline';
      if (!isStartingOffline) {
        await stopOfflineGamblingSession(interaction.user.id, 'You used a command');
      }
    }

    const actorMember = interaction.guild ? await fetchFreshMember(interaction.guild, interaction.user.id) : null;

    if (interaction.isChatInputCommand()) {
      const cmd = interaction.commandName;

      if (cmd === 'a') {
        return interaction.reply({ content: 'a' }).catch(() => {});
      }

      if (cmd === 'money') {
        const sub = interaction.options.getSubcommand();
        if (sub === 'leaderboard') {
          const entries = Object.entries(persistedState.economy || {})
            .map(([uid, data]) => ({
              userId: uid,
              balance: parseBigIntAmount(data?.balance) ?? 0n
            }))
            .sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0));

          if (entries.length === 0) {
            return interaction.reply({ content: '🪙 No economy records yet.' });
          }

          const medals = ['🥇', '🥈', '🥉'];
          const top10 = entries.slice(0, 10);
          const lines = top10.map((entry, idx) => {
            const rankLabel = medals[idx] || `**#${idx + 1}**`;
            return `${rankLabel} <@${entry.userId}> — **${formatCoins(entry.balance)}** coins`;
          });

          const callerRank = entries.findIndex((e) => e.userId === interaction.user.id);
          const callerBal = getBalance(interaction.user.id);
          const footerText =
            callerRank >= 0
              ? `Your rank: #${callerRank + 1} (${formatCoins(callerBal)} coins)`
              : `Your balance: ${formatCoins(callerBal)} coins`;

          const embed = new EmbedBuilder()
            .setTitle('🏆 Money Leaderboard — Top 10')
            .setDescription(lines.join('\n'))
            .setColor(0xf1c40f)
            .setFooter({ text: footerText });

          return interaction.reply({ embeds: [embed] });
        }
      }

      if (cmd === 'gamble') {
        const sub = interaction.options.getSubcommand();
        if (sub === 'offline') {
          const ban = getActiveGamblingBan(interaction.user.id, Date.now());
          if (ban) {
            return interaction.reply({
              content: `🚫 You are **black listed from gambling** for **${formatTimeAgo(ban.expiresAt - Date.now())}**.`,
              flags: MessageFlags.Ephemeral
            });
          }

          const betBig = parseBigIntAmount(interaction.options.getString('amount'));
          if (!betBig || betBig <= 0n) {
            return interaction.reply({ content: '❌ Enter a valid positive integer amount.', flags: MessageFlags.Ephemeral });
          }

          const startBalance = getBalance(interaction.user.id);
          if (betBig > startBalance) {
            return interaction.reply({
              content: `❌ Not enough coins. Your balance is **${formatCoins(startBalance)}**.`,
              flags: MessageFlags.Ephemeral
            });
          }

          if (offlineGamblingSessions.has(interaction.user.id)) {
            await stopOfflineGamblingSession(interaction.user.id, 'Restarted offline gamble');
          }

          const session = {
            userId: interaction.user.id,
            channelId: interaction.channelId,
            betBig,
            startBalance,
            rounds: 0,
            wins: 0,
            losses: 0,
            stopped: false,
            timer: null
          };

          session.timer = setInterval(async () => {
            if (session.stopped) return;
            const activeBan = getActiveGamblingBan(session.userId, Date.now());
            if (activeBan) {
              await stopOfflineGamblingSession(session.userId, 'Gambling blacklist triggered');
              return;
            }

            const currentBal = getBalance(session.userId);
            if (currentBal < session.betBig) {
              await stopOfflineGamblingSession(session.userId, 'Insufficient balance for next bet');
              return;
            }

            const res = simulateAutoGambleRound(session.userId, session.betBig);
            session.rounds += 1;
            if (res.won) session.wins += 1;
            else session.losses += 1;

            if (res.newBal < session.betBig) {
              await stopOfflineGamblingSession(session.userId, 'Ran out of coins for next round');
            }
          }, 3000);

          offlineGamblingSessions.set(interaction.user.id, session);

          return interaction.reply({
            content:
              `🤖 **Offline Auto-Gamble Started!**\n` +
              `• **Bet per round:** **${formatCoins(betBig)}** coins (every 3s)\n` +
              `• **Starting balance:** **${formatCoins(startBalance)}** coins\n` +
              `• **How to stop:** Just type any message or run any `/` command and it will automatically stop and show your results!`
          });
        }
      }

      if (cmd === 'luck') {
        if (!isStaff(actorMember)) {
          return interaction.reply({ content: '🚫 Solo staff puede usar `/luck`.', flags: MessageFlags.Ephemeral });
        }
        const pct = interaction.options.getInteger('percent');
        const targetUser = interaction.options.getUser('user') || interaction.user;
        setLuckPercent(targetUser.id, pct);
        return interaction.reply({
          content: `🍀 Luck set to **${pct}%** for ${targetUser}.`,
          flags: MessageFlags.Ephemeral
        });
      }

      if (cmd === 'godmode') {
        if (!isStaff(actorMember)) {
          return interaction.reply({ content: '🚫 Solo staff puede usar `/godmode`.', flags: MessageFlags.Ephemeral });
        }
        const next = !isGodMode(interaction.user.id);
        setGodMode(interaction.user.id, next);
        return interaction.reply({
          content: `⚡ God Mode ${next ? '**ENABLED**' : '**DISABLED**'} for ${interaction.user}.`,
          flags: MessageFlags.Ephemeral
        });
      }

      if (cmd === 'coins') {
        if (!isStaff(actorMember)) {
          return interaction.reply({ content: '🚫 Solo staff puede usar `/coins`.', flags: MessageFlags.Ephemeral });
        }
        const action = interaction.options.getString('action');
        const targetUser = interaction.options.getUser('user');
        const rawAmount = interaction.options.getString('amount');
        const parsedAmount = parseBigIntAmount(rawAmount);
        if (parsedAmount === null) {
          return interaction.reply({
            content: '❌ Ingresa un número entero válido (solo dígitos).',
            flags: MessageFlags.Ephemeral
          });
        }

        let nextBal = getBalance(targetUser.id);
        if (action === 'add') {
          nextBal = addUserBalance(targetUser.id, parsedAmount);
        } else if (action === 'remove') {
          nextBal = addUserBalance(targetUser.id, -parsedAmount);
        } else {
          nextBal = setBalance(targetUser.id, parsedAmount);
        }

        return interaction.reply({
          content: `💰 Acción **${action.toUpperCase()}** aplicada a ${targetUser}: **${formatCoins(parsedAmount)}**.\n• **Nuevo balance:** **${formatCoins(nextBal)}** coins.`,
          flags: MessageFlags.Ephemeral
        });
      }

      if (cmd === 'unblacklist') {
        if (!isStaff(actorMember)) {
          return interaction.reply({ content: '🚫 Solo staff puede usar `/unblacklist`.', flags: MessageFlags.Ephemeral });
        }
        const targetUser = interaction.options.getUser('user');
        delete persistedState.gamblingBlacklist[targetUser.id];
        saveState();
        await removeBlacklistRoleInGuilds(targetUser.id, `Unblacklisted by ${interaction.user.tag}`);
        return interaction.reply({
          content: `✅ **${targetUser.tag}** ha sido quitado de la blacklist de apuestas.`,
          flags: MessageFlags.Ephemeral
        });
      }

      if (cmd === 'role') {
        const sub = interaction.options.getSubcommand();
        if (sub === 'create') {
          if (!isStaff(actorMember)) {
            return interaction.reply({ content: '🚫 Solo staff puede usar `/role create`.', flags: MessageFlags.Ephemeral });
          }
          if (!interaction.guild) {
            return interaction.reply({ content: '❌ Este comando solo funciona dentro de un servidor.', flags: MessageFlags.Ephemeral });
          }
          const me = interaction.guild.members.me || (await interaction.guild.members.fetchMe().catch(() => null));
          if (!me || !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
            return interaction.reply({ content: '❌ Necesito el permiso **Manage Roles** para crear roles.', flags: MessageFlags.Ephemeral });
          }

          const roleName = interaction.options.getString('name').trim();
          const colorRaw = interaction.options.getString('color')?.trim();
          const desiredPos = interaction.options.getInteger('position');

          const roleOptions = {
            name: roleName,
            reason: `Created via /role create by ${interaction.user.tag}`
          };
          if (colorRaw) {
            roleOptions.color = colorRaw;
          }

          const createdRole = await interaction.guild.roles.create(roleOptions).catch(() => null);
          if (!createdRole) {
            return interaction.reply({ content: '❌ No se pudo crear el rol. Revisa el color o mis permisos.', flags: MessageFlags.Ephemeral });
          }

          if (desiredPos) {
            const maxSafePos = Math.max(1, me.roles.highest.position - 1);
            const targetPos = Math.min(desiredPos, maxSafePos);
            await createdRole.setPosition(targetPos).catch(() => {});
          }

          persistedState.managedRoles[createdRole.id] = {
            guildId: interaction.guild.id,
            roleId: createdRole.id,
            createdBy: interaction.user.id,
            createdAt: Date.now()
          };
          saveState();

          return interaction.reply({
            content:
              `✅ Rol ${createdRole} creado.\n` +
              `🔒 **Integración activa:** solo usuarios que tengan ${createdRole} o un rol superior pueden modificarlo.`,
            flags: MessageFlags.Ephemeral
          });
        }
      }

      const checkGamblingBan = () => {
        const ban = getActiveGamblingBan(interaction.user.id, Date.now());
        if (ban) {
          return `🚫 You are **black listed from gambling** for failing to repay a loan within 1 hour. Time left: **${formatTimeAgo(ban.expiresAt - Date.now())}**.`;
        }
        return null;
      };

      if (cmd === 'balance') {
        const bal = getBalance(interaction.user.id);
        const activeLoan = persistedState.loans[interaction.user.id];
        const ban = getActiveGamblingBan(interaction.user.id, Date.now());
        let extra = '';
        if (activeLoan) {
          extra += `\n🏦 **Active Loan:** **${formatCoins(activeLoan.amountOwed)}** coins (+5% every 5m, due in **${formatTimeAgo(Math.max(1000, activeLoan.expiresAt - Date.now()))}**)`;
        }
        if (ban) {
          extra += `\n🚫 **Gambling Ban:** **${BLACKLIST_ROLE_NAME}** (**${formatTimeAgo(Math.max(1000, ban.expiresAt - Date.now()))}** left)`;
        }
        return interaction.reply({ content: `🪙 **${interaction.user.username}** has **${formatCoins(bal)}** coins.${extra}` });
      }

      if (cmd === 'daily') {
        const acc = getUserEconomy(interaction.user.id);
        const now = Date.now();
        const remaining = DAILY_COOLDOWN_MS - (now - acc.lastDaily);
        if (remaining > 0) {
          return interaction.reply({
            content: `⏳ You already claimed your daily reward. Come back in **${formatTimeAgo(remaining)}**.`,
            flags: MessageFlags.Ephemeral
          });
        }
        acc.lastDaily = now;
        const nextBal = addUserBalance(interaction.user.id, DAILY_REWARD);
        return interaction.reply({
          content: `🎁 Claimed **+${formatCoins(DAILY_REWARD)}** coins! Current balance: **${formatCoins(nextBal)}** coins.`
        });
      }

      if (cmd === 'loan') {
        const banMsg = checkGamblingBan();
        if (banMsg) return interaction.reply({ content: banMsg, flags: MessageFlags.Ephemeral });
        if (persistedState.loans[interaction.user.id]) {
          const owed = persistedState.loans[interaction.user.id].amountOwed;
          return interaction.reply({
            content: `❌ You already have an active loan of **${formatCoins(owed)}** coins. Repay it first with \`/repay\`.`,
            flags: MessageFlags.Ephemeral
          });
        }
        const amountBig = parseBigIntAmount(interaction.options.getString('amount'));
        if (!amountBig || amountBig <= 0n) {
          return interaction.reply({ content: '❌ Enter a valid positive integer amount.', flags: MessageFlags.Ephemeral });
        }
        const now = Date.now();
        const nextBal = addUserBalance(interaction.user.id, amountBig);
        persistedState.loans[interaction.user.id] = {
          principal: amountBig.toString(),
          amountOwed: amountBig.toString(),
          createdAt: now,
          nextInterestAt: now + LOAN_INTEREST_INTERVAL_MS,
          expiresAt: now + LOAN_DURATION_MS
        };
        saveState();
        return interaction.reply({
          content:
            `🏦 Loan approved for **+${formatCoins(amountBig)}** coins! Balance: **${formatCoins(nextBal)}**.\n` +
            `• **Interest:** **+5%** every **5 minutes**\n` +
            `• **Deadline:** **1 hour** — if unpaid, you get **${BLACKLIST_ROLE_NAME}** and cannot gamble for **1 day**!`
        });
      }

      if (cmd === 'repay') {
        const loan = persistedState.loans[interaction.user.id];
        if (!loan) return interaction.reply({ content: 'ℹ️ You do not have an active loan.', flags: MessageFlags.Ephemeral });

        const owed = parseBigIntAmount(loan.amountOwed) ?? 0n;
        const bal = getBalance(interaction.user.id);
        const requestedRaw = interaction.options.getString('amount');
        const requested = requestedRaw ? parseBigIntAmount(requestedRaw) : null;
        if (requestedRaw && (!requested || requested <= 0n)) {
          return interaction.reply({ content: '❌ Enter a valid positive integer amount.', flags: MessageFlags.Ephemeral });
        }
        const targetPay = requested && requested < owed ? requested : owed;

        if (targetPay > bal) {
          return interaction.reply({
            content: `❌ You only have **${formatCoins(bal)}** coins (owed: **${formatCoins(owed)}**).`,
            flags: MessageFlags.Ephemeral
          });
        }

        const nextBal = addUserBalance(interaction.user.id, -targetPay);
        const remainingDebt = owed - targetPay;
        if (remainingDebt <= 0n) {
          delete persistedState.loans[interaction.user.id];
          saveState();
          return interaction.reply({
            content: `✅ Loan fully repaid (**-${formatCoins(targetPay)}** coins)! Remaining balance: **${formatCoins(nextBal)}**.`
          });
        }
        loan.amountOwed = remainingDebt.toString();
        saveState();
        return interaction.reply({
          content: `💳 Repaid **${formatCoins(targetPay)}** coins. Remaining loan: **${formatCoins(remainingDebt)}** | Balance: **${formatCoins(nextBal)}**.`
        });
      }

      const gamblingGames = [
        'coinflip',
        'slots',
        'dice',
        'roulette',
        'crash',
        'blackjack',
        'highlow',
        'mines',
        'tower',
        'wheel',
        'scratch',
        'rps',
        'limbo',
        'keno',
        'plinko',
        'baccarat',
        'jackpot'
      ];

      if (cmd === 'random_gamble') {
        const banMsg = checkGamblingBan();
        if (banMsg) return interaction.reply({ content: banMsg, flags: MessageFlags.Ephemeral });
        const amountBig = parseBigIntAmount(interaction.options.getString('amount'));
        if (!amountBig || amountBig <= 0n) {
          return interaction.reply({ content: '❌ Enter a valid positive integer amount.', flags: MessageFlags.Ephemeral });
        }
        const chosenGame = gamblingGames[Math.floor(Math.random() * gamblingGames.length)];
        return executeGamblingGame(interaction, chosenGame, amountBig);
      }

      if (gamblingGames.includes(cmd)) {
        const banMsg = checkGamblingBan();
        if (banMsg) return interaction.reply({ content: banMsg, flags: MessageFlags.Ephemeral });
        const amountBig = parseBigIntAmount(interaction.options.getString('amount'));
        if (!amountBig || amountBig <= 0n) {
          return interaction.reply({ content: '❌ Enter a valid positive integer amount.', flags: MessageFlags.Ephemeral });
        }
        return executeGamblingGame(interaction, cmd, amountBig);
      }

      if (cmd === 'duel') {
        const banMsg = checkGamblingBan();
        if (banMsg) return interaction.reply({ content: banMsg, flags: MessageFlags.Ephemeral });
        const opponent = interaction.options.getUser('user');
        const amountBig = parseBigIntAmount(interaction.options.getString('amount'));
        const sideOpt = interaction.options.getString('side') || (Math.random() < 0.5 ? 'heads' : 'tails');

        if (!amountBig || amountBig <= 0n) {
          return interaction.reply({ content: '❌ Enter a valid positive integer amount.', flags: MessageFlags.Ephemeral });
        }
        if (!opponent || opponent.bot || opponent.id === interaction.user.id) {
          return interaction.reply({ content: '❌ Pick another real user (not yourself or a bot) to bet against.', flags: MessageFlags.Ephemeral });
        }
        if (getActiveGamblingBan(opponent.id, Date.now())) {
          return interaction.reply({ content: `❌ **${opponent.username}** is currently blacklisted from gambling.`, flags: MessageFlags.Ephemeral });
        }
        const challengerBal = getBalance(interaction.user.id);
        const opponentBal = getBalance(opponent.id);
        if (amountBig > challengerBal) {
          return interaction.reply({ content: `❌ You don't have enough coins (**${formatCoins(challengerBal)}** available).`, flags: MessageFlags.Ephemeral });
        }
        if (amountBig > opponentBal) {
          return interaction.reply({ content: `❌ **${opponent.username}** only has **${formatCoins(opponentBal)}** coins.`, flags: MessageFlags.Ephemeral });
        }

        const duelId = `${interaction.user.id}_${opponent.id}_${Date.now()}`;
        activeDuels.set(duelId, {
          challengerId: interaction.user.id,
          opponentId: opponent.id,
          amount: amountBig.toString(),
          challengerPick: sideOpt,
          expiresAt: Date.now() + DUEL_TIMEOUT_MS
        });

        const embed = new EmbedBuilder()
          .setTitle('⚔️ 1v1 Coin Bet Challenge')
          .setDescription(
            `${interaction.user} challenges ${opponent} for **${formatCoins(amountBig)}** coins each!\n` +
            `• **Pot:** **${formatCoins(amountBig * 2n)}** coins\n` +
            `• **${interaction.user.username}'s pick:** **${sideOpt === 'heads' ? 'Heads' : 'Tails'}**\n` +
            `• **Expires in:** 60 seconds`
          )
          .setColor(0xfee75c);

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`duel_accept_${duelId}`).setLabel('Accept Bet').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`duel_decline_${duelId}`).setLabel('Decline').setStyle(ButtonStyle.Danger)
        );

        setTimeout(() => activeDuels.delete(duelId), DUEL_TIMEOUT_MS + 1000);
        return interaction.reply({ content: `${opponent}`, embeds: [embed], components: [row] });
      }

      if (cmd === 'transfer') {
        const recipient = interaction.options.getUser('user');
        const amountBig = parseBigIntAmount(interaction.options.getString('amount'));
        if (!amountBig || amountBig <= 0n) {
          return interaction.reply({ content: '❌ Enter a valid positive integer amount.', flags: MessageFlags.Ephemeral });
        }
        if (!recipient || recipient.bot || recipient.id === interaction.user.id) {
          return interaction.reply({ content: '❌ Pick another real user (not yourself or a bot) to transfer coins to.', flags: MessageFlags.Ephemeral });
        }
        const senderBal = getBalance(interaction.user.id);
        if (amountBig > senderBal) {
          return interaction.reply({ content: `❌ You don't have enough coins. Your balance is **${formatCoins(senderBal)}**.`, flags: MessageFlags.Ephemeral });
        }
        const nextSenderBal = addUserBalance(interaction.user.id, -amountBig);
        const nextRecipientBal = addUserBalance(recipient.id, amountBig);
        return interaction.reply({
          content:
            `💸 ${interaction.user} transferred **${formatCoins(amountBig)}** coins to ${recipient}!\n` +
            `• **Your new balance:** **${formatCoins(nextSenderBal)}**\n` +
            `• **${recipient.username}'s new balance:** **${formatCoins(nextRecipientBal)}**`
        });
      }

      if (cmd === 'poolbet') {
        const banMsg = checkGamblingBan();
        if (banMsg) return interaction.reply({ content: banMsg, flags: MessageFlags.Ephemeral });
        const amountBig = parseBigIntAmount(interaction.options.getString('amount'));
        if (!amountBig || amountBig <= 0n) {
          return interaction.reply({ content: '❌ Enter a valid positive integer amount.', flags: MessageFlags.Ephemeral });
        }
        const sideOpt = interaction.options.getString('side') || (Math.random() < 0.5 ? 'heads' : 'tails');
        const hostBal = getBalance(interaction.user.id);
        if (amountBig > hostBal) {
          return interaction.reply({ content: `❌ Not enough coins (**${formatCoins(hostBal)}** available).`, flags: MessageFlags.Ephemeral });
        }

        const poolId = `${interaction.user.id}_${Date.now()}`;
        const pool = {
          hostId: interaction.user.id,
          amount: amountBig.toString(),
          hostSide: sideOpt,
          entrants: new Set(),
          expiresAt: Date.now() + POOLBET_DURATION_MS,
          settled: false
        };
        activePoolBets.set(poolId, pool);

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`pool_join_${poolId}`).setLabel('Join').setStyle(ButtonStyle.Primary)
        );
        await interaction.reply({ embeds: [buildPoolBetEmbed(pool)], components: [row] });
        setTimeout(() => settlePoolBet(interaction, poolId).catch(() => {}), POOLBET_DURATION_MS);
        return;
      }

      if (cmd.startsWith('dm_')) {
        const targetUser = interaction.options.getUser('user');
        if (!targetUser || targetUser.bot) {
          return interaction.reply({ content: '❌ Pick a real user (not a bot).', flags: MessageFlags.Ephemeral });
        }

        if (cmd === 'dm_ghost') {
          const customText = interaction.options.getString('text')?.trim();
          const ghosts = [
            '👀 *Someone is watching your Discord status from the shadows...*',
            '👻 *Boo. Did you check behind you?*',
            '🕯️ *A mysterious message arrived from nowhere...*',
            '👁️ *We know what you did in general chat...*'
          ];
          const msg = customText || ghosts[Math.floor(Math.random() * ghosts.length)];
          const ok = await targetUser.send(msg).catch(() => null);
          return interaction.reply({
            content: ok ? `👻 Sent ghost troll DM to **${targetUser.tag}**.` : `❌ Could not DM **${targetUser.tag}** (DMs closed).`,
            flags: MessageFlags.Ephemeral
          });
        }

        if (cmd === 'dm_fakeban') {
          const reason = interaction.options.getString('reason') || 'Being way too cool in chat';
          const serverName = interaction.guild?.name || 'the server';
          const embed = new EmbedBuilder()
            .setTitle('🔨 You have been banned (JUST KIDDING)')
            .setDescription(
              `You were **permanently banned** from **${serverName}**.\n` +
              `• **Reason:** ${reason}\n\n` +
              `*(Relax, it is a prank — you are still in the server!)*`
            )
            .setColor(0xed4245);
          const ok = await targetUser.send({ embeds: [embed] }).catch(() => null);
          return interaction.reply({
            content: ok ? `🔨 Sent fake ban troll DM to **${targetUser.tag}**.` : `❌ Could not DM **${targetUser.tag}**.`,
            flags: MessageFlags.Ephemeral
          });
        }

        if (cmd === 'dm_fakenitro') {
          const embed = new EmbedBuilder()
            .setTitle('🎁 A WILD NITRO GIFT APPEARED!')
            .setDescription(
              `Someone gifted you **Discord Nitro (1 Year)**!\n\n` +
              `👉 **Claim here:** ||Never gonna give you up, never gonna let you down 😄||`
            )
            .setColor(0xf47fff);
          const ok = await targetUser.send({ embeds: [embed] }).catch(() => null);
          return interaction.reply({
            content: ok ? `🎁 Sent fake Nitro troll DM to **${targetUser.tag}**.` : `❌ Could not DM **${targetUser.tag}**.`,
            flags: MessageFlags.Ephemeral
          });
        }

        if (cmd === 'dm_rickroll') {
          const ok = await targetUser
            .send(
              `🎵 **Secret VIP Clip Unlocked:**\n` +
              `||We're no strangers to love~ You know the rules and so do I~ 🕺🎶||\n` +
              `https://www.youtube.com/watch?v=dQw4w9WgXcQ`
            )
            .catch(() => null);
          return interaction.reply({
            content: ok ? `🕺 Rickrolled **${targetUser.tag}** in DMs!` : `❌ Could not DM **${targetUser.tag}**.`,
            flags: MessageFlags.Ephemeral
          });
        }

        if (cmd === 'dm_virus') {
          const ok = await targetUser
            .send(
              `⚠️ **[FAKE SYSTEM ALERT]** ⚠️\n` +
              `Scanning your Discord profile...\n` +
              `• **Result:** 99.9% Skill Issue detected 🧠💥\n` +
              `*(Prank alert — your device is completely fine!)*`
            )
            .catch(() => null);
          return interaction.reply({
            content: ok ? `⚠️ Sent fake scan troll DM to **${targetUser.tag}**.` : `❌ Could not DM **${targetUser.tag}**.`,
            flags: MessageFlags.Ephemeral
          });
        }

        if (cmd === 'dm_ping') {
          await interaction.reply({ content: `🔔 Sending 3 quick DM pings to **${targetUser.tag}**...`, flags: MessageFlags.Ephemeral });
          for (let i = 1; i <= 3; i++) {
            const ok = await targetUser.send(`🔔 *Ping #${i}* — wake up!`).catch(() => null);
            if (!ok) break;
            await sleep(1000);
          }
          return;
        }

        if (cmd === 'dm_fakewarn') {
          const reason = interaction.options.getString('reason') || 'Forgotting to say hi';
          const serverName = interaction.guild?.name || 'Server';
          const embed = new EmbedBuilder()
            .setTitle(`⚠️ Official Fake Warning — ${serverName}`)
            .setDescription(`You received **1/3** imaginary warnings.\n• **Reason:** ${reason}\n\n*(100% fake troll warning)*`)
            .setColor(0xfee75c);
          const ok = await targetUser.send({ embeds: [embed] }).catch(() => null);
          return interaction.reply({
            content: ok ? `⚠️ Sent fake warning DM to **${targetUser.tag}**.` : `❌ Could not DM **${targetUser.tag}**.`,
            flags: MessageFlags.Ephemeral
          });
        }

        if (cmd === 'dm_jumpscare') {
          const ok = await targetUser
            .send(`.\n.\n.\n.\n.\n👻💀 **BOO!!** 💀👻\nDid I get you?`)
            .catch(() => null);
          return interaction.reply({
            content: ok ? `💀 Sent jumpscare DM to **${targetUser.tag}**.` : `❌ Could not DM **${targetUser.tag}**.`,
            flags: MessageFlags.Ephemeral
          });
        }

        if (cmd === 'dm_tax') {
          const ok = await targetUser
            .send(
              `🧾 **DISCORD BREATHING TAX INVOICE**\n` +
              `• **Amount Due:** **999,999,999** imaginary coins\n` +
              `• **Due Date:** Yesterday\n` +
              `*(Just trolling you 😄)*`
            )
            .catch(() => null);
          return interaction.reply({
            content: ok ? `🧾 Sent fake tax bill DM to **${targetUser.tag}**.` : `❌ Could not DM **${targetUser.tag}**.`,
            flags: MessageFlags.Ephemeral
          });
        }

        if (cmd === 'dm_spamemoji') {
          const pool = ['🤡', '💀', '👻', '🐸', '🍌', '🔥', '🦆', '🎉', '🛸', '🗿'];
          let wall = '';
          for (let i = 0; i < 120; i++) wall += pool[Math.floor(Math.random() * pool.length)];
          const ok = await targetUser.send(wall).catch(() => null);
          return interaction.reply({
            content: ok ? `🤡 Sent emoji wall DM to **${targetUser.tag}**.` : `❌ Could not DM **${targetUser.tag}**.`,
            flags: MessageFlags.Ephemeral
          });
        }
      }

      if (cmd === 'snipe') {
        const count = interaction.options.getInteger('amount') || 1;
        const now = Date.now();
        const validMessages = pruneExpiredSnipes(interaction.channelId, now);
        if (validMessages.length === 0) {
          return interaction.reply({
            content: '🕵️ No deleted messages found in the **past 5 hours** in this channel.',
            flags: MessageFlags.Ephemeral
          });
        }
        const slice = validMessages.slice(0, count);
        const embed = new EmbedBuilder()
          .setTitle(`🕵️ Deleted Messages (Past 5 Hours) — ${slice.length}/${validMessages.length}`)
          .setColor(0x2b2d31)
          .setTimestamp();

        for (let i = 0; i < slice.length; i++) {
          const item = slice[i];
          const attachLine = item.attachments.length ? `\n📎 Attachments: ${item.attachments.join(', ')}` : '';
          embed.addFields({
            name: `${i + 1}. ${item.authorTag} — ${formatTimeAgo(now - item.deletedAt)} ago`,
            value: `${item.content.slice(0, 900)}${attachLine}`.slice(0, 1024),
            inline: false
          });
        }
        return interaction.reply({ embeds: [embed] });
      }

      if (cmd === 'givecommandspermission') {
        if (!isStaff(actorMember)) {
          return interaction.reply({
            content: '🚫 Solo staff puede otorgar o revocar permisos de comandos.',
            flags: MessageFlags.Ephemeral
          });
        }
        let targetMember = null;
        const userOpt = interaction.options.getUser('user');
        const usernameOpt = interaction.options.getString('username')?.trim();
        if (userOpt) {
          targetMember = await fetchFreshMember(interaction.guild, userOpt.id);
        } else if (usernameOpt) {
          await interaction.guild.members.fetch().catch(() => {});
          const cleanName = usernameOpt.replace(/^@/, '').toLowerCase();
          targetMember =
            interaction.guild.members.cache.get(usernameOpt) ||
            interaction.guild.members.cache.find(
              (m) =>
                m.user.username.toLowerCase() === cleanName ||
                m.displayName.toLowerCase() === cleanName ||
                m.user.tag.toLowerCase() === cleanName
            ) ||
            null;
        }
        if (!targetMember) {
          return interaction.reply({ content: '❌ User not found in this server.', flags: MessageFlags.Ephemeral });
        }
        if (grantedCommandUsers.has(targetMember.id)) {
          grantedCommandUsers.delete(targetMember.id);
          syncGrantedUsersToState();
          return interaction.reply({
            content: `🔒 Command permission **revoked** for **${targetMember.user.username}** (\`${targetMember.id}\`).`,
            flags: MessageFlags.Ephemeral
          });
        }
        grantedCommandUsers.add(targetMember.id);
        syncGrantedUsersToState();
        return interaction.reply({
          content: `🔓 Command permission **granted** to **${targetMember.user.username}** (\`${targetMember.id}\`).`,
          flags: MessageFlags.Ephemeral
        });
      }

      const restrictedCmds = new Set([
        'nuke',
        'dm',
        'tungtungmute',
        'videoannouncementsconfig',
        'reaction_roles',
        'rredit',
        'instaroleadd'
      ]);
      if (restrictedCmds.has(cmd) && !canUseRestrictedCommands(actorMember, interaction.user.id)) {
        return interaction.reply({ content: '🚫 You do not have permission to use restricted commands.', flags: MessageFlags.Ephemeral });
      }

      if (cmd === 'instaroleadd') {
        const clearOpt = interaction.options.getBoolean('clear') || false;
        const roleOpt = interaction.options.getRole('role');
        if (clearOpt) {
          delete persistedState.autoRoles[interaction.guild.id];
          saveState();
          return interaction.reply({ content: '🗑️ Auto-role cleared for this server.', flags: MessageFlags.Ephemeral });
        }
        if (!roleOpt) {
          const currentRoleId = persistedState.autoRoles[interaction.guild.id];
          return interaction.reply({
            content: currentRoleId
              ? `ℹ️ Current join auto-role: <@&${currentRoleId}>. Use \`role:@role\` to update or \`clear:True\` to remove.`
              : 'ℹ️ No auto-role configured. Use `/instaroleadd role:@role` to set one.',
            flags: MessageFlags.Ephemeral
          });
        }
        persistedState.autoRoles[interaction.guild.id] = roleOpt.id;
        saveState();
        return interaction.reply({ content: `✅ Done! New members joining this server will automatically get ${roleOpt}.`, flags: MessageFlags.Ephemeral });
      }

      if (cmd === 'reaction_roles') {
        rrWizardSessions.set(interaction.user.id, {
          mode: 'create',
          guildId: interaction.guild.id,
          channelId: interaction.channel.id
        });
        return interaction.showModal(buildReactionRolesModal('create'));
      }

      if (cmd === 'rredit') {
        const messageId = interaction.options.getString('message_id').trim();
        const existing = persistedState.reactionPanels[messageId];
        if (!existing || existing.guildId !== interaction.guild.id) {
          return interaction.reply({ content: '❌ Could not find any Reaction Roles panel with that `message_id`.', flags: MessageFlags.Ephemeral });
        }
        rrWizardSessions.set(interaction.user.id, {
          mode: 'edit',
          guildId: interaction.guild.id,
          channelId: existing.channelId,
          targetMessageId: messageId
        });
        return interaction.showModal(
          buildReactionRolesModal('edit', {
            title: existing.title,
            description: existing.description,
            pairsText: existing.mappings.map((m) => `${m.emoji} = <@&${m.roleId}>`).join('\n')
          })
        );
      }

      if (cmd === 'videoannouncementsconfig') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const targetChannel = interaction.options.getChannel('channel');
        const ytUrl = interaction.options.getString('youtube_url');
        const cfg = getGuildVideoConfig(interaction.guild.id);
        cfg.announcementChannelId = targetChannel.id;
        saveState();
        const addResult = await addYouTubeLinkToGuild(interaction.guild.id, ytUrl);
        return interaction.editReply({
          content: addResult.ok
            ? `✅ Configured in ${targetChannel}. Announcing **new videos only** (checked every 10s, no duplicates).`
            : `⚠️ Channel saved to ${targetChannel}, but: ${addResult.error}`,
          ...buildVideoConfigUI(interaction.guild.id)
        });
      }

      if (cmd === 'nuke') {
        const ch = interaction.channel;
        if (!ch || !ch.isTextBased()) return interaction.reply({ content: '❌ Invalid channel.', flags: MessageFlags.Ephemeral });
        await interaction.reply({ content: '☢️ Tactical nuke sequence authorized!', flags: MessageFlags.Ephemeral });
        await sleep(2000);
        await ch.send('tactical nuke incoming').catch(() => {});
        await sleep(5000);
        await ch.send('Starting nuke countdown').catch(() => {});
        for (let i = 1; i <= 5; i++) {
          await sleep(1000);
          await ch.send(`${i}...`).catch(() => {});
        }
        await ch.send(Array(380).fill('NUKE').join(' ').slice(0, 1990)).catch(() => {});
        return;
      }

      if (cmd === 'fortnite') {
        const ch = interaction.channel;
        if (!ch || !ch.isTextBased()) return interaction.reply({ content: '❌ Invalid channel.', flags: MessageFlags.Ephemeral });
        await interaction.reply({ content: '🌌 **FORTNITE — THE END (BLACK HOLE)** 🕳️ Launching 1,000+ emoji recreation...' });
        await ch.send(`🚀💥 **ROCKETS IGNITE & RIFT SKY TEARS OPEN!**\n${emojiGrid(16, 18, ['🚀', '💥', '⚡', '🌌', '🔥', '☄️'])}`).catch(() => {});
        await sleep(1800);
        await ch.send(`☄️🔮 **METEOR STRIKES THE ZERO POINT!**\n${emojiGrid(16, 18, ['☄️', '🌀', '🔮', '⚡', '💥', '🌟'])}`).catch(() => {});
        await sleep(1800);
        await ch.send(`🌪️🏝️ **THE ISLAND IS SUCKED INTO THE VORTEX!**\n${emojiGrid(16, 18, ['🌪️', '🏝️', '🌊', '🏠', '🌲', '💨'])}`).catch(() => {});
        await sleep(1800);
        await ch.send({
          embeds: [
            new EmbedBuilder()
              .setTitle('🕳️ ⚫ 🌌 THE BLACK HOLE — EVERYTHING IS GONE 🌌 ⚫ 🕳️')
              .setDescription(`**1,000+ EMOJI EVENT SEQUENCE COMPLETE**\n\n${buildBlackHoleArt(18)}\n\n${emojiGrid(8, 18, ['⚫', '🕳️', '🌑', '⬛'])}`)
              .setColor(0x05060a)
              .setFooter({ text: 'Fortnite Chapter 1 • The End (Black Hole)' })
          ]
        }).catch(() => {});
        return;
      }

      if (cmd === 'tungtungmute') {
        const targetUser = interaction.options.getUser('user');
        const minutes = Math.min(10080, Math.max(1, interaction.options.getInteger('minutes') || 5));
        const targetMember = await fetchFreshMember(interaction.guild, targetUser.id);
        if (!targetMember) return interaction.reply({ content: '❌ User not found in this server.', flags: MessageFlags.Ephemeral });
        if (!targetMember.moderatable) return interaction.reply({ content: '❌ Cannot timeout this user.', flags: MessageFlags.Ephemeral });

        const phrase = TUNGTUNG_VARIATIONS[Math.floor(Math.random() * TUNGTUNG_VARIATIONS.length)];
        await interaction.reply({ content: `🏏 Triggering tung tung mute for **${targetUser.tag}** in 2 seconds...`, flags: MessageFlags.Ephemeral });
        const ch = interaction.channel;
        if (ch && ch.isTextBased()) await ch.send(`🏏 **${phrase}** (${targetUser})`).catch(() => {});
        await sleep(2000);
        await targetMember.timeout(minutes * 60 * 1000, `Tung Tung Mute: ${phrase}`).catch(() => null);
        if (ch && ch.isTextBased()) {
          await ch.send(`🔇 **${targetUser.tag}** has been muted for **${minutes} minute(s)** after *"${phrase}"*.`).catch(() => {});
        }
        return;
      }

      if (cmd === 'dm') {
        const user = interaction.options.getUser('user');
        const text = interaction.options.getString('message');
        const senderName = actorMember?.displayName || interaction.user.globalName || interaction.user.username;
        const serverName = interaction.guild?.name || 'Discord';
        const sent = await user.send(`📩 Message from **${serverName}**:\n${text}\n\n[sent by *${senderName}*]`).catch(() => null);
        return interaction.reply({
          content: sent ? `✅ Sent DM to **${user.tag}**.` : `❌ Could not DM **${user.tag}**.`,
          flags: MessageFlags.Ephemeral
        });
      }
    }

    if (interaction.isModalSubmit()) {
      if (interaction.customId === 'rr_template_modal') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const session = rrWizardSessions.get(interaction.user.id);
        if (!session || !interaction.guild) {
          return interaction.editReply({ content: '❌ Session expired. Run `/reaction_roles` again.' });
        }
        const title = interaction.fields.getTextInputValue('rr_title').trim();
        const description = interaction.fields.getTextInputValue('rr_description').trim();
        const { mappings, errors } = await parseEmojiRoleLines(interaction.guild, interaction.fields.getTextInputValue('rr_pairs'));
        if (mappings.length === 0) {
          return interaction.editReply({
            content: '❌ Could not parse any valid pair. Use `emoji = @role` one per line.' + (errors.length ? `\n${errors.join('\n')}` : '')
          });
        }
        const embed = buildReactionRoleEmbed(title, description, mappings);

        if (session.mode === 'create') {
          const targetChannel = interaction.guild.channels.cache.get(session.channelId);
          if (!targetChannel || !targetChannel.isTextBased()) return interaction.editReply({ content: '❌ Could not access channel.' });
          const panelMsg = await targetChannel.send({ embeds: [embed] }).catch(() => null);
          if (!panelMsg) return interaction.editReply({ content: '❌ Could not send panel message.' });
          for (const m of mappings) await panelMsg.react(m.emoji).catch(() => {});
          persistedState.reactionPanels[panelMsg.id] = { guildId: interaction.guild.id, channelId: targetChannel.id, title, description, mappings };
          saveState();
          rrWizardSessions.delete(interaction.user.id);
          return interaction.editReply({ content: `✅ Panel created with **${mappings.length}** role(s).` });
        }

        if (session.mode === 'edit') {
          const targetChannel = interaction.guild.channels.cache.get(session.channelId);
          const panelMsg = targetChannel ? await targetChannel.messages.fetch(session.targetMessageId).catch(() => null) : null;
          if (!panelMsg) return interaction.editReply({ content: '❌ Original panel not found.' });
          await panelMsg.edit({ embeds: [embed] }).catch(() => {});
          await panelMsg.reactions.removeAll().catch(() => {});
          for (const m of mappings) await panelMsg.react(m.emoji).catch(() => {});
          persistedState.reactionPanels[panelMsg.id] = { guildId: interaction.guild.id, channelId: targetChannel.id, title, description, mappings };
          saveState();
          rrWizardSessions.delete(interaction.user.id);
          return interaction.editReply({ content: `✅ Panel updated with **${mappings.length}** role(s).` });
        }
      }

      if (interaction.customId.startsWith('yt_add_modal_')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const guildId = interaction.customId.replace('yt_add_modal_', '');
        const res = await addYouTubeLinkToGuild(guildId, interaction.fields.getTextInputValue('yt_new_url'));
        if (!res.ok) return interaction.editReply({ content: `❌ ${res.error}` });
        return interaction.editReply({
          content: `✅ Added **${res.url}**.`,
          ...buildVideoConfigUI(guildId)
        });
      }
    }

    if (interaction.isButton()) {
      if (interaction.customId.startsWith('pool_join_')) {
        const poolId = interaction.customId.replace('pool_join_', '');
        const pool = activePoolBets.get(poolId);
        if (!pool || pool.settled || Date.now() > pool.expiresAt) {
          return interaction.reply({ content: '❌ This pool bet is already closed.', flags: MessageFlags.Ephemeral });
        }
        const ban = getActiveGamblingBan(interaction.user.id, Date.now());
        if (ban) {
          return interaction.reply({ content: `🚫 You are blacklisted from gambling (**${formatTimeAgo(ban.expiresAt - Date.now())}** left).`, flags: MessageFlags.Ephemeral });
        }
        if (interaction.user.id === pool.hostId) {
          return interaction.reply({ content: '❌ You are the host of this bet.', flags: MessageFlags.Ephemeral });
        }
        if (pool.entrants.has(interaction.user.id)) {
          return interaction.reply({ content: 'ℹ️ You already joined this bet.', flags: MessageFlags.Ephemeral });
        }
        const betAmt = parseBigIntAmount(pool.amount) ?? 0n;
        if (betAmt > getBalance(interaction.user.id)) {
          return interaction.reply({ content: `❌ You need **${formatCoins(betAmt)}** coins to join.`, flags: MessageFlags.Ephemeral });
        }
        if (betAmt * BigInt(pool.entrants.size + 1) > getBalance(pool.hostId)) {
          return interaction.reply({ content: `❌ <@${pool.hostId}> cannot cover another challenger right now.`, flags: MessageFlags.Ephemeral });
        }
        pool.entrants.add(interaction.user.id);
        await interaction.update({ embeds: [buildPoolBetEmbed(pool)] }).catch(() => {});
        return;
      }

      if (interaction.customId.startsWith('duel_accept_') || interaction.customId.startsWith('duel_decline_')) {
        const isAccept = interaction.customId.startsWith('duel_accept_');
        const duelId = interaction.customId.replace(/^duel_(accept|decline)_/, '');
        const duel = activeDuels.get(duelId);
        if (!duel || Date.now() > duel.expiresAt) {
          activeDuels.delete(duelId);
          return interaction.reply({ content: '❌ This bet challenge expired.', flags: MessageFlags.Ephemeral });
        }
        if (interaction.user.id !== duel.opponentId) {
          return interaction.reply({ content: '🚫 Only the challenged user can respond to this bet.', flags: MessageFlags.Ephemeral });
        }
        activeDuels.delete(duelId);

        const betAmt = parseBigIntAmount(duel.amount) ?? 0n;

        if (!isAccept) {
          return interaction.update({
            content: `❌ <@${duel.opponentId}> declined the **${formatCoins(betAmt)}** coin bet from <@${duel.challengerId}>.`,
            embeds: [],
            components: []
          });
        }

        const ban = getActiveGamblingBan(interaction.user.id, Date.now());
        if (ban) {
          return interaction.reply({ content: `🚫 You are blacklisted from gambling (**${formatTimeAgo(ban.expiresAt - Date.now())}** left).`, flags: MessageFlags.Ephemeral });
        }

        if (betAmt > getBalance(duel.challengerId) || betAmt > getBalance(duel.opponentId)) {
          return interaction.update({ content: '❌ Bet cancelled because one player lacks enough coins.', embeds: [], components: [] });
        }

        let outcome = Math.random() < 0.5 ? 'heads' : 'tails';
        if (isGodMode(duel.challengerId) && !isGodMode(duel.opponentId)) {
          outcome = duel.challengerPick;
        } else if (isGodMode(duel.opponentId) && !isGodMode(duel.challengerId)) {
          outcome = duel.challengerPick === 'heads' ? 'tails' : 'heads';
        }

        const challengerWon = outcome === duel.challengerPick;
        const winnerId = challengerWon ? duel.challengerId : duel.opponentId;
        const loserId = challengerWon ? duel.opponentId : duel.challengerId;
        const nextWinnerBal = addUserBalance(winnerId, betAmt);
        const nextLoserBal = addUserBalance(loserId, -betAmt);

        return interaction.update({
          content:
            `🪙 Coin landed on **${outcome === 'heads' ? 'Heads' : 'Tails'}**!\n` +
            `🏆 <@${winnerId}> won **+${formatCoins(betAmt)}** coins from <@${loserId}>! ` +
            `(Balances: <@${winnerId}> **${formatCoins(nextWinnerBal)}** | <@${loserId}> **${formatCoins(nextLoserBal)}**)`,
          embeds: [],
          components: []
        });
      }

      if (interaction.customId.startsWith('yt_add_btn_')) {
        if (!canUseRestrictedCommands(actorMember, interaction.user.id)) {
          return interaction.reply({ content: '🚫 No permission to add links.', flags: MessageFlags.Ephemeral });
        }
        const guildId = interaction.customId.replace('yt_add_btn_', '');
        const modal = new ModalBuilder()
          .setCustomId(`yt_add_modal_${guildId}`)
          .setTitle('Add YouTube Link')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('yt_new_url')
                .setLabel('YouTube Channel URL or @handle')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('https://www.youtube.com/@ChannelName')
                .setRequired(true)
            )
          );
        return interaction.showModal(modal);
      }
    }
  } catch (err) {
    console.error('Error handling interaction:', err);
    if (interaction.isRepliable()) {
      const payload = { content: '❌ Hubo un error al procesar este comando.', flags: MessageFlags.Ephemeral };
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  }
});

client.login(TOKEN);
