import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const secret = 'booking-test-session-secret-1234';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  return db;
}

function binding(db) {
  return {
    prepare(sql) {
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        async first() { return db.prepare(sql).get(...params) || null; },
        async all() { return { results: db.prepare(sql).all(...params) }; },
        async run() { return db.prepare(sql).run(...params); },
      };
    },
  };
}

async function request(db, path, method = 'GET', body) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await worker.fetch(new Request(`https://example.test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), { DB: binding(db), SESSION_SECRET: secret, ADMIN_TOKEN: 'desk-secret' });
  return { status: response.status, data: await response.json() };
}

const jobBody = {
  admin_token: 'desk-secret',
  racket_brand: 'Yonex', racket_model: 'EZONE 98',
  main_brand: 'Luxilon', main_model: 'ALU Power', main_tension: 48,
};

test('a booking starts pending, does not claim current, and cannot log usage', async () => {
  const db = database();
  let res = await request(db, '/api/rackets', 'POST', { ...jobBody, status: 'pending' });
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 'pending');
  assert.equal(res.data.is_current, false);

  const uuid = res.data.uuid;
  const job = db.prepare('SELECT status, is_current, strung_at FROM string_jobs WHERE id = ?').get(res.data.job_id);
  assert.equal(job.status, 'pending');
  assert.equal(job.is_current, 0);

  res = await request(db, `/api/rackets/${uuid}`);
  assert.equal(res.status, 200);
  assert.equal(res.data.racket.status, 'pending');
  assert.equal(res.data.jobs[0].status, 'pending');

  res = await request(db, `/api/rackets/${uuid}/logs`, 'POST', { duration_hours: 1 });
  assert.equal(res.status, 400);
  assert.equal(res.data.error_code, 'JOB_PENDING');
  db.close();
});

test('marking a booking done records the finish time and promotes it to current', async () => {
  const db = database();
  const created = await request(db, '/api/rackets', 'POST', { ...jobBody, status: 'pending' });
  const uuid = created.data.uuid;
  const jobId = created.data.job_id;

  let res = await request(db, `/api/rackets/${uuid}/jobs/${jobId}/complete`, 'POST', { admin_token: 'desk-secret' });
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 'done');
  assert.equal(res.data.is_current, true);
  assert.ok(res.data.strung_at);

  const job = db.prepare('SELECT status, is_current FROM string_jobs WHERE id = ?').get(jobId);
  assert.equal(job.status, 'done');
  assert.equal(job.is_current, 1);

  // 已完成的单不能再标记一次
  res = await request(db, `/api/rackets/${uuid}/jobs/${jobId}/complete`, 'POST', { admin_token: 'desk-secret' });
  assert.equal(res.status, 409);
  assert.equal(res.data.error_code, 'JOB_ALREADY_DONE');

  // 完成后可以正常记使用
  res = await request(db, `/api/rackets/${uuid}/logs`, 'POST', { duration_hours: 1 });
  assert.equal(res.status, 200);
  db.close();
});

test('complete rejects an unknown job and keeps the booking pending', async () => {
  const db = database();
  const created = await request(db, '/api/rackets', 'POST', { ...jobBody, status: 'pending' });
  const res = await request(db, `/api/rackets/${created.data.uuid}/jobs/9999/complete`, 'POST', { admin_token: 'desk-secret' });
  assert.equal(res.status, 404);
  assert.equal(res.data.error_code, 'JOB_NOT_FOUND');
  db.close();
});

test('same string with a different cross tension saves only the cross tension', async () => {
  const db = database();
  const res = await request(db, '/api/rackets', 'POST', { ...jobBody, cross_tension: 46 });
  assert.equal(res.status, 200);
  const row = db.prepare('SELECT cross_brand, cross_model, cross_tension FROM string_jobs WHERE id = ?').get(res.data.job_id);
  assert.equal(row.cross_brand, null);
  assert.equal(row.cross_model, null);
  assert.equal(row.cross_tension, 46);
  db.close();
});

test('hybrid keeps a separate cross brand, model and tension', async () => {
  const db = database();
  const res = await request(db, '/api/rackets', 'POST', {
    ...jobBody,
    cross_brand: 'Babolat', cross_model: 'RPM Blast', cross_tension: 46,
  });
  assert.equal(res.status, 200);
  const row = db.prepare('SELECT cross_brand, cross_model, cross_tension FROM string_jobs WHERE id = ?').get(res.data.job_id);
  assert.equal(row.cross_brand, 'Babolat');
  assert.equal(row.cross_model, 'RPM Blast');
  assert.equal(row.cross_tension, 46);
  db.close();
});
