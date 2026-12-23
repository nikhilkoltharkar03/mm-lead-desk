import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

process.env.TZ = 'UTC';

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const request = async (path, { method = 'GET', body } = {}) => {
        const res = await fetch(base + path, {
          method,
          headers: { 'content-type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: await res.json().catch(() => null) };
      };
      resolve({ request, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

test('leadsToday survives restarts and is consistent across multiple API instances', async () => {
  const db = openDb(':memory:');
  migrate(db);

  // Midday IST (2026-12-23 12:00 IST = 06:30 UTC).
  const now = new Date('2026-12-23T12:00:00+05:30');
  const clock = () => now;

  // Simulate two separate AWS Lambda instances sharing the same database.
  const instanceA = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock }));
  const instanceB = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock }));
  try {
    const created = await instanceA.request('/api/leads', {
      method: 'POST',
      body: { name: 'Riya', email: 'riya@mail.example', message: 'Hello' },
    });
    assert.equal(created.status, 201);

    // Explicitly align created_at with the test clock (DB default uses real wall time).
    db.prepare('UPDATE leads SET created_at = ? WHERE id = ?').run(now.toISOString(), created.body.id);

    const statsA = await instanceA.request('/api/stats');
    const statsB = await instanceB.request('/api/stats');
    assert.equal(statsA.body.leadsToday, 1);
    assert.equal(statsB.body.leadsToday, 1);
  } finally {
    await instanceA.close();
    await instanceB.close();
  }
});

test('leadsToday counts by IST day and ignores yesterday even when no new lead arrives', async () => {
  const db = openDb(':memory:');
  migrate(db);

  // 02:00 AM IST on 2026-12-23 (= 20:30 UTC on 2026-12-22).
  const now = new Date('2026-12-23T02:00:00+05:30');
  const insert = db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)');
  // Yesterday 23:59 IST -> excluded
  insert.run('Yesterday', 'y@mail.example', 'msg', 'sales', new Date('2026-12-22T23:59:59.999+05:30').toISOString());
  // Today 00:05 IST -> included
  insert.run('Today Early', 't1@mail.example', 'msg', 'sales', new Date('2026-12-23T00:05:00.000+05:30').toISOString());
  // Today 01:55 IST -> included
  insert.run('Today Late', 't2@mail.example', 'msg', 'sales', new Date('2026-12-23T01:55:00.000+05:30').toISOString());

  const app = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now }));
  try {
    const res = await app.request('/api/stats');
    assert.equal(res.status, 200);
    assert.equal(res.body.leadsToday, 2);
  } finally {
    await app.close();
  }
});
