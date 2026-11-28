import { randomBytes } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, RESTJSONErrorCodes } from 'discord.js';

import { discordConfig } from '../../config/discordConfig.js';
import { discordBot } from '../client.js';
import { GuildRegistry } from './guildRegistry.js';

const running = new Set();

async function fetchMember(guild, discordId) {
  try {
    return await guild.members.fetch({ user: discordId, force: true });
  } catch (error) {
    if (error.code === RESTJSONErrorCodes.UnknownMember) return null;
    throw error;
  }
}

async function updateRoles(discordId, className) {
  const guild = await discordBot.fetchGuild();
  const member = await fetchMember(guild, discordId);
  if (!member) throw new Error('Joueur absent du Discord communautaire.');

  const roleId = discordConfig.roles.classes[className];
  const whitelistRole = discordConfig.roles.whitelist;
  if (!roleId || !whitelistRole || !member.roles.cache.has(whitelistRole)) {
    throw new Error('Le rôle Whitelist ou le rôle de destination est indisponible.');
  }
  const reason = 'Transfert de classe RP depuis Atlas';
  if (!member.roles.cache.has(roleId)) await member.roles.add(roleId, reason);
  for (const oldRoleId of Object.values(discordConfig.roles.classes)) {
    if (oldRoleId && oldRoleId !== roleId && member.roles.cache.has(oldRoleId)) {
      await member.roles.remove(oldRoleId, reason);
    }
  }
  const updated = await fetchMember(guild, discordId);
  if (!updated?.roles.cache.has(roleId) || !updated.roles.cache.has(whitelistRole)) {
    throw new Error('Les rôles requis pour rejoindre le nouveau village sont absents.');
  }
  if (
    Object.values(discordConfig.roles.classes).some(
      id => id !== roleId && updated.roles.cache.has(id)
    )
  ) {
    throw new Error('Un ancien rôle de classe est encore présent.');
  }
}

async function checkVillage(discordId, className, destination) {
  const village = GuildRegistry.getVillageByClass(className);
  if (
    !village ||
    GuildRegistry.isCommunityGuild(village.id) ||
    GuildRegistry.isStaffGuild(village.id)
  ) {
    throw new Error('Serveur de classe absent ou mal configuré.');
  }
  const guild = await discordBot.client.guilds.fetch(village.id);
  const member = await fetchMember(guild, discordId);
  if (member && village.id !== destination.id) {
    try {
      await member.kick('Transfert de classe RP depuis Atlas');
    } catch (error) {
      if (error.code !== RESTJSONErrorCodes.UnknownMember) throw error;
    }
  }
}

async function sendInvitation(discordId, destination) {
  const user = await discordBot.client.users.fetch(discordId);
  const button = new ButtonBuilder()
    .setStyle(ButtonStyle.Link)
    .setLabel(`Rejoindre le Discord de ${destination.name}`)
    .setURL(destination.inviteUrl);
  await user.send({
    content: `Ta nouvelle classe RP est **${destination.name}**. Tu peux rejoindre son serveur Discord avec le bouton ci-dessous.`,
    components: [new ActionRowBuilder().addComponents(button)],
    nonce: randomBytes(12).toString('hex'),
    enforceNonce: true,
  });
}

export async function runClassTransferStep({ discordId, toClass, step }) {
  if (running.has(discordId)) {
    return {
      success: false,
      busy: true,
      error: 'Une opération Discord est encore en cours pour ce joueur.',
    };
  }
  running.add(discordId);
  try {
    const destination = GuildRegistry.getVillageByClass(toClass);
    if (!destination?.inviteUrl || !/^https:\/\/discord\.gg\/[\w-]+$/.test(destination.inviteUrl)) {
      return {
        success: false,
        error: 'Lien d’invitation du village de destination mal configuré.',
      };
    }

    if (step === 'roles') await updateRoles(discordId, toClass);
    else if (step === 'dm') await sendInvitation(discordId, destination);
    else await checkVillage(discordId, step, destination);
    return { success: true };
  } catch (error) {
    const dmClosed = error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser;
    return {
      success: false,
      error: dmClosed ? 'Le joueur a fermé ses messages privés ou bloqué le bot.' : error.message,
      uncertain: step === 'dm' && (!error.status || error.status >= 500) && !dmClosed,
    };
  } finally {
    running.delete(discordId);
  }
}
