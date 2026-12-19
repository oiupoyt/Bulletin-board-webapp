import test from 'node:test';
import assert from 'node:assert/strict';
import { withServer, request, readFile } from './helpers.mjs';

const SECRETS = { SESSION_SECRET: 'records-test-secret', ADMIN_PASSWORD: 'pw' };
const PUBLIC_PAGES = ['index.html', 'syllabus.html', 'phase-test.html', 'answer-keys.html', 'contacts.html', 'records.html'];

async function login(port) {
  const res = await request(port, '/api/admin/login', { method: 'POST', body: { password: 'pw' } });
  return String(res.headers['set-cookie']).split(';')[0];
}

function multipart(fields, file) {
  const boundary = `----rec${Date.now()}`;
  let body = '';
  for (const [k, v] of Object.entries(fields)) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  }
  if (file) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n${file.data}\r\n`;
  }
  body += `--${boundary}--\r\n`;
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

test('record sets: validation, upsert by set number, ordering, file replace, delete', async (t) => {
  await withServer(t, SECRETS, async (port) => {
    const cookie = await login(port);
    const post = (fields, file) => {
      const m = multipart(fields, file);
      return request(port, '/api/admin/record-sets', { method: 'POST', headers: { cookie, 'content-type': m.type }, body: m.body });
    };

    for (const bad of [{ set_number: '0' }, { set_number: '21' }, { set_number: 'x' }, { set_number: '2', sections: 'y'.repeat(201) }]) {
      assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
    }

    // Sections are normalised: trimmed, empty items dropped, joined with ", ".
    const two = await post({ set_number: '2', sections: ' Vertex ,, Diamond ' });
    assert.equal(two.status, 201, two.text);
    assert.equal(two.json.set.sections, 'Vertex, Diamond');
    assert.equal(two.json.set.file_url, null);

    const one = await post({ set_number: '1', sections: 'Crystal, Tensor' }, { name: 'set1.pdf', type: 'application/pdf', data: '%PDF-1.4 test' });
    assert.equal(one.status, 201, one.text);
    assert.match(one.json.set.file_url, /^\/uploads\/.+\.pdf$/);
    assert.equal(one.json.set.file_name, 'set1.pdf');

    // Same set number again replaces the file and keeps one row; omitted sections keep the old ones.
    const again = await post({ set_number: '1' }, { name: 'set1-v2.pdf', type: 'application/pdf', data: '%PDF-1.4 v2' });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.set.id, one.json.set.id);
    assert.equal(again.json.set.file_name, 'set1-v2.pdf');
    assert.equal(again.json.set.sections, 'Crystal, Tensor');
    assert.equal((await request(port, one.json.set.file_url)).status, 404, 'old file removed');
    assert.equal((await request(port, again.json.set.file_url)).status, 200);

    const list = await request(port, '/api/record-sets', { headers: { host: 'mod.oiupoyt.space' } });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.sets.map((s) => [s.set_number, s.sections]), [[1, 'Crystal, Tensor'], [2, 'Vertex, Diamond']]);

    const del = await request(port, `/api/admin/record-sets/${again.json.set.id}`, { method: 'DELETE', headers: { cookie } });
    assert.equal(del.status, 200);
    assert.equal((await request(port, again.json.set.file_url)).status, 404, 'file removed with the set');
    assert.equal((await request(port, '/api/admin/record-sets/99999', { method: 'DELETE', headers: { cookie } })).status, 404);

    const m = multipart({ set_number: '3' });
    assert.equal((await request(port, '/api/admin/record-sets', { method: 'POST', headers: { 'content-type': m.type }, body: m.body })).status, 401);
    assert.equal((await request(port, '/api/admin/record-sets', { method: 'POST', headers: { host: 'mod.oiupoyt.space', cookie, 'content-type': m.type }, body: m.body })).status, 404);
  });
});

test('record set routes never send push notifications', () => {
  const admin = readFile('src/routes/admin.js');
  const start = admin.indexOf('// ── Record sets');
  assert.ok(start > -1);
  const end = admin.indexOf('// ──', start + 10);
  assert.doesNotMatch(admin.slice(start, end === -1 ? undefined : end), /broadcastNotification/);
});

test('records page is served, marked public, cached offline and linked in the nav', async (t) => {
  await withServer(t, SECRETS, async (port) => {
    const res = await request(port, '/records', { headers: { host: 'mod.oiupoyt.space' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-bulletin-page'], 'public');
    assert.match(res.text, /id="recordSetsList"/);
    assert.match(res.text, /<label[^>]*for="recordSectionInput"/);
    assert.match(res.text, /id="recordInstructions"/);
  });
  assert.match(readFile('public/sw.js'), /'\/records'/);
  for (const page of PUBLIC_PAGES) {
    const html = readFile(`public/${page}`);
    const nav = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));
    assert.match(nav, /href="\/records"[^>]*>Records</, `${page}: Records tab`);
  }
});

test('records page renders sets, finds a section, and reads instructions from the English Records category', () => {
  const js = readFile('public/js/app.js');
  assert.match(js, /async function loadRecordsPage\(/);
  assert.match(js, /function renderRecordSets\(/);
  assert.match(js, /function findRecordSet\(/);
  assert.match(js, /\/api\/record-sets/);
  assert.match(js, /category=English%20Records|encodeURIComponent\('English Records'\)/);
  assert.match(js, /Not uploaded yet/);
});

test('admin has a Records tab to upload a set and edit its sections', () => {
  const html = readFile('public/admin.html');
  assert.match(html, /data-target="tab-records"/);
  assert.match(html, /id="recordSetForm"/);
  for (const field of ['set_number', 'sections', 'file']) {
    assert.match(html, new RegExp(`id="recordSetForm"[\\s\\S]*name="${field}"`));
  }
  const js = readFile('public/js/admin.js');
  assert.match(js, /async function loadAdminRecordSets\(/);
  assert.match(js, /deleteRecordSet/);
});

test('a PDF row inside a narrow set card wraps instead of overflowing', () => {
  const css = readFile('public/css/style.css');
  assert.match(css, /\.record-set \.attachment-box\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.record-set \.attachment-info\s*\{[^}]*flex:\s*1 1 calc\(100% - 52px\)/);
});

test('five tabs fit between 801px and 1099px: the alerts button drops its label there', () => {
  const css = readFile('public/css/style.css');
  const start = css.indexOf('@media (max-width: 1099px) and (min-width: 801px)');
  assert.ok(start > -1, 'mid-width rule exists');
  assert.match(css.slice(start, start + 400), /\.notif-btn-label\s*\{\s*display:\s*none/);
});

test('the phone layout (scrolling tabs, no brand) starts at 800px, where five tabs stop fitting', () => {
  const css = readFile('public/css/style.css');
  assert.doesNotMatch(css, /@media \(max-width: 650px\)/);
  const phone = css.slice(css.lastIndexOf('@media (max-width: 800px)', css.indexOf('--nav-h: 56px')));
  assert.match(phone, /\.navbar:not\(\.admin-navbar\) \.brand\s*\{\s*display:\s*none/);
});
