import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

async function setupAccessFixture() {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'sales' });

  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const ids = {
    salesManager: Number(insert.run('Sales Mgr Lead', 's1@mail.example', 'Hi', 'sales', 2).lastInsertRowid),
    salesMember4: Number(insert.run('Sales Kabir Lead', 's2@mail.example', 'Hi', 'sales', 4).lastInsertRowid),
    salesMember5: Number(insert.run('Sales Other Lead', 's3@mail.example', 'Hi', 'sales', 5).lastInsertRowid),
    salesUnassigned: Number(insert.run('Sales Open Lead', 's4@mail.example', 'Hi', 'sales', null).lastInsertRowid),
    accountsMgr: Number(insert.run('Accounts Lead', 'a1@mail.example', 'Hi', 'accounts', 3).lastInsertRowid),
  };
  return { t, ids };
}

test('managers only see leads belonging to their own team', async () => {
  const { t } = await setupAccessFixture();
  try {
    const adminLeads = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminLeads.status, 200);
    assert.equal(adminLeads.body.length, 5);

    const salesMgrLeads = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesMgrLeads.status, 200);
    assert.equal(salesMgrLeads.body.length, 4);
    assert.ok(salesMgrLeads.body.every((l) => l.team === 'sales'));

    const accountsMgrLeads = await t.request('/api/leads', { userId: 3 });
    assert.equal(accountsMgrLeads.status, 200);
    assert.equal(accountsMgrLeads.body.length, 1);
    assert.equal(accountsMgrLeads.body[0].team, 'accounts');

    const memberLeads = await t.request('/api/leads', { userId: 4 });
    assert.equal(memberLeads.status, 200);
    assert.deepEqual(
      memberLeads.body.map((l) => l.name).sort(),
      ['Sales Kabir Lead', 'Sales Open Lead'],
    );
  } finally {
    await t.close();
  }
});

test('lead detail and add-note endpoints enforce team and owner scoping', async () => {
  const { t, ids } = await setupAccessFixture();
  try {
    // Sales manager cannot read or comment on an Accounts lead by ID.
    const mgrGetAccounts = await t.request(`/api/leads/${ids.accountsMgr}`, { userId: 2 });
    assert.equal(mgrGetAccounts.status, 404);

    const mgrNoteAccounts = await t.request(`/api/leads/${ids.accountsMgr}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Should not be allowed' },
    });
    assert.equal(mgrNoteAccounts.status, 404);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);

    // Sales member cannot read another member's assigned lead by ID.
    const memberGetOther = await t.request(`/api/leads/${ids.salesMember5}`, { userId: 4 });
    assert.equal(memberGetOther.status, 404);

    // Sales manager CAN read a Sales lead assigned to a team member.
    const mgrGetSales = await t.request(`/api/leads/${ids.salesMember4}`, { userId: 2 });
    assert.equal(mgrGetSales.status, 200);
    assert.equal(mgrGetSales.body.id, ids.salesMember4);

    // Admin CAN read the Accounts lead.
    const adminGetAccounts = await t.request(`/api/leads/${ids.accountsMgr}`, { userId: 1 });
    assert.equal(adminGetAccounts.status, 200);
    assert.equal(adminGetAccounts.body.id, ids.accountsMgr);
  } finally {
    await t.close();
  }
});
