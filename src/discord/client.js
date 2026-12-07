import { Client, GatewayIntentBits, Partials, Events } from 'discord.js';
import { getEnv } from '../config/env.js';
import { logger } from '../logger/index.js';
import { handleInteractionCreate } from './listeners/interactionCreate.js';
import { handleMessageCreate } from './listeners/messageCreate.js';
import { handleMessageDelete } from './listeners/messageDelete.js';
import { handleMessageUpdate } from './listeners/messageUpdate.js';
import { handleVoiceStateUpdate } from './listeners/voiceStateUpdate.js';
import { handleGuildMemberAdd } from './listeners/guildMemberAdd.js';
import { handleGuildMemberRemove } from './listeners/guildMemberRemove.js';
import { handleGuildMemberUpdate } from './listeners/guildMemberUpdate.js';
import { DeepAuditLogger } from './listeners/deepAuditLogger.js';
import { GuildRegistry } from './services/guildRegistry.js';
import { allSlashCommands, getSlashCommandsForGuild } from './commands/index.js';
import { resumeAvailabilityRefreshes } from './services/availabilityPollService.js';

export class DiscordBotClient {
  constructor() {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildModeration,
        GatewayIntentBits.GuildEmojisAndStickers,
        GatewayIntentBits.GuildInvites,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates,
      ],
      partials: [Partials.Channel, Partials.User, Partials.GuildMember, Partials.Message],
    });
    this.isReady = false;
    this.registerEventHandlers();
  }
  registerEventHandlers() {
    DeepAuditLogger.register(this.client);
    this.client.on(Events.ClientReady, readyClient => {
      this.isReady = true;
      logger.info(
        {
          tag: readyClient.user.tag,
          id: readyClient.user.id,
          guildsCount: readyClient.guilds.cache.size,
        },
        'Discord Bot client is online and ready'
      );
      this.syncAndCleanCommands(readyClient).catch(err => {
        logger.warn({ error: err.message }, 'Erreur lors de la synchronisation des commandes');
      });
      resumeAvailabilityRefreshes(readyClient).catch(error => {
        logger.warn({ error }, 'Impossible de reprendre le rafraîchissement des sondages');
      });
    });
    this.client.on(Events.InteractionCreate, async interaction => {
      await handleInteractionCreate(interaction);
    });
    this.client.on(Events.MessageCreate, async message => {
      await handleMessageCreate(message);
    });
    this.client.on(Events.MessageDelete, async message => {
      await handleMessageDelete(message);
    });
    this.client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
      await handleMessageUpdate(oldMessage, newMessage);
    });
    this.client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
      await handleVoiceStateUpdate(oldState, newState);
    });
    this.client.on(Events.GuildMemberAdd, async member => {
      await handleGuildMemberAdd(member);
    });
    this.client.on(Events.GuildMemberRemove, async member => {
      await handleGuildMemberRemove(member);
    });
    this.client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
      await handleGuildMemberUpdate(oldMember, newMember);
    });
    this.client.on(Events.Error, error => {
      logger.error(
        {
          error,
        },
        'Discord client encountered an unhandled error'
      );
    });
    this.client.on(Events.Warn, info => {
      logger.warn(
        {
          info,
        },
        'Discord client warning received'
      );
    });
  }
  async start() {
    const env = getEnv();
    logger.info('Logging into Discord Gateway...');
    await this.client.login(env.DISCORD_BOT_TOKEN);
  }
  async stop() {
    logger.info('Shutting down Discord client connection...');
    if (this.client) {
      try {
        await this.client.destroy();
      } catch (err) {
        logger.error(
          {
            err,
          },
          'Error destroying Discord client'
        );
      }
    }
    this.isReady = false;
  }
  getGuild(guildId = null) {
    const targetId = guildId || GuildRegistry.getCommunityGuildId();
    return this.client.guilds.cache.get(targetId) || null;
  }
  async fetchGuild(guildId = null) {
    const targetId = guildId || GuildRegistry.getCommunityGuildId();
    const cached = this.getGuild(targetId);
    if (cached) return cached;
    const guild = await this.client.guilds.fetch(targetId);
    if (!guild) {
      throw new Error(`Guild with ID ${targetId} not found`);
    }
    return guild;
  }
  async syncAndCleanCommands(readyClient) {
    try {
      logger.info('Vérification et synchronisation des commandes sur les serveurs autorisés...');
      const globalNames = new Set(
        allSlashCommands.filter(c => !c.communityOnly).map(c => c.data.name)
      );

      // 1. Purge des commandes globales obsolètes
      if (readyClient.application) {
        const globalCmds = await readyClient.application.commands.fetch().catch(() => null);
        if (globalCmds && globalCmds.size > 0) {
          for (const [id, cmd] of globalCmds) {
            if (!globalNames.has(cmd.name)) {
              logger.info(
                { command: cmd.name },
                "Suppression automatique d'une commande globale obsolète"
              );
              await cmd.delete().catch(() => {});
            }
          }
        }
      }

      // 2. Synchronisation sur les 6 serveurs joueurs et purge sur le serveur staff
      for (const [guildId, guild] of readyClient.guilds.cache) {
        try {
          if (GuildRegistry.isPlayerGuild(guildId)) {
            const commandsData = getSlashCommandsForGuild(guildId).map(command =>
              command.data.toJSON()
            );
            const validNames = new Set(commandsData.map(command => command.name));
            const guildCmds = await guild.commands.fetch().catch(() => null);
            if (guildCmds && guildCmds.size > 0) {
              for (const [id, cmd] of guildCmds) {
                if (!validNames.has(cmd.name)) {
                  logger.info(
                    { guild: guild.name, command: cmd.name },
                    "Suppression d'une commande obsolète sur serveur joueur"
                  );
                  await cmd.delete().catch(() => {});
                }
              }
            }

            // Synchronisation des commandes sur ce serveur joueur
            await guild.commands.set(commandsData).catch(err => {
              logger.warn(
                { guild: guild.name, error: err.message },
                'Erreur synchronisation commandes sur serveur joueur'
              );
            });
            logger.info(
              { guild: guild.name, count: commandsData.length },
              'Commandes synchronisées avec succès sur serveur joueur'
            );
          } else if (GuildRegistry.isStaffGuild(guildId)) {
            // Serveur Staff : purge des commandes de modération/joueur
            const guildCmds = await guild.commands.fetch().catch(() => null);
            if (guildCmds && guildCmds.size > 0) {
              logger.info(
                { guild: guild.name, count: guildCmds.size },
                'Purge des commandes slash sur le serveur staff'
              );
              await guild.commands.set([]).catch(err => {
                logger.warn(
                  { guild: guild.name, error: err.message },
                  'Erreur purge commandes sur serveur staff'
                );
              });
            }
          }
        } catch (err) {
          logger.warn(
            { guild: guild.name, error: err.message },
            'Erreur traitement commandes sur serveur'
          );
        }
      }
    } catch (err) {
      logger.error(
        { error: err.message },
        'Erreur lors de la synchronisation automatique des commandes au démarrage'
      );
    }
  }
  get ready() {
    return this.isReady;
  }
}
export const discordBot = new DiscordBotClient();
