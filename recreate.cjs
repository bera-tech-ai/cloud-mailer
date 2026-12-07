// Recreate the Cinemax Save deployment: fetch the admin key from Neon and
// create a fresh BeraHost deployment with it. The key is never printed.
require('/home/hatch/workspace/cloud-bera-merged-test/setenv.js');
const { getCreds } = require('/home/hatch/workspace/agent-bera-setup/creds.js');
const { Client } = require('/home/hatch/workspace/cinemax-api/node_modules/pg');
(async () => {
  const c = await getCreds();
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  await pg.connect();
  const r = await pg.query(`SELECT k.api_key FROM cinemax_api.api_keys k JOIN cinemax_api.users u ON u.id = k.user_id WHERE u.is_admin = true AND k.status = 'active' ORDER BY k.created_at DESC LIMIT 1`);
  await pg.end();
  if (!r.rows.length) throw new Error('no admin key found');
  const key = r.rows[0].api_key;
  const H = { 'x-api-key': c.bhApiKey, 'Content-Type': 'application/json' };
  const base = 'https://berahost-gbyspbc3.manus.space/api';
  // Delete the wedged deployment 74 first.
  const del = await fetch(base + '/web-deployments/74', { method: 'DELETE', headers: H });
  console.log('delete 74:', del.status);
  const body = { repoUrl: 'https://github.com/bera-tech-ai/cloud-mailer', branch: 'main', customName: 'Cinemax Save', startCommand: 'node server.js', envVars: { CX_API_KEY: key, API_BASE: 'https://moviebox-pi-six.vercel.app' } };
  let created = null;
  for (let i = 0; i < 3; i++) {
    const cr = await fetch(base + '/web-deployments', { method: 'POST', headers: H, body: JSON.stringify(body) });
    console.log('create attempt', i + 1, ':', cr.status);
    if (cr.status === 201 || cr.status === 200) { created = await cr.json(); break; }
    await new Promise((r) => setTimeout(r, 20000));
  }
  if (!created) throw new Error('create failed');
  const d = created.deployment || created;
  console.log('new deployment id:', d.id, 'slug:', d.slug);
  // Poll until running.
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const g = await fetch(base + '/web-deployments/' + d.id, { headers: H });
    const gj = await g.json(); const gd = gj.deployment || gj;
    console.log('poll', i + 1, ':', gd.status, 'pid:', gd.pid, 'port:', gd.runtimePort);
    if (gd.status === 'running' && gd.pid) { console.log('URL: https://berahost-gbyspbc3.manus.space/web/' + gd.slug + '/'); break; }
  }
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
