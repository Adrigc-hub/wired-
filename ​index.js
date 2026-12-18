const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ChannelType,
  MessageFlags
} = require('discord.js');
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.WIRED_TOKEN || process.env.DISCORD_TOKEN || process.env.TOKEN;
const CLIENT_ID = process.env.WIRED_CLIENT_ID || process.env.CLIENT_ID;
const GUILD_ID = process.env.WIRED_GUILD_ID || process.env.GUILD_ID;

if (!TOKEN || !CLIENT_ID) {
  console.error('Missing TOKEN (or DISCORD_TOKEN / WIRED_TOKEN) or CLIENT_ID in environment variables.');
  process.exit(1);
}

process.on('unhandledRejection', (err) => console.error('UnhandledRejection:', err));
process.on('uncaughtException', (err) => console.error('UncaughtException:', err));

// --- Simple JSON Persistence ---
const DATA_FILE = path.join(__dirname, 'wired_data.json');
let db = {
  economy: {}, // { userId: { balance: number, lastDaily: number } }
  rrPanels: {} // { messageId: { channelId, guildId, title, roles: [{ roleId, label, emoji }] } }
};

function loadDB() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      db = { economy: raw.economy || {}, rrPanels: raw.rrPanels || {} };
    }
  } catch (err) {
    console.error('Error loading database:', err);
  }
}

function saveDB() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
  } catch (err) {
    console.error('Error saving database:', err);
  }
}

loadDB();

function getAccount(userId) {
  if (!db.economy[userId]) {
    db.economy[userId] = { balance: 1000, lastDaily: 0 };
    saveDB();
  }
  return db.economy[userId];
}

function buildRRComponents(roles) {
  const rows = [];
  for (let i = 0; i < roles.length && i < 25; i += 5) {
    const row = new ActionRowBuilder();
    const chunk = roles.slice(i, i + 5);
    for (const r of chunk) {
      const btn = new ButtonBuilder()
        .setCustomId(`rr_toggle:${r.roleId}`)
        .setLabel(r.label.slice(0, 80))
        .setStyle(ButtonStyle.Primary);
      if (r.emoji) {
        try { btn.setEmoji(r.emoji); } catch (_) {}
      }
      row.addComponents(btn);
    }
    rows.push(row);
  }
  return rows;
}

function buildRREmbed(title, roles) {
  const list = roles.length
    ? roles.map((r) => `${r.emoji ? r.emoji + ' ' : ''}<@&${r.roleId}> — **${r.label}**`).join('\n')
    : 'No roles added yet.';
  return new EmbedBuilder()
    .setTitle(title)
    .setDescription(`Click a button below to add or remove a role:\n\n${list}`)
    .setColor(0x5865f2)
    .setFooter({ text: 'wired • Reaction Roles' });
}

// --- Slash Commands ---
const commandBuilders = [
  new SlashCommandBuilder()
    .setName('reactionroles')
    .setDescription('Create a button-based reaction role panel (no message ID needed)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .addStringOption((opt) => opt.setName('title').setDescription('Panel title').setRequired(true))
    .addRoleOption((opt) => opt.setName('role1').setDescription('First role').setRequired(true))
    .addStringOption((opt) => opt.setName('label1').setDescription('Button label for role 1 (optional)'))
    .addStringOption((opt) => opt.setName('emoji1').setDescription('Emoji for role 1 (optional)'))
    .addRoleOption((opt) => opt.setName('role2').setDescription('Second role (optional)'))
    .addStringOption((opt) => opt.setName('label2').setDescription('Button label for role 2 (optional)'))
    .addStringOption((opt) => opt.setName('emoji2').setDescription('Emoji for role 2 (optional)'))
    .addRoleOption((opt) => opt.setName('role3').setDescription('Third role (optional)'))
    .addStringOption((opt) => opt.setName('label3').setDescription('Button label for role 3 (optional)'))
    .addStringOption((opt) => opt.setName('emoji3').setDescription('Emoji for role 3 (optional)'))
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Target channel (defaults to current)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    ),

  new SlashCommandBuilder()
    .setName('rredit')
    .setDescription('Edit an existing reaction role panel in this channel (no message ID needed)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .addStringOption((opt) =>
      opt.setName('new_title').setDescription('New title for the selected panel (optional)')
    )
    .addRoleOption((opt) =>
      opt.setName('add_role').setDescription('Role to add to the selected panel (optional)')
    )
    .addStringOption((opt) =>
      opt.setName('add_label').setDescription('Button label for the added role (optional)')
    )
    .addStringOption((opt) =>
      opt.setName('add_emoji').setDescription('Emoji for the added role (optional)')
    ),

  new SlashCommandBuilder()
    .setName('message')
    .setDescription('Send an anonymous message as wired')
    .addStringOption((opt) => opt.setName('text').setDescription('Message content').setRequired(true))
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Target channel (optional)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    ),

  new SlashCommandBuilder()
    .setName('dm')
    .setDescription('Send a direct message to a user via wired')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addUserOption((opt) => opt.setName('user').setDescription('User to DM').setRequired(true))
    .addStringOption((opt) => opt.setName('text').setDescription('Message content').setRequired(true)),

  new SlashCommandBuilder()
    .setName('balance')
    .setDescription('Check your or another user\'s coin balance')
    .addUserOption((opt) => opt.setName('user').setDescription('Target user (optional)')),

  new SlashCommandBuilder()
    .setName('daily')
    .setDescription('Claim your daily 500 coins'),

  new SlashCommandBuilder()
    .setName('coinflip')
    .setDescription('Bet coins on a coin flip')
    .addStringOption((opt) =>
      opt
        .setName('side')
        .setDescription('Heads or tails')
        .setRequired(true)
        .addChoices({ name: 'Heads', value: 'heads' }, { name: 'Tails', value: 'tails' })
    )
    .addIntegerOption((opt) =>
      opt.setName('amount').setDescription('Amount to bet').setRequired(true).setMinValue(1)
    ),

  new SlashCommandBuilder()
    .setName('slots')
    .setDescription('Play the slot machine')
    .addIntegerOption((opt) =>
      opt.setName('amount').setDescription('Amount to bet').setRequired(true).setMinValue(1)
    ),

  new SlashCommandBuilder()
    .setName('leaderboard')
    .setDescription('Show the richest players')
];

const commandsJSON = commandBuilders.map((c) => c.toJSON());

// Temporary cache for pending /rredit selections: { userId: { newTitle, addRole, addLabel, addEmoji } }
const pendingEdits = new Map();

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

client.once('clientReady', async () => {
  console.log(`wired logged in as ${client.user.tag}`);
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

client.on('interactionCreate', async (interaction) => {
  try {
    // --- BUTTONS: Reaction Role Toggle ---
    if (interaction.isButton() && interaction.customId.startsWith('rr_toggle:')) {
      const roleId = interaction.customId.split(':')[1];
      const member = interaction.member;
      if (!interaction.guild || !member) {
        return interaction.reply({ content: '❌ Use this inside a server.', flags: MessageFlags.Ephemeral });
      }
      const role = interaction.guild.roles.cache.get(roleId);
      if (!role) {
        return interaction.reply({ content: '❌ That role no longer exists.', flags: MessageFlags.Ephemeral });
      }

      if (member.roles.cache.has(roleId)) {
        await member.roles.remove(roleId);
        return interaction.reply({ content: `➖ Removed role **${role.name}**.`, flags: MessageFlags.Ephemeral });
      } else {
        await member.roles.add(roleId);
        return interaction.reply({ content: `✅ Added role **${role.name}**.`, flags: MessageFlags.Ephemeral });
      }
    }

    // --- SELECT MENU: /rredit panel picker ---
    if (interaction.isStringSelectMenu() && interaction.customId === 'rredit_select') {
      const msgId = interaction.values[0];
      const pending = pendingEdits.get(interaction.user.id);
      const panel = db.rrPanels[msgId];

      if (!pending || !panel) {
        return interaction.reply({
          content: '❌ Edit session expired or panel not found. Run `/rredit` again.',
          flags: MessageFlags.Ephemeral
        });
      }

      if (pending.newTitle) panel.title = pending.newTitle;
      if (pending.addRole) {
        const exists = panel.roles.some((r) => r.roleId === pending.addRole.id);
        if (!exists && panel.roles.length < 25) {
          panel.roles.push({
            roleId: pending.addRole.id,
            label: pending.addLabel || pending.addRole.name,
            emoji: pending.addEmoji || null
          });
        }
      }

      const channel = await client.channels.fetch(panel.channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) {
        return interaction.reply({ content: '❌ Could not find the panel channel.', flags: MessageFlags.Ephemeral });
      }
      const targetMsg = await channel.messages.fetch(msgId).catch(() => null);
      if (!targetMsg) {
        return interaction.reply({ content: '❌ Could not find the panel message.', flags: MessageFlags.Ephemeral });
      }

      await targetMsg.edit({
        embeds: [buildRREmbed(panel.title, panel.roles)],
        components: buildRRComponents(panel.roles)
      });

      saveDB();
      pendingEdits.delete(interaction.user.id);

      return interaction.update({
        content: `✅ Updated panel **${panel.title}**!`,
        components: []
      });
    }

    if (!interaction.isChatInputCommand()) return;
    const cmd = interaction.commandName;

    // --- /reactionroles ---
    if (cmd === 'reactionroles') {
      const title = interaction.options.getString('title');
      const targetChannel = interaction.options.getChannel('channel') || interaction.channel;

      const roles = [];
      for (let i = 1; i <= 3; i++) {
        const role = interaction.options.getRole(`role${i}`);
        if (!role) continue;
        const label = interaction.options.getString(`label${i}`) || role.name;
        const emoji = interaction.options.getString(`emoji${i}`) || null;
        roles.push({ roleId: role.id, label, emoji });
      }

      const embed = buildRREmbed(title, roles);
      const components = buildRRComponents(roles);
      const sent = await targetChannel.send({ embeds: [embed], components });

      db.rrPanels[sent.id] = {
        channelId: targetChannel.id,
        guildId: interaction.guildId,
        title,
        roles
      };
      saveDB();

      return interaction.reply({
        content: `✅ Reaction role panel created in ${targetChannel}.`,
        flags: MessageFlags.Ephemeral
      });
    }

    // --- /rredit (No message ID needed) ---
    if (cmd === 'rredit') {
      const newTitle = interaction.options.getString('new_title');
      const addRole = interaction.options.getRole('add_role');
      const addLabel = interaction.options.getString('add_label');
      const addEmoji = interaction.options.getString('add_emoji');

      if (!newTitle && !addRole) {
        return interaction.reply({
          content: '❌ Provide at least `new_title` or `add_role` to edit a panel.',
          flags: MessageFlags.Ephemeral
        });
      }

      const panelsInChannel = Object.entries(db.rrPanels)
        .filter(([, p]) => p.channelId === interaction.channelId)
        .slice(-25);

      if (panelsInChannel.length === 0) {
        return interaction.reply({
          content: '❌ No reaction role panels found in this channel. Create one with `/reactionroles` first.',
          flags: MessageFlags.Ephemeral
        });
      }

      pendingEdits.set(interaction.user.id, { newTitle, addRole, addLabel, addEmoji });

      const menu = new StringSelectMenuBuilder()
        .setCustomId('rredit_select')
        .setPlaceholder('Select a reaction role panel to edit')
        .addOptions(
          panelsInChannel.map(([msgId, p]) => ({
            label: p.title.slice(0, 100),
            description: `${p.roles.length} role(s)`,
            value: msgId
          }))
        );

      return interaction.reply({
        content: 'Choose which reaction role panel in this channel you want to update:',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral
      });
    }

    // --- /message (Anonymous) ---
    if (cmd === 'message') {
      const text = interaction.options.getString('text');
      const targetChannel = interaction.options.getChannel('channel') || interaction.channel;
      if (!targetChannel || !targetChannel.isTextBased()) {
        return interaction.reply({ content: '❌ Invalid channel.', flags: MessageFlags.Ephemeral });
      }
      await targetChannel.send({ content: text });
      return interaction.reply({
        content: `✅ Anonymous message sent in ${targetChannel}.`,
        flags: MessageFlags.Ephemeral
      });
    }

    // --- /dm ---
    if (cmd === 'dm') {
      const user = interaction.options.getUser('user');
      const text = interaction.options.getString('text');
      try {
        await user.send({ content: text });
        return interaction.reply({ content: `✅ DM sent to **${user.username}**.`, flags: MessageFlags.Ephemeral });
      } catch {
        return interaction.reply({
          content: `❌ Could not DM **${user.username}** (they may have DMs closed).`,
          flags: MessageFlags.Ephemeral
        });
      }
    }

    // --- /balance ---
    if (cmd === 'balance') {
      const user = interaction.options.getUser('user') || interaction.user;
      const acc = getAccount(user.id);
      return interaction.reply({
        content: `💰 **${user.username}** has **${acc.balance.toLocaleString()}** coins.`
      });
    }

    // --- /daily ---
    if (cmd === 'daily') {
      const acc = getAccount(interaction.user.id);
      const cooldown = 24 * 60 * 60 * 1000;
      const remaining = acc.lastDaily + cooldown - Date.now();
      if (remaining > 0) {
        const nextSec = Math.floor((Date.now() + remaining) / 1000);
        return interaction.reply({
          content: `⏳ You already claimed your daily. Come back <t:${nextSec}:R>.`,
          flags: MessageFlags.Ephemeral
        });
      }
      acc.balance += 500;
      acc.lastDaily = Date.now();
      saveDB();
      return interaction.reply({
        content: `🎁 You claimed **500** coins! New balance: **${acc.balance.toLocaleString()}** coins.`
      });
    }

    // --- /coinflip ---
    if (cmd === 'coinflip') {
      const side = interaction.options.getString('side');
      const amount = interaction.options.getInteger('amount');
      const acc = getAccount(interaction.user.id);

      if (acc.balance < amount) {
        return interaction.reply({
          content: `❌ You only have **${acc.balance.toLocaleString()}** coins.`,
          flags: MessageFlags.Ephemeral
        });
      }

      const result = Math.random() < 0.5 ? 'heads' : 'tails';
      if (result === side) {
        acc.balance += amount;
        saveDB();
        return interaction.reply({
          content: `🪙 It landed on **${result}**! You won **+${amount.toLocaleString()}** coins. Balance: **${acc.balance.toLocaleString()}**`
        });
      } else {
        acc.balance -= amount;
        saveDB();
        return interaction.reply({
          content: `🪙 It landed on **${result}**! You lost **-${amount.toLocaleString()}** coins. Balance: **${acc.balance.toLocaleString()}**`
        });
      }
    }

    // --- /slots ---
    if (cmd === 'slots') {
      const amount = interaction.options.getInteger('amount');
      const acc = getAccount(interaction.user.id);

      if (acc.balance < amount) {
        return interaction.reply({
          content: `❌ You only have **${acc.balance.toLocaleString()}** coins.`,
          flags: MessageFlags.Ephemeral
        });
      }

      const symbols = ['🍒', '🍋', '🔔', '⭐', '💎'];
      const r1 = symbols[Math.floor(Math.random() * symbols.length)];
      const r2 = symbols[Math.floor(Math.random() * symbols.length)];
      const r3 = symbols[Math.floor(Math.random() * symbols.length)];

      let mult = 0;
      if (r1 === r2 && r2 === r3) mult = r1 === '💎' ? 10 : 5;
      else if (r1 === r2 || r2 === r3 || r1 === r3) mult = 2;

      if (mult > 0) {
        const profit = amount * (mult - 1);
        acc.balance += profit;
        saveDB();
        return interaction.reply({
          content: `🎰 | ${r1} | ${r2} | ${r3} |\n🎉 Winner (${mult}x)! Profit: **+${profit.toLocaleString()}** coins. Balance: **${acc.balance.toLocaleString()}**`
        });
      } else {
        acc.balance -= amount;
        saveDB();
        return interaction.reply({
          content: `🎰 | ${r1} | ${r2} | ${r3} |\n💸 You lost **-${amount.toLocaleString()}** coins. Balance: **${acc.balance.toLocaleString()}**`
        });
      }
    }

    // --- /leaderboard ---
    if (cmd === 'leaderboard') {
      const top = Object.entries(db.economy)
        .sort((a, b) => b[1].balance - a[1].balance)
        .slice(0, 10);

      const desc = top.length
        ? top.map(([id, data], i) => `**${i + 1}.** <@${id}> — **${data.balance.toLocaleString()}** coins`).join('\n')
        : 'No players yet.';

      const embed = new EmbedBuilder()
        .setTitle('🏆 wired Leaderboard')
        .setDescription(desc)
        .setColor(0xfee75c);

      return interaction.reply({ embeds: [embed] });
    }
  } catch (err) {
    console.error('Interaction error:', err);
    const payload = { content: '❌ Error executing command.', flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
  }
});

client.login(TOKEN);
