import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RESTJSONErrorCodes } from 'discord.js';
import { discordConfig } from '../src/config/discordConfig.js';
import { GuildRegistry } from '../src/discord/services/guildRegistry.js';

process.env.DISCORD_BOT_TOKEN = 'test';
process.env.INTERNAL_BOT_API_KEY = 'test-only';
const { discordBot } = await import('../src/discord/client.js');
const { runClassTransferStep } = await import('../src/discord/services/classTransferService.js');

const transfer = { discordId: '012345678901234567', fromClass: 'MINEUR', toClass: 'PAYSAN' };
const run = step => runClassTransferStep({ ...transfer, step });

test('swaps class roles and preserves the whitelist and unrelated roles', async t => {
  const { classes, whitelist } = discordConfig.roles;
  const roles = new Set([whitelist, 'other-role', classes.ERUDIT, classes.MINEUR]);
  const member = {
    roles: {
      cache: roles,
      add: async id => roles.add(id),
      remove: async id => roles.delete(id),
    },
  };
  t.mock.method(discordBot, 'fetchGuild', async () => ({
    members: { fetch: async () => member },
  }));

  assert.deepEqual(await run('roles'), { success: true });
  assert.deepEqual(roles, new Set([whitelist, 'other-role', classes.PAYSAN]));
});

test('checks actual memberships, preserving the destination and skipping confirmed absences', async t => {
  const checked = [];
  const kicked = [];
  const destination = GuildRegistry.getVillageByClass('PAYSAN');
  t.mock.method(discordBot.client.guilds, 'fetch', async id => ({
    members: {
      fetch: async args => {
        assert.deepEqual(args, { user: transfer.discordId, force: true });
        const village = GuildRegistry.getVillageConfig(id);
        checked.push(village.class);
        if (['MINEUR', 'NOBLE'].includes(village.class)) {
          throw Object.assign(new Error('Unknown member'), {
            code: RESTJSONErrorCodes.UnknownMember,
          });
        }
        return { kick: async () => kicked.push(id) };
      },
    },
  }));

  for (const village of GuildRegistry.getVillages()) {
    assert.deepEqual(await run(village.class), { success: true });
  }
  assert.equal(checked.length, 5);
  assert.deepEqual(
    kicked,
    ['PECHEUR', 'ERUDIT'].map(name => GuildRegistry.getVillageByClass(name).id)
  );
  assert.ok(!kicked.includes(destination.id));
});

test('reports inaccessible servers and denied kicks instead of treating them as absences', async t => {
  let accessible = false;
  t.mock.method(discordBot.client.guilds, 'fetch', async () => {
    if (!accessible) throw new Error('Missing access');
    return {
      members: {
        fetch: async () => ({
          kick: async () => {
            throw new Error('Missing permissions');
          },
        }),
      },
    };
  });

  assert.equal((await run('ERUDIT')).error, 'Missing access');
  accessible = true;
  assert.equal((await run('ERUDIT')).error, 'Missing permissions');
});

test('sends a village link and distinguishes closed DMs from uncertain delivery', async t => {
  let failure;
  let message;
  t.mock.method(discordBot.client.users, 'fetch', async () => ({
    send: async payload => {
      if (failure) throw failure;
      message = payload;
    },
  }));

  assert.deepEqual(await run('dm'), { success: true });
  assert.equal(
    message.components[0].toJSON().components[0].url,
    GuildRegistry.getVillageByClass('PAYSAN').inviteUrl
  );
  failure = Object.assign(new Error('Closed DMs'), {
    code: RESTJSONErrorCodes.CannotSendMessagesToThisUser,
    status: 403,
  });
  assert.equal((await run('dm')).uncertain, false);
  failure = new Error('Network timeout');
  assert.equal((await run('dm')).uncertain, true);
});

test('authenticates the internal route and validates the operation before calling Discord', async t => {
  const { default: Fastify } = await import('fastify');
  const { roleRoutes } = await import('../src/http/routes/roles.js');
  const app = Fastify();
  t.after(() => app.close());
  await app.register(roleRoutes);

  const payload = { ...transfer, operationId: 'test-operation', step: 'roles' };
  const request = { method: 'POST', url: '/roles/class-transfer', payload };
  const fetchGuild = t.mock.method(discordBot, 'fetchGuild', async () => ({
    members: {
      fetch: async () => {
        throw Object.assign(new Error('Unknown member'), {
          code: RESTJSONErrorCodes.UnknownMember,
        });
      },
    },
  }));
  assert.equal((await app.inject(request)).statusCode, 401);
  const headers = { authorization: 'Bearer test-only' };
  const invalid = await app.inject({
    ...request,
    headers,
    payload: { ...payload, step: 'invalid' },
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(fetchGuild.mock.callCount(), 0);
  const accepted = await app.inject({ ...request, headers });
  assert.equal(accepted.statusCode, 200);
  assert.match(accepted.json().error, /absent du Discord communautaire/);
  const initialAssignment = await app.inject({
    ...request,
    headers,
    payload: { ...payload, fromClass: null },
  });
  assert.equal(initialAssignment.statusCode, 200);
  assert.match(initialAssignment.json().error, /absent du Discord communautaire/);
});
