import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { AnnouncementService } from '../src/services/announcement-service.js';
import { encryptText, generateSigningKeyPair, verifySignedEnvelope } from '../src/security/crypto.js';
import { MysqlAnnouncementRepository } from '../src/storage/repositories/mysql-announcement-repository.js';

// Author: 花落 / MIT. Protect client signing and tenant isolation without the full-state adapter.
const APP_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_APP_ID = '00000000-0000-4000-8000-000000000002';
const NOW = Date.parse('2026-12-11T11:00:00.000Z');

function notice(sequence, overrides = {}) {
  return {
    id: `notice-${sequence}`, appId: APP_ID, sequence, status: 'published',
    title: `Title ${sequence}`, body: 'Body', severity: 'info',
    publishedAt: '2026-12-11T10:00:00.000Z',
    ...overrides,
  };
}

function fixture(announcements) {
  const root = randomBytes(32);
  const keys = generateSigningKeyPair();
  const application = {
    id: APP_ID, merchantId: 'merchant-1', status: 'active',
    signingKeyId: 'test-key', signingPublicKey: keys.publicKey,
    signingPrivateKeyEncrypted: encryptText(root, `app-signing:${APP_ID}`, keys.privateKey),
    announcementSequence: 12, minVersionCode: 14807,
  };
  const calls = [];
  const repository = new MysqlAnnouncementRepository({
    async execute(sql, parameters) {
      calls.push({ sql, parameters });
      assert.deepEqual(parameters, [APP_ID]);
      assert.doesNotMatch(sql, /licenses|client_sessions|device_bindings|model_artifacts|verification_logs/);
      const published = announcements.filter((item) => item.appId === parameters[0] && item.status === 'published');
      if (sql.includes('FROM applications a')) {
        assert.match(sql, /WHERE a\.id = \?/);
        assert.match(sql, /n\.app_id = a\.id AND n\.status = 'published'/);
        return [(published.length ? published : [null]).map((item) => ({
          application_payload: JSON.stringify(application), application_status: application.status,
          merchant_id: application.merchantId, merchant_status: 'active',
          announcement_payload: item ? JSON.stringify(item) : null,
        }))];
      }
      assert.match(sql, /WHERE app_id = \? AND status = 'published'/);
      return [published.map((item) => ({ payload: JSON.stringify(item) }))];
    },
  });
  const store = {
    repositories: { announcements: repository },
    read() { assert.fail('Client notices must not load the full database'); },
  };
  return { service: new AnnouncementService(store, root, { protocolVersion: 1 }), application, calls };
}

test('MySQL notices preserve signed policy, channel filtering and limits without reading licenses', async () => {
  const { service, application, calls } = fixture([
    notice(12, { placement: 'app' }),
    notice(11, { startsAt: '2026-12-12T00:00:00.000Z' }),
    notice(10, { endsAt: '2026-12-11T11:00:00.000Z' }),
    notice(9, { placement: 'gate' }),
    notice(8),
    notice(7, { placement: 'both' }),
    notice(6),
    notice(5, { status: 'draft' }),
    notice(99, { appId: OTHER_APP_ID }),
  ]);
  const envelope = await service.publicNotice(APP_ID, NOW);
  assert.equal(verifySignedEnvelope(envelope, application.signingPublicKey), true);
  assert.equal(envelope.keyId, application.signingKeyId);
  assert.equal(envelope.payload.appId, APP_ID);
  assert.equal(envelope.payload.sequence, 12);
  assert.equal(envelope.payload.clientPolicy.minVersionCode, 14807);
  assert.deepEqual(envelope.payload.announcements.map((item) => item.sequence), [9, 8, 7]);
  assert.equal(JSON.stringify(envelope.payload).includes('signingPrivateKeyEncrypted'), false);
  const appNotices = await service.listPublishable(APP_ID, NOW, 'app');
  assert.deepEqual(appNotices.map((item) => item.sequence), [12, 8, 7]);
  assert.equal(calls.length, 2);
});

test('MySQL notices retain the anti-rollback sequence after all published content is withdrawn', async () => {
  const { service, application } = fixture([]);
  const envelope = await service.publicNotice(APP_ID, NOW);
  assert.equal(verifySignedEnvelope(envelope, application.signingPublicKey), true);
  assert.equal(envelope.payload.sequence, 12);
  assert.deepEqual(envelope.payload.announcements, []);
});

for (const [row, expectedCode] of [
  [null, 'APPLICATION_NOT_FOUND'],
  [{ application_status: 'disabled' }, 'APPLICATION_DISABLED'],
  [{ application_status: 'active', merchant_id: null }, 'MERCHANT_NOT_FOUND'],
  [{ application_status: 'active', merchant_id: 'merchant-1', merchant_status: 'disabled' }, 'MERCHANT_DISABLED'],
]) {
  test(`MySQL notice snapshot rejects ${expectedCode}`, async () => {
    const repository = new MysqlAnnouncementRepository({ execute: async () => [row ? [row] : []] });
    await assert.rejects(repository.publicSnapshot(APP_ID), (error) => error.code === expectedCode);
  });
}

test('MySQL notice storage failure propagates without signing stale data or falling back to full reads', async () => {
  const failure = Object.assign(new Error('Unavailable'), { code: 'STORAGE_UNAVAILABLE' });
  const repository = new MysqlAnnouncementRepository({ execute: async () => { throw failure; } });
  const { service } = fixture([]);
  service.store.repositories.announcements = repository;
  await assert.rejects(service.publicNotice(APP_ID, NOW), (error) => error === failure);
  await assert.rejects(service.listPublishable(APP_ID, NOW, 'app'), (error) => error === failure);
});
