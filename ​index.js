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
  console.error('Falta TOKEN (o DISCORD_TOKEN / WIRED_TOKEN) o CLIENT_ID en las variables de entorno.');
  process.exit(1);
}

process.on('unhandledRejection', (err) => console.error('UnhandledRejection:', err));
process.on('uncaughtException', (err) => console.error('UncaughtException:', err));

// --- Persistencia simple en JSON ---
const DATA_FILE = path.join(__dirname, 'wired_rr.json');
let rrPanels = {};

function loadDB() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      rrPanels = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) || {};
    }
  } catch (err) {
    console.error('Error cargando wired_rr.json:', err);
    rrPanels = {};
  }
}

function saveDB() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(rrPanels, null, 2));
  } catch (err) {
    console.error('Error guardando wired_rr.json:', err);
  }
}

loadDB();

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
        try {
          btn.setEmoji(r.emoji);
        } catch (_) {}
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
    : 'No hay roles agregados todavía.';
  return new EmbedBuilder()
    .setTitle(title)
    .setDescription(`Toca un botón abajo para darte o quitarte un rol:\n\n${list}`)
    .setColor(0x5865f2)
    .setFooter({ text: 'wired • Reaction Roles' });
}

// --- Comandos Slash ---
const commandBuilders = [
  new SlashCommandBuilder()
    .setName('reactionroles')
    .setDescription('Crea un panel de reaction roles con botones (sin ID de mensaje)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .addStringOption((opt) => opt.setName('title').setDescription('Título del panel').setRequired(true))
    .addRoleOption((opt) => opt.setName('role1').setDescription('Primer rol').setRequired(true))
    .addStringOption((opt) => opt.setName('label1').setDescription('Texto del botón 1 (opcional)'))
    .addStringOption((opt) => opt.setName('emoji1').setDescription('Emoji del botón 1 (opcional)'))
    .addRoleOption((opt) => opt.setName('role2').setDescription('Segundo rol (opcional)'))
    .addStringOption((opt) => opt.setName('label2').setDescription('Texto del botón 2 (opcional)'))
    .addStringOption((opt) => opt.setName('emoji2').setDescription('Emoji del botón 2 (opcional)'))
    .addRoleOption((opt) => opt.setName('role3').setDescription('Tercer rol (opcional)'))
    .addStringOption((opt) => opt.setName('label3').setDescription('Texto del botón 3 (opcional)'))
    .addStringOption((opt) => opt.setName('emoji3').setDescription('Emoji del botón 3 (opcional)'))
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Canal destino (por defecto el actual)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    ),

  new SlashCommandBuilder()
    .setName('rredit')
    .setDescription('Edita un panel de reaction roles de este canal (sin ID de mensaje)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .addStringOption((opt) =>
      opt.setName('new_title').setDescription('Nuevo título para el panel (opcional)')
    )
    .addRoleOption((opt) =>
      opt.setName('add_role').setDescription('Rol para agregar al panel (opcional)')
    )
    .addStringOption((opt) =>
      opt.setName('add_label').setDescription('Texto del botón para el rol nuevo (opcional)')
    )
    .addStringOption((opt) =>
      opt.setName('add_emoji').setDescription('Emoji para el rol nuevo (opcional)')
    )
];

const commandsJSON = commandBuilders.map((c) => c.toJSON());
const pendingEdits = new Map();

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

client.once('ready', async () => {
  console.log(`wired logged in as ${client.user.tag}`);
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  try {
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commandsJSON });
      console.log(`Registrados ${commandsJSON.length} comandos en el servidor ${GUILD_ID}.`);
    } else {
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commandsJSON });
      console.log(`Registrados ${commandsJSON.length} comandos globales.`);
    }
  } catch (err) {
    console.error('Error registrando comandos:', err);
  }
});

client.on('interactionCreate', async (interaction) => {
  try {
    // --- BOTONES: Dar / quitar rol ---
    if (interaction.isButton() && interaction.customId.startsWith('rr_toggle:')) {
      const roleId = interaction.customId.split(':')[1];
      if (!interaction.guild) {
        return interaction.reply({ content: 'Usa esto dentro de un servidor.', flags: MessageFlags.Ephemeral });
      }
      const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
      const role = interaction.guild.roles.cache.get(roleId);
      if (!member || !role) {
        return interaction.reply({ content: 'No se encontró el rol o el miembro.', flags: MessageFlags.Ephemeral });
      }

      if (member.roles.cache.has(roleId)) {
        await member.roles.remove(roleId);
        return interaction.reply({ content: `Se te quitó el rol **${role.name}**.`, flags: MessageFlags.Ephemeral });
      } else {
        await member.roles.add(roleId);
        return interaction.reply({ content: `Se te dio el rol **${role.name}**.`, flags: MessageFlags.Ephemeral });
      }
    }

    // --- MENÚ: Elegir panel en /rredit ---
    if (interaction.isStringSelectMenu() && interaction.customId === 'rredit_select') {
      const msgId = interaction.values[0];
      const pending = pendingEdits.get(interaction.user.id);
      const panel = rrPanels[msgId];

      if (!pending || !panel) {
        return interaction.reply({
          content: 'La sesión expiró o no se encontró el panel. Ejecuta `/rredit` otra vez.',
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
        return interaction.reply({ content: 'No se encontró el canal del panel.', flags: MessageFlags.Ephemeral });
      }
      const targetMsg = await channel.messages.fetch(msgId).catch(() => null);
      if (!targetMsg) {
        return interaction.reply({ content: 'No se encontró el mensaje del panel.', flags: MessageFlags.Ephemeral });
      }

      await targetMsg.edit({
        embeds: [buildRREmbed(panel.title, panel.roles)],
        components: buildRRComponents(panel.roles)
      });

      saveDB();
      pendingEdits.delete(interaction.user.id);

      return interaction.update({
        content: `Panel **${panel.title}** actualizado.`,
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

      rrPanels[sent.id] = {
        channelId: targetChannel.id,
        guildId: interaction.guildId,
        title,
        roles
      };
      saveDB();

      return interaction.reply({
        content: `Panel de reaction roles creado en ${targetChannel}.`,
        flags: MessageFlags.Ephemeral
      });
    }

    // --- /rredit ---
    if (cmd === 'rredit') {
      const newTitle = interaction.options.getString('new_title');
      const addRole = interaction.options.getRole('add_role');
      const addLabel = interaction.options.getString('add_label');
      const addEmoji = interaction.options.getString('add_emoji');

      if (!newTitle && !addRole) {
        return interaction.reply({
          content: 'Pon al menos `new_title` o `add_role` para editar el panel.',
          flags: MessageFlags.Ephemeral
        });
      }

      const panelsInChannel = Object.entries(rrPanels)
        .filter(([, p]) => p.channelId === interaction.channelId)
        .slice(-25);

      if (panelsInChannel.length === 0) {
        return interaction.reply({
          content: 'No hay paneles de reaction roles en este canal. Crea uno con `/reactionroles` primero.',
          flags: MessageFlags.Ephemeral
        });
      }

      pendingEdits.set(interaction.user.id, { newTitle, addRole, addLabel, addEmoji });

      const menu = new StringSelectMenuBuilder()
        .setCustomId('rredit_select')
        .setPlaceholder('Elige el panel que quieres editar')
        .addOptions(
          panelsInChannel.map(([msgId, p]) => ({
            label: p.title.slice(0, 100),
            description: `${p.roles.length} rol(es)`,
            value: msgId
          }))
        );

      return interaction.reply({
        content: 'Selecciona el panel de este canal que quieres actualizar:',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral
      });
    }
  } catch (err) {
    console.error('Interaction error:', err);
    const payload = { content: 'Error ejecutando el comando.', flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
  }
});

client.login(TOKEN);
