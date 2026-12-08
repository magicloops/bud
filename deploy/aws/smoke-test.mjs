// Run as a one-off ECS task with the deployed upload image and task role.
// Only generated synthetic objects are written, and cleanup always runs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { s3Configuration, s3Files, objectKey, digest } from '/app/dist/uploads/objects.js';

const origin = process.env.SMOKE_UPLOAD_ORIGIN;
assert.equal(origin, 'https://uploads.bud.dev');
assert.notEqual(process.getuid(), 0, 'Upload container must run without root');
assert.match(readFileSync('/proc/self/status', 'utf8'), /^CapEff:\s+0+$/m);
assert.match(readFileSync('/proc/self/status', 'utf8'), /^CapBnd:\s+0+$/m);
assert.equal(readFileSync('/etc/fstab', 'utf8').split('\n').some(line => {
  if (!line.trim() || line.trim().startsWith('#')) return false;
  return (line.trim().split(/\s+/)[3] ?? '').split(',').some(option => option === 'user' || option === 'users');
}), false, 'No user-authorized fstab mounts');
assert.equal(process.env.UPLOADS_BUCKET, 'bud-uploads-prod-050264632056');
const config = s3Configuration();
const owner = 'smoke-' + randomUUID();
const other = await config.clientForOwner('smoke-' + randomUUID());
const own = await config.clientForOwner(owner);
const runtime = new S3Client({ region: process.env.AWS_REGION });
const objects = s3Files();

function pdf() {
  const stream = 'BT /F1 12 Tf 50 700 Td (Bud synthetic upload security test) Tj ET';
  const parts = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let data = '%PDF-1.4\n';
  const offsets = [];
  parts.forEach((part, i) => {
    offsets.push(Buffer.byteLength(data));
    data += `${i + 1} 0 obj\n${part}\nendobj\n`;
  });
  const start = Buffer.byteLength(data);
  data += `xref\n0 6\n0000000000 65535 f \n${offsets.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(data);
}
const bytes = pdf();
const file = { owner, id: 'file_01J00000000000000000000000', name: 'synthetic.pdf', mime: 'application/pdf', size: bytes.length, sha256: digest(bytes) };
const key = { Bucket: config.bucket, ExpectedBucketOwner: config.account, Key: objectKey(owner, file.id) };
const denied = err => err?.name === 'AccessDenied';
const request = (path, options = {}) => fetch(origin + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(45000) });
try {
  assert.equal(await objects.put(file, bytes), file.sha256);
  assert.deepEqual(await objects.original(file), bytes);
  const anonymous = await fetch(`https://${config.bucket}.s3.${process.env.AWS_REGION}.amazonaws.com/${key.Key}`, { signal: AbortSignal.timeout(20000) });
  assert.equal(anonymous.status, 403);
  const metadata = await own.send(new GetObjectCommand(key));
  assert.equal(metadata.ServerSideEncryption, 'AES256');
  await metadata.Body.transformToByteArray();
  await assert.rejects(objects.put(file, bytes), err => err?.name === 'PreconditionFailed');
  await assert.rejects(runtime.send(new GetObjectCommand(key)), denied);
  await assert.rejects(other.send(new GetObjectCommand(key)), denied);
  await assert.rejects(other.send(new PutObjectCommand({ ...key, Body: 'unauthorized' })), denied);
  await assert.rejects(other.send(new DeleteObjectCommand(key)), denied);
  assert.deepEqual(await objects.original(file), bytes);
  console.log('PASS: encrypted original, checksum, immutable write; runtime and foreign user denied');
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/transfer')).status, 401);
  assert.equal((await request('/transfer', { method: 'OPTIONS', headers: { origin: 'https://foreign.example' } })).status, 403);
  assert.equal((await request('/internal/document', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file }) })).status, 401);
  for (const page of [undefined, 1]) {
    const response = await request('/internal/document', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.UPLOADS_SERVICE_SECRET, 'content-type': 'application/json' }, body: JSON.stringify({ file, page }) });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.page_count, 1);
    if (page) assert.equal(Buffer.from(result.image, 'base64')[0], 255);
    else assert.match(result.text, /Bud synthetic upload security test/);
  }
  console.log('PASS: deployed HTTPS gateway authentication, origin rejection, PDF text and page rendering');
  await objects.cache(file, { pages: ['Bud synthetic upload security test'], complete: true, warnings: [] });
  assert.equal((await objects.cached(file)).pages[0], 'Bud synthetic upload security test');
  await assert.rejects(other.send(new GetObjectCommand({ ...key, Key: key.Key + '.text.json' })), denied);
  console.log('PASS: extraction cache is stored in the same private user prefix');
  const search = { owner, files: [{ id: file.id, sha256: file.sha256 }], query: 'synthetic' };
  assert.equal((await request('/internal/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(search) })).status, 401);
  for (const searchOwner of [owner, 'smoke-' + randomUUID()]) {
    const response = await request('/internal/search', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.UPLOADS_SERVICE_SECRET, 'content-type': 'application/json' }, body: JSON.stringify({ ...search, owner: searchOwner }) });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).ids, searchOwner === owner ? [file.id] : []);
  }
  console.log('PASS: authenticated library search matches only the selected owner prefix');
} finally {
  try {
    await objects.remove(file.owner, file.id);
    await assert.rejects(own.send(new GetObjectCommand(key)), denied);
    await assert.rejects(own.send(new GetObjectCommand({ ...key, Key: key.Key + '.text.json' })), denied);
    console.log('PASS: synthetic original and extraction cache removed');
  } finally {
    own.destroy(); other.destroy(); runtime.destroy();
  }
}
