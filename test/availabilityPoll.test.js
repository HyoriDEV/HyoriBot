import assert from 'node:assert/strict';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ButtonStyle, MessageFlags, PermissionFlagsBits, PermissionsBitField } from 'discord.js';

const dataDir = await mkdtemp(path.join(tmpdir(), 'hyori-availability-'));
process.env.DATA_DIR = dataDir;
after(async () => {
  for (const filename of ['availabilityPolls.json', 'counter.json']) {
    await rm(path.join(dataDir, filename), { force: true });
  }
  await rmdir(dataDir);
});

const { setEnvForTesting } = await import('../src/config/env.js');
setEnvForTesting({ DATA_DIR: dataDir, LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const { getSlashCommandsForGuild } = await import('../src/discord/commands/index.js');
const { handleInteractionCreate } = await import('../src/discord/listeners/interactionCreate.js');
const { getPollDates, resumeAvailabilityRefreshes } =
  await import('../src/discord/services/availabilityPollService.js');
const { GuildRegistry } = await import('../src/discord/services/guildRegistry.js');
const { availabilityPollsStore } = await import('../src/storage/index.js');
const { JsonStore } = await import('../src/storage/jsonStore.js');

const guildId = GuildRegistry.getCommunityGuildId();
const channelId = '1500000000000000001';
const messageId = '1500000000000000002';
const secondMessageId = '1500000000000000003';
const alice = { id: '1500000000000000004', tag: 'alice' };
const bob = { id: '1500000000000000005', tag: '=HYPERLINK("test","Bob")' };
let interactionId = 1500000000000000006n;

function interaction(overrides = {}) {
  const mock = {
    id: String(interactionId++),
    guildId,
    channelId,
    user: alice,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isChatInputCommand: () => false,
    reply: async payload => {
      mock.replied = true;
      mock.response = payload;
      return payload;
    },
    deferReply: async payload => {
      mock.deferred = true;
      mock.deferredPayload = payload;
    },
    deferUpdate: async () => {
      mock.deferred = true;
    },
    editReply: async payload => {
      mock.response = payload;
      return payload;
    },
    ...overrides,
  };
  return mock;
}

function slashCommand(commandName, options = {}, overrides = {}) {
  return interaction({
    commandName,
    options: { getString: name => options[name] ?? null },
    memberPermissions: new PermissionsBitField(PermissionFlagsBits.Administrator),
    isChatInputCommand: () => true,
    ...overrides,
  });
}

async function runCommand(mock) {
  await handleInteractionCreate(mock);
  return mock.response;
}

test('validates inclusive calendar dates, including year boundaries and the menu limit', () => {
  const holidays = getPollDates('2026-12-19', '2027-01-03');
  assert.equal(holidays.length, 16);
  assert.deepEqual(holidays.slice(12), ['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
  assert.deepEqual(getPollDates('2028-02-29', '2028-02-29'), ['2028-02-29']);
  assert.equal(getPollDates('2027-02-29', '2027-03-01'), null);
  assert.equal(getPollDates('2027-01-02', '2027-01-01'), null);
  assert.equal(getPollDates('2027-01-01', '2027-01-25').length, 25);
  assert.equal(getPollDates('2027-01-01', '2027-01-26'), null);
});

test('handles private votes, stale menus, exports, and pending tally edits through the active router', async () => {
  const commands = getSlashCommandsForGuild(guildId)
    .map(command => command.data.toJSON())
    .filter(command => command.name.startsWith('dispos-'));
  assert.equal(commands.length, 2);
  assert.ok(commands.every(command => command.default_member_permissions === '8'));
  const villageId = GuildRegistry.getVillages()[0].id;
  assert.ok(
    getSlashCommandsForGuild(villageId).every(command => !command.data.name.startsWith('dispos-'))
  );

  const published = [];
  const edited = [];
  const channel = {
    guildId,
    id: channelId,
    isSendable: () => true,
    async send(payload) {
      const id = published.length ? secondMessageId : messageId;
      published.push(payload);
      return { id, url: `https://discord.com/channels/${guildId}/${channelId}/${id}` };
    },
    messages: {
      async edit(id, payload) {
        edited.push({
          id,
          embed: payload.embeds[0].toJSON(),
          buttons: payload.components[0].toJSON().components,
        });
      },
    },
  };
  const client = {
    channels: {
      async fetch(id) {
        assert.equal(id, channelId);
        return channel;
      },
    },
  };
  const setup = slashCommand('dispos-setup', {}, { channel });
  const validation = await runCommand(
    slashCommand('dispos-setup', { debut: '2026-12-19' }, { channel })
  );
  assert.match(validation.content, /Renseigne les deux dates/);
  await handleInteractionCreate(setup);
  assert.equal(setup.deferredPayload.flags, MessageFlags.Ephemeral);
  const initial = published[0].embeds[0].toJSON();
  assert.equal(initial.color, 0xe9d15c);
  assert.match(initial.description, /19 décembre 2026 – 3 janvier 2027/);
  assert.match(initial.description, /Sam\. 19 Déc\..*✅ `00` · 🟨 `00` · 🟧 `00` · ❌ `00`/);
  const dateColumns = initial.description.split('\n').slice(2);
  assert.equal(dateColumns.length, 16);
  assert.ok(dateColumns.every(line => line.startsWith('`')));
  assert.equal(new Set(dateColumns.map(line => line.indexOf('` · '))).size, 1);
  assert.doesNotMatch(initial.description, /Choisis un statut/);
  const buttons = published[0].components[0].toJSON().components;
  assert.deepEqual(
    buttons.map(button => button.label),
    ['Indiquer mes dispos', 'Voir mes dispos']
  );
  assert.ok(buttons.every(button => button.style === ButtonStyle.Secondary && !button.emoji));

  const pressButton = async (label, user = alice) => {
    const mock = interaction({
      message: { id: messageId },
      user,
      customId: buttons.find(button => button.label === label).custom_id,
      isButton: () => true,
    });
    const payload = await handleInteractionCreate(mock);
    assert.equal(mock.deferredPayload.flags, MessageFlags.Ephemeral);
    return payload;
  };
  const vote = (select, values, user = alice) =>
    handleInteractionCreate(
      interaction({
        client,
        user,
        customId: select.custom_id,
        values,
        isStringSelectMenu: () => true,
      })
    );
  const menu = async (label, user) => {
    const prompt = await pressButton('Indiquer mes dispos', user);
    const statusSelect = prompt.components[0].toJSON().components[0];
    assert.deepEqual(
      statusSelect.options.map(option => option.label),
      ['Oui', 'Probablement', 'Probablement pas', 'Non']
    );
    const selection = await vote(
      statusSelect,
      [statusSelect.options.find(option => option.label === label).value],
      user
    );
    return selection.components[1].toJSON().components[0];
  };

  const [yesMenu, likelyMenu] = await Promise.all([menu('Oui'), menu('Probablement', bob)]);
  assert.equal(yesMenu.min_values, 0);
  assert.equal(yesMenu.max_values, 16);
  assert.equal(yesMenu.options[0].description, 'Actuel · Non renseigné');
  await Promise.all([
    vote(yesMenu, ['2026-12-19', '2026-12-20']),
    vote(likelyMenu, ['2026-12-19'], bob),
  ]);
  const checkedMenu = await menu('Oui');
  assert.deepEqual(
    checkedMenu.options.filter(option => option.default).map(option => option.value),
    ['2026-12-19', '2026-12-20']
  );
  const noMenu = await menu('Non');
  assert.equal(noMenu.options[1].description, 'Actuel · Oui');
  await vote(noMenu, ['2026-12-20']);
  assert.match((await vote(checkedMenu, [])).content, /ont changé/);
  assert.match((await vote(await menu('Oui'), [])).content, /mises à jour/);
  assert.match(
    await pressButton('Voir mes dispos'),
    /Sam\. 19 Déc\..*Non renseigné\n.*Dim\. 20 Déc\..*❌ Non/
  );

  const forbidden = await runCommand(
    slashCommand(
      'dispos-export',
      {},
      {
        memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageMessages),
      }
    )
  );
  assert.match(forbidden.content, /réservée aux administrateurs/);

  await handleInteractionCreate(
    slashCommand(
      'dispos-setup',
      {
        debut: '2027-01-01',
        fin: '2027-01-02',
      },
      { channel }
    )
  );
  const latest = await runCommand(slashCommand('dispos-export'));
  assert.equal(latest.files[0].name, 'dispos-2027-01-01-2027-01-02.csv');
  const specific = slashCommand('dispos-export', { message: messageId });
  const exported = await runCommand(specific);
  assert.equal(specific.deferredPayload.flags, MessageFlags.Ephemeral);
  const csv = exported.files[0].attachment.toString('utf8');
  assert.match(csv, /"Joueur","2026-12-19","2026-12-20",.*"Total Oui"/);
  assert.match(csv, /"alice","","Non",/);
  assert.match(csv, /"'=HYPERLINK\(""test"",""Bob""\)","Probablement",/);
  assert.match(csv, /"Total Oui par jour",(0,){16}0\r\n/);

  // Simule un sondage existant dont les compteurs sont déjà à jour.
  await availabilityPollsStore.update(data => {
    const poll = data.polls[secondMessageId];
    for (let index = 0; index < 99; index++) {
      poll.responses[index] = { username: `joueur${index}`, answers: { '2027-01-01': 'yes' } };
    }
    poll.revision++;
    poll.publishedRevision = poll.revision;
    poll.presentationVersion = 4;
    return data;
  });
  await resumeAvailabilityRefreshes(client);

  for (let attempt = 0; attempt < 75; attempt++) {
    const { polls } = await availabilityPollsStore.read();
    if (
      Object.values(polls).every(
        poll => poll.publishedRevision === poll.revision && poll.presentationVersion === 5
      )
    )
      break;
    await delay(100);
  }
  assert.equal(edited.length, 2);
  assert.match(
    edited.find(edit => edit.id === messageId).embed.description,
    /19 Déc\..*✅ `00` · 🟨 `01` · 🟧 `00` · ❌ `00`/
  );
  const upgraded = edited.find(edit => edit.id === secondMessageId);
  assert.match(upgraded.embed.description, /1 Janv\..*✅ `99`/);
  assert.equal(upgraded.embed.color, initial.color);
  assert.deepEqual(upgraded.buttons, buttons);
  const { polls } = await availabilityPollsStore.read();
  assert.ok(Object.values(polls).every(poll => poll.publishedRevision === poll.revision));
  assert.equal(polls[secondMessageId].presentationVersion, 5);
});

test('serializes the first updates to a JSON store and recovers after a failed transaction', async () => {
  const store = new JsonStore(path.join(dataDir, 'counter.json'), { count: 0 });
  const increment = data => ({ count: data.count + 1 });
  await Promise.all([store.update(increment), store.update(increment)]);
  await assert.rejects(
    store.update(() => {
      throw new Error('transaction interrompue');
    }),
    /transaction interrompue/
  );
  assert.deepEqual(await store.update(increment), { count: 3 });
  assert.deepEqual(await store.read(), { count: 3 });
});
