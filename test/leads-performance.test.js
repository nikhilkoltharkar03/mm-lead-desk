import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

test('GET /api/leads fetches leads, owner names, and note counts without N+1 queries', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'member', team: 'sales' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare(
      'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );

    const base = Date.UTC(2026, 11, 20);
    for (let i = 0; i < 50; i++) {
      const ownerId = i % 2 === 0 ? 2 : null;
      const createdAt = new Date(base + i * 60_000).toISOString();
      const { lastInsertRowid } = insertLead.run(
        `Lead ${i}`,
        `lead${i}@mail.example`,
        'Hello',
        'sales',
        ownerId,
        createdAt,
      );
      const noteCount = i % 3; // 0, 1, or 2 notes
      for (let n = 0; n < noteCount; n++) {
        insertNote.run(lastInsertRowid, 1, `Note ${n}`, `Note ${n}`, createdAt);
      }
    }

    // Count SQL queries prepared during GET /api/leads (in prod each query is ~10 ms RTT).
    let queryCount = 0;
    const origPrepare = t.db.prepare.bind(t.db);
    t.db.prepare = (sql) => {
      queryCount += 1;
      return origPrepare(sql);
    };

    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 50);

    // 1 query to load current user + 1 query to load all leads with owner_name and notes_count.
    assert.ok(queryCount <= 2, `Expected at most 2 queries for GET /api/leads, got ${queryCount}`);

    // Verify returned data and ordering (newest first: Lead 49 down to Lead 0).
    assert.equal(res.body[0].name, 'Lead 49');
    assert.equal(res.body[0].owner_name, null);
    assert.equal(res.body[0].notes_count, 49 % 3);

    assert.equal(res.body[1].name, 'Lead 48');
    assert.equal(res.body[1].owner_name, 'User 2');
    assert.equal(res.body[1].notes_count, 48 % 3);

    // Verify a lead with 0 notes returns 0 (not 1).
    const lead0 = res.body.find((l) => l.name === 'Lead 0');
    assert.equal(lead0.notes_count, 0);
  } finally {
    await t.close();
  }
});
