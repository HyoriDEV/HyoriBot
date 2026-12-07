import { REST, Routes } from 'discord.js';
import dotenv from 'dotenv';
import { getSlashCommandsForGuild } from '../src/discord/commands/index.js';
import { GuildRegistry } from '../src/discord/services/guildRegistry.js';

dotenv.config();

const token = process.env.DISCORD_BOT_TOKEN;
const clientId = process.env.DISCORD_CLIENT_ID;

if (!token) {
  console.error('❌ DISCORD_BOT_TOKEN manquant dans le fichier .env');
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(token);

async function cleanAllCommands() {
  console.log('🧹 ──────────────────────────────────────────────────────────');
  console.log('🧹 NETTOYAGE EXHAUSTIF DES COMMANDES DISCORD (LOCAL & GLOBAL)');
  console.log('🧹 ──────────────────────────────────────────────────────────\n');

  // 1. Purge complète des commandes globales
  if (clientId) {
    try {
      console.log('1️⃣ Inspection des commandes GLOBALES...');
      const globalCmds = await rest.get(Routes.applicationCommands(clientId));
      console.log(
        `   ➔ ${globalCmds.length} commande(s) globale(s) trouvée(s) :`,
        globalCmds.map(c => c.name)
      );

      if (globalCmds.length > 0) {
        console.log('   🗑️ Suppression de toutes les commandes globales...');
        await rest.put(Routes.applicationCommands(clientId), { body: [] });
        console.log('   ✅ Commandes globales réinitialisées à zéro !');
      } else {
        console.log('   ✅ Aucune commande globale résiduelle.');
      }
    } catch (err) {
      console.warn(`   ⚠️ Erreur purge globale : ${err.message}`);
    }
  }

  // 2. Détection de tous les serveurs où se trouve le bot
  let guilds = [];
  try {
    console.log('\n2️⃣ Détection des serveurs Discord où le bot est installé...');
    guilds = await rest.get(Routes.userGuilds());
    console.log(`   ➔ ${guilds.length} serveur(s) détecté(s) :`);
    guilds.forEach(g => console.log(`      • ${g.name} (ID: ${g.id})`));
  } catch (err) {
    console.warn(`   ⚠️ Impossible de récupérer la liste des serveurs : ${err.message}`);
  }

  // 3. Nettoyage et synchronisation pour CHAQUE serveur
  console.log('\n3️⃣ Nettoyage et synchronisation serveur par serveur...');
  for (const guild of guilds) {
    console.log(`\n   📌 Serveur : ${guild.name} (${guild.id})`);
    try {
      if (GuildRegistry.isPlayerGuild(guild.id)) {
        const commandsData = getSlashCommandsForGuild(guild.id).map(command =>
          command.data.toJSON()
        );
        const validCommandNames = new Set(commandsData.map(command => command.name));
        // Serveurs Joueurs (Hyori RP + 5 villages) : synchronisation des commandes officielles
        const existingCmds = await rest.get(Routes.applicationGuildCommands(clientId, guild.id));
        const oldCmds = existingCmds.filter(c => !validCommandNames.has(c.name));

        if (oldCmds.length > 0) {
          console.log(
            `      ⚠️ ${oldCmds.length} ancienne(s) commande(s) obsolète(s) détectée(s) :`,
            oldCmds.map(c => c.name)
          );
        }

        const updated = await rest.put(Routes.applicationGuildCommands(clientId, guild.id), {
          body: commandsData,
        });

        console.log(
          `      ✅ ${updated.length} commandes officielles enregistrées avec succès sur le serveur joueur "${guild.name}" !`
        );
      } else {
        // Serveur Staff / autres serveurs : purge complète des commandes de modération
        await rest.put(Routes.applicationGuildCommands(clientId, guild.id), {
          body: [],
        });
        console.log(
          `      🧹 Commandes purgées sur le serveur non-joueur "${guild.name}" (aucun slash command actif).`
        );
      }
    } catch (err) {
      console.warn(`      ❌ Erreur sur ${guild.name} : ${err.message}`);
    }
  }

  console.log('\n✨ ──────────────────────────────────────────────────────────');
  console.log('✨ NETTOYAGE TERMINÉ AVEC SUCCÈS !');
  console.log('✨ Astuce Discord : Appuyez sur Ctrl + R sur Discord pour vider le cache local.');
  console.log('✨ ──────────────────────────────────────────────────────────');
  process.exit(0);
}

cleanAllCommands();
