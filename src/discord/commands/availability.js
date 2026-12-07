import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { GuildRegistry } from '../services/guildRegistry.js';
import {
  exportPoll,
  getPollDates,
  getPollForExport,
  MAX_POLL_DAYS,
  publishPoll,
} from '../services/availabilityPollService.js';

const HOLIDAY_START = '2026-12-19';
const HOLIDAY_END = '2027-01-03';

function adminCommand(name, description) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false);
}

function canManagePolls(interaction) {
  return (
    GuildRegistry.isCommunityGuild(interaction.guildId) &&
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
  );
}

const denied = {
  content: 'Cette commande est réservée aux administrateurs du serveur communautaire.',
  flags: MessageFlags.Ephemeral,
};

export const availabilitySetupCommand = {
  communityOnly: true,
  data: adminCommand('dispos-setup', 'Publie un sondage de disponibilités dans ce salon')
    .addStringOption(option => option.setName('debut').setDescription('Date de début (AAAA-MM-JJ)'))
    .addStringOption(option => option.setName('fin').setDescription('Date de fin (AAAA-MM-JJ)')),
  async execute(interaction) {
    if (!canManagePolls(interaction)) return interaction.reply(denied);

    const start = interaction.options.getString('debut');
    const end = interaction.options.getString('fin');
    const dates = getPollDates(start ?? HOLIDAY_START, end ?? HOLIDAY_END);
    if ((start === null) !== (end === null) || !dates) {
      return interaction.reply({
        content: `Renseigne les deux dates au format AAAA-MM-JJ pour une période de 1 à ${MAX_POLL_DAYS} jours inclus, ou laisse les deux champs vides pour les dates des fêtes.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!interaction.channel?.isSendable()) {
      return interaction.reply({
        content: 'Ce salon ne permet pas de publier le sondage.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const message = await publishPoll(interaction.channel, dates);
    return interaction.editReply(`Sondage publié · ${message.url}`);
  },
};

export const availabilityExportCommand = {
  communityOnly: true,
  data: adminCommand(
    'dispos-export',
    'Exporte les réponses à un sondage au format CSV'
  ).addStringOption(option =>
    option
      .setName('message')
      .setDescription('Identifiant du message du sondage (dernier sondage par défaut)')
  ),
  async execute(interaction) {
    if (!canManagePolls(interaction)) return interaction.reply(denied);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const pollId = interaction.options.getString('message')?.trim();
    const poll = await getPollForExport(interaction.guildId, pollId);
    if (!poll) return interaction.editReply('Aucun sondage correspondant sur ce serveur.');

    const filename = `dispos-${poll.dates[0]}-${poll.dates.at(-1)}.csv`;
    return interaction.editReply({ files: [{ attachment: exportPoll(poll), name: filename }] });
  },
};
