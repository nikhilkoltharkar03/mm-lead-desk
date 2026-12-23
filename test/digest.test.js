import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';

// AWS Lambda always runs with the system clock in UTC, even in ap-south-1 (Mumbai).
process.env.TZ = 'UTC';

test('daily digest includes late-night IST leads (00:00 to 05:29 IST) regardless of server timezone', async () => {
  // Scheduler fires at 9:00 AM IST on 2026-12-23 (= 03:30 UTC).
  const digestTime = new Date('2026-12-23T09:00:00+05:30');
  const t = await startTestServer({ clock: () => digestTime });
  try {
    const insert = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
    );

    // Outside window (previous day, 1ms before yesterday IST midnight)
    insert.run('Too Early', 'early@mail.example', 'msg', 'sales', new Date('2026-12-21T23:59:59.999+05:30').toISOString());
    // Inside window: 00:00 IST, 01:30 IST, 05:29:59 IST (missed when start lacks +05:30 on UTC server)
    insert.run('Midnight IST', 'mid@mail.example', 'msg', 'sales', new Date('2026-12-22T00:00:00.000+05:30').toISOString());
    insert.run('Late Night 1:30 IST', 'night@mail.example', 'msg', 'sales', new Date('2026-12-22T01:30:00.000+05:30').toISOString());
    insert.run('Early 5:29 IST', 'five@mail.example', 'msg', 'sales', new Date('2026-12-22T05:29:59.000+05:30').toISOString());
    // Inside window: late evening
    insert.run('Evening 23:59 IST', 'eve@mail.example', 'msg', 'sales', new Date('2026-12-22T23:59:59.999+05:30').toISOString());
    // Outside window (today IST midnight)
    insert.run('Today Lead', 'today@mail.example', 'msg', 'sales', new Date('2026-12-23T00:00:00.000+05:30').toISOString());

    const res = await t.request('/api/internal/digest', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.date, '2026-12-22');
    assert.deepEqual(
      res.body.leads.map((l) => l.name),
      ['Midnight IST', 'Late Night 1:30 IST', 'Early 5:29 IST', 'Evening 23:59 IST'],
    );
    assert.equal(res.body.count, 4);

    const outbox = t.db.prepare('SELECT * FROM outbox').all();
    assert.equal(outbox.length, 1);
    assert.match(outbox[0].subject, /2026-12-22/);
    assert.match(outbox[0].body, /Late Night 1:30 IST/);
  } finally {
    await t.close();
  }
});
