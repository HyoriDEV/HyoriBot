import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
} from 'discord.js';
import { availabilityPollsStore } from '../../storage/index.js';
import { logger } from '../../logger/index.js';

export const MAX_POLL_DAYS = 25;
export const AVAILABILITY_PREFIX = 'dispos:';

const DAY_MS = 86_400_000;
const REFRESH_DELAY_MS = 5000;
const STATUSES = {
  yes: { label: 'Oui', emoji: '✅', style: ButtonStyle.Success },
  likely: { label: 'Probablement', emoji: '🟨', style: ButtonStyle.Primary },
  unlikely: { label: 'Probablement pas', emoji: '🟧', style: ButtonStyle.Secondary },
  no: { label: 'Non', emoji: '❌', style: ButtonStyle.Danger },
};
const fullDate = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat('fr-FR', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const refreshes = new Map();

export function getPollDates(start, end) {
  const first = parsePollDate(start);
  const last = parsePollDate(end);
  const count = (last - first) / DAY_MS + 1;
  if (!Number.isInteger(count) || count < 1 || count > MAX_POLL_DAYS) return null;

  return Array.from({ length: count }, (_, index) =>
    new Date(first + index * DAY_MS).toISOString().slice(0, 10)
  );
}

function parsePollDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return NaN;
  return date.getTime();
}

function countStatuses(poll) {
  const totals = Object.fromEntries(
    poll.dates.map(date => [date, { yes: 0, likely: 0, unlikely: 0, no: 0 }])
  );
  for (const { answers } of Object.values(poll.responses)) {
    for (const [date, status] of Object.entries(answers)) totals[date][status]++;
  }
  return totals;
}

function renderPollEmbed(poll) {
  const totals = countStatuses(poll);
  const period = `${fullDate.format(new Date(poll.dates[0]))} – ${fullDate.format(new Date(poll.dates.at(-1)))}`;
  const lines = poll.dates.map(date => {
    const counts = Object.entries(STATUSES).map(
      ([key, status]) => `${status.emoji} ${totals[date][key]}`
    );
    return `**${shortDate.format(new Date(date))}** · ${counts.join(' · ')}`;
  });
  return new EmbedBuilder()
    .setTitle('Sondage de disponibilités')
    .setDescription(
      `**${period}**\nChoisis un statut, puis sélectionne les dates correspondantes.\n\n${lines.join('\n')}`
    );
}

function renderPollButtons() {
  const buttons = Object.entries(STATUSES).map(([key, status]) =>
    new ButtonBuilder()
      .setCustomId(`${AVAILABILITY_PREFIX}${key}`)
      .setLabel(status.label)
      .setEmoji(status.emoji)
      .setStyle(status.style)
  );
  buttons.push(
    new ButtonBuilder()
      .setCustomId(`${AVAILABILITY_PREFIX}mine`)
      .setLabel('Mes dispos')
      .setEmoji('📋')
      .setStyle(ButtonStyle.Secondary)
  );

  return new ActionRowBuilder().addComponents(buttons);
}

export async function publishPoll(channel, dates) {
  const poll = {
    guildId: channel.guildId,
    channelId: channel.id,
    dates,
    responses: {},
    revision: 0,
    publishedRevision: 0,
  };
  const message = await channel.send({
    embeds: [renderPollEmbed(poll)],
    components: [renderPollButtons()],
  });
  try {
    await availabilityPollsStore.update(data => {
      data.polls[message.id] = poll;
      return data;
    });
  } catch (error) {
    await message.delete().catch(deleteError => {
      logger.warn(
        { error: deleteError, pollId: message.id },
        'Impossible de retirer le sondage non enregistré'
      );
    });
    throw error;
  }
  return message;
}

export async function getPollForExport(guildId, pollId) {
  const { polls } = await availabilityPollsStore.read();
  if (pollId) return polls[pollId]?.guildId === guildId ? polls[pollId] : null;

  return Object.values(polls).findLast(poll => poll.guildId === guildId) ?? null;
}

export function exportPoll(poll) {
  const rows = [['Joueur', ...poll.dates, 'Total Oui']];
  for (const { username, answers } of Object.values(poll.responses)) {
    if (!Object.keys(answers).length) continue;
    const statuses = poll.dates.map(date => STATUSES[answers[date]]?.label ?? '');
    rows.push([
      username,
      ...statuses,
      statuses.filter(status => status === STATUSES.yes.label).length,
    ]);
  }
  const totals = countStatuses(poll);
  const yesTotals = poll.dates.map(date => totals[date].yes);
  rows.push(['Total Oui par jour', ...yesTotals, yesTotals.reduce((sum, total) => sum + total, 0)]);

  return Buffer.from('\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n');
}

function csvCell(value) {
  if (typeof value === 'number') return String(value);
  const escaped = /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(value) ? `'${value}` : value;
  return `"${escaped.replaceAll('"', '""')}"`;
}

function scheduleRefresh(client, pollId) {
  const existing = refreshes.get(pollId);
  if (existing) {
    existing.dirty = true;
    return;
  }

  const refresh = { dirty: false };
  refreshes.set(pollId, refresh);
  setTimeout(async () => {
    refresh.dirty = false;
    try {
      const { polls } = await availabilityPollsStore.read();
      const poll = polls[pollId];
      if (poll && poll.revision !== poll.publishedRevision) {
        const channel = await client.channels.fetch(poll.channelId);
        await channel.messages.edit(pollId, { embeds: [renderPollEmbed(poll)] });
        await availabilityPollsStore.update(data => {
          data.polls[pollId].publishedRevision = poll.revision;
          return data;
        });
      }
    } catch (error) {
      logger.warn({ error, pollId }, 'Impossible de rafraîchir le sondage de disponibilités');
    } finally {
      refreshes.delete(pollId);
      if (refresh.dirty) scheduleRefresh(client, pollId);
    }
  }, REFRESH_DELAY_MS).unref();
}

export async function resumeAvailabilityRefreshes(client) {
  const { polls } = await availabilityPollsStore.read();
  for (const [pollId, poll] of Object.entries(polls)) {
    if (poll.revision !== poll.publishedRevision) scheduleRefresh(client, pollId);
  }
}

function isPollInChannel(poll, interaction) {
  return poll && poll.guildId === interaction.guildId && poll.channelId === interaction.channelId;
}

export async function handleAvailabilityInteraction(interaction) {
  if (interaction.isButton()) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const status = interaction.customId.slice(AVAILABILITY_PREFIX.length);
    const pollId = interaction.message.id;
    const { polls } = await availabilityPollsStore.read();
    const poll = polls[pollId];
    if (!isPollInChannel(poll, interaction)) {
      return interaction.editReply('Ce sondage de disponibilités est introuvable.');
    }

    const response = poll.responses[interaction.user.id];
    const answers = response?.answers ?? {};
    if (status === 'mine') {
      const lines = poll.dates.map(date => {
        const answer = STATUSES[answers[date]];
        const label = answer ? `${answer.emoji} ${answer.label}` : 'Non renseigné';
        return `**${shortDate.format(new Date(date))}** · ${label}`;
      });
      return interaction.editReply(`**Mes dispos**\n${lines.join('\n')}`);
    }
    if (!Object.hasOwn(STATUSES, status))
      return interaction.editReply('Ce statut est introuvable.');

    const revision = response?.revision ?? '0';
    const select = new StringSelectMenuBuilder()
      .setCustomId(`${AVAILABILITY_PREFIX}select:${pollId}:${status}:${revision}`)
      .setPlaceholder('Sélectionne les dates')
      .setMinValues(0)
      .setMaxValues(poll.dates.length)
      .addOptions(
        poll.dates.map(date => ({
          label: shortDate.format(new Date(date)),
          description: `Actuel · ${STATUSES[answers[date]]?.label ?? 'Non renseigné'}`,
          value: date,
          default: answers[date] === status,
        }))
      );

    return interaction.editReply({
      content: `**${STATUSES[status].emoji} ${STATUSES[status].label}**\nCoche les dates à associer à ce statut. Décoche une date pour retirer cette réponse.`,
      components: [new ActionRowBuilder().addComponents(select)],
    });
  }

  if (interaction.isStringSelectMenu()) {
    await interaction.deferUpdate();
    const [, action, pollId, status, revision] = interaction.customId.split(':');
    if (action !== 'select' || !/^\d{17,20}$/.test(pollId) || !Object.hasOwn(STATUSES, status)) {
      return interaction.editReply({
        content: 'Ce menu de disponibilités est invalide.',
        components: [],
      });
    }

    const selected = new Set(interaction.values);
    const userId = interaction.user.id;
    let content = 'Ce sondage de disponibilités est introuvable.';
    let changed = false;

    await availabilityPollsStore.update(data => {
      const poll = data.polls[pollId];
      if (!isPollInChannel(poll, interaction)) return data;
      const previous = poll.responses[userId];
      if ((previous?.revision ?? '0') !== revision) {
        content =
          'Tes disponibilités ont changé depuis l’ouverture de ce menu. Rouvre-le depuis le sondage.';
        return data;
      }
      if (interaction.values.some(date => !poll.dates.includes(date))) {
        content = 'Une date sélectionnée ne fait pas partie du sondage.';
        return data;
      }

      const answers = previous?.answers ?? {};
      for (const date of poll.dates) {
        if (selected.has(date) && answers[date] !== status) {
          answers[date] = status;
          changed = true;
        } else if (!selected.has(date) && answers[date] === status) {
          delete answers[date];
          changed = true;
        }
      }
      if (changed) {
        poll.responses[userId] = {
          username: interaction.user.tag,
          answers,
          revision: interaction.id,
        };
        poll.revision++;
      }
      content = changed
        ? '✅ Disponibilités mises à jour.'
        : 'Tes disponibilités sont déjà à jour.';
      return data;
    });

    if (changed) scheduleRefresh(interaction.client, pollId);
    return interaction.editReply({ content, components: [] });
  }
}
