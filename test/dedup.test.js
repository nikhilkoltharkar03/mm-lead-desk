import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { startTestServer } from './helpers.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

test('concurrent duplicate submissions create only one lead and send only one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Priya Verma',
      email: 'priya@mail.example',
      message: 'Need a quote for SEO',
      submission_id: 'sub-concurrent-123',
    };

    const [res1, res2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    assert.deepEqual(statuses, [200, 201]);
    assert.equal(res1.body.id, res2.body.id);

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('sequential retry with the same submission_id does not duplicate lead or email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Rahul Nair',
      email: 'rahul@mail.example',
      message: 'Call me back',
      submission_id: 'sub-retry-456',
    };

    const first = await t.request('/api/leads', { method: 'POST', body: payload });
    const second = await t.request('/api/leads', { method: 'POST', body: payload });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('leads without submission_id are still allowed', async () => {
  const t = await startTestServer();
  try {
    const r1 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'A', email: 'a@mail.example', message: 'First' },
    });
    const r2 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'B', email: 'b@mail.example', message: 'Second' },
    });

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  } finally {
    await t.close();
  }
});

test('migration applies unique index safely even if legacy duplicate submission_ids exist', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of ['001_init.sql', '002_notes.sql', '003_notes_content.sql', '004_indexes.sql', '005_backfill_notes_content.sql']) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, '2026-12-01T00:00:00.000Z');
  }

  db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)').run('Dup 1', 'd@mail.example', 'Hi', 'dup-id');
  db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)').run('Dup 2', 'd@mail.example', 'Hi', 'dup-id');

  // Running pending migrations must succeed and keep both historical leads.
  migrate(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
  assert.throws(() => {
    db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)').run('Dup 3', 'd@mail.example', 'Hi', 'dup-id');
  });
});
