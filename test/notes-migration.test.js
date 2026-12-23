import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

async function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const request = async (path, { userId } = {}) => {
        const res = await fetch(base + path, {
          headers: { 'content-type': 'application/json', ...(userId ? { 'x-user-id': String(userId) } : {}) },
        });
        return { status: res.status, body: await res.json().catch(() => null) };
      };
      resolve({ request, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

test('new migration backfills notes.content from body without overwriting existing content or editing 003', async () => {
  const db = openDb(':memory:');
  // Simulate production state: 001 and 002 ran, notes existed, then 003 ran.
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of ['001_init.sql', '002_notes.sql']) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, '2026-12-01T00:00:00.000Z');
  }

  db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (1, ?, ?, ?, ?)').run(
    'Asha Rao',
    'asha@test.example',
    'admin',
    'sales',
  );
  const leadId = Number(
    db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
      'Client A',
      'client@mail.example',
      'Need a quote',
      'sales',
    ).lastInsertRowid,
  );
  // Pre-003 note: only `body` exists.
  db.prepare('INSERT INTO notes (lead_id, author_id, body, created_at) VALUES (?, ?, ?, ?)').run(
    leadId,
    1,
    'Called client, waiting for reply.',
    '2026-12-02T10:00:00.000Z',
  );

  // Now apply 003 exactly as production did.
  db.exec(readFileSync(join(MIGRATIONS_DIR, '003_notes_content.sql'), 'utf8'));
  db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
    '003_notes_content.sql',
    '2026-12-03T00:00:00.000Z',
  );

  // Post-003 note where content was already explicitly written (different from legacy body).
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)').run(
    leadId,
    1,
    'old body text',
    'newer formatted content',
    '2026-12-04T10:00:00.000Z',
  );

  // Run pending migrations (does NOT re-run 003).
  migrate(db);

  const server = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }) }));
  try {
    const res = await server.request(`/api/leads/${leadId}`, { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.notes.length, 2);
    assert.equal(res.body.notes[0].text, 'Called client, waiting for reply.');
    assert.equal(res.body.notes[1].text, 'newer formatted content');
  } finally {
    await server.close();
  }
});
