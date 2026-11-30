import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendCompanion = vi.hoisted(() => vi.fn());
vi.mock('../apns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../apns')>();
  return { ...actual, sendSleepAlarmCompanionPush: sendCompanion };
});

import { app } from '../index';
import type { Env } from '../types';

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    TRIPS: {} as Env['TRIPS'],
    APNS_HOST: 'prod.host',
    APNS_HOST_SANDBOX: 'sandbox.host',
    SEOUL_API_HOST: 'h',
    SEOUL_API_KEY: 'k',
    APNS_KEY_ID: 'kid',
    APNS_TEAM_ID: 'tid',
    APNS_PRIVATE_KEY: 'pem',
    APNS_BUNDLE_ID: 'bundle',
    ADMIN_TOKEN: 'secret',
    ...overrides,
  };
}

async function post(body: unknown, headers: Record<string, string> = {}, env = makeEnv()) {
  return app.fetch(
    new Request('http://example.com/admin/test-sleep-alarm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env,
  );
}

const AUTH = { authorization: 'Bearer secret' };

describe('POST /admin/test-sleep-alarm (#3379 PR-2)', () => {
  beforeEach(() => {
    sendCompanion.mockReset();
    sendCompanion.mockResolvedValue({ ok: true, status: 200 });
  });

  it('401 without token, no push', async () => {
    const res = await post({ deviceToken: 'abc' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    expect(sendCompanion).not.toHaveBeenCalled();
  });

  it('503 when ADMIN_TOKEN is not configured', async () => {
    const res = await post({ deviceToken: 'abc' }, AUTH, makeEnv({ ADMIN_TOKEN: undefined }));
    expect(res.status).toBe(503);
    expect(sendCompanion).not.toHaveBeenCalled();
  });

  it.each([{}, { deviceToken: '' }, { deviceToken: 5 }, 'not-json'])(
    '400 invalid_device_token for body %j',
    async (body) => {
      const res = await post(body, AUTH);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_device_token' });
      expect(sendCompanion).not.toHaveBeenCalled();
    },
  );

  it('400 invalid_apns_env for unknown apnsEnv', async () => {
    const res = await post({ deviceToken: 'abc', apnsEnv: 'staging' }, AUTH);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_apns_env' });
    expect(sendCompanion).not.toHaveBeenCalled();
  });

  it('200 sends exactly one companion push with fixed values and echoes APNs status', async () => {
    const res = await post({ deviceToken: 'abc' }, AUTH);
    expect(res.status).toBe(200);
    expect(sendCompanion).toHaveBeenCalledTimes(1);
    const opts = sendCompanion.mock.calls[0][0];
    expect(opts).toMatchObject({
      deviceToken: 'abc',
      targetKind: 'destination',
      nextStation: '테스트역',
      nextLine: '2',
      originStation: '테스트출발',
      host: 'sandbox.host', // apnsEnv 미지정 → pickApnsHost 기본(sandbox)
      config: { keyId: 'kid', teamId: 'tid', privateKeyPem: 'pem', bundleId: 'bundle' },
    });
    expect(opts.tripToken).toMatch(/^admin-test-[0-9a-f-]{36}$/);
    expect(typeof opts.pushId).toBe('string');
    expect(opts.pushId.length).toBeGreaterThan(0);
    expect(typeof opts.sentAt).toBe('number');
    expect(await res.json()).toMatchObject({ ok: true, status: 200 });
  });

  it('uses production host when apnsEnv=production', async () => {
    await post({ deviceToken: 'abc', apnsEnv: 'production' }, AUTH);
    expect(sendCompanion.mock.calls[0][0].host).toBe('prod.host');
  });

  it('each call yields a distinct tripToken (device ledger dedup avoidance)', async () => {
    await post({ deviceToken: 'abc' }, AUTH);
    await post({ deviceToken: 'abc' }, AUTH);
    const [a, b] = sendCompanion.mock.calls.map((call) => call[0].tripToken);
    expect(a).not.toBe(b);
  });

  it('surfaces APNs failure status/reason in the response, never an alert push', async () => {
    sendCompanion.mockResolvedValue({ ok: false, status: 400, reason: 'BadDeviceToken' });
    const res = await post({ deviceToken: 'abc' }, AUTH);
    expect(await res.json()).toMatchObject({ ok: false, status: 400, reason: 'BadDeviceToken' });
    expect(sendCompanion).toHaveBeenCalledTimes(1);
  });
});
