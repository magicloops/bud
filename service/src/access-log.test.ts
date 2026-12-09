import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {Writable} from 'node:stream';
import {accessLogLevel, registerAccessLog} from './access-log.js';

test('access logs retain failures and slow finite requests without long-stream warnings', () => {
  const route='/api/browser/sessions/:session_id';
  assert.equal(accessLogLevel('GET',route,200,20,false),'debug');
  assert.equal(accessLogLevel('GET',route,502,20,false),'error');
  assert.equal(accessLogLevel('GET',route,503,20,false),'error');
  assert.equal(accessLogLevel('GET',route,200,1200,false),'warn');
  assert.equal(accessLogLevel('GET',route,200,90000,true),'debug');
  assert.equal(accessLogLevel('POST',route,200,20,false),'info');
});
test('one completion contains template/correlation and no query, body or raw IDs', async () => {
  const records:Record<string,unknown>[]=[];
  const server=Fastify({disableRequestLogging:true,logger:{level:'debug',stream:new Writable({write(chunk,_encoding,done){records.push(JSON.parse(String(chunk)));done()}})}});
  registerAccessLog(server);
  server.get('/api/browser/sessions/:session_id',async()=>({ok:true}));
  await server.inject('/api/browser/sessions/secret-id?viewer_id=secret-viewer');
  await server.close();
  assert.equal(records.filter(row => row.msg === 'Request completed').length,1);
  assert.equal(records[0].route,'/api/browser/sessions/:session_id');
  assert.equal(records[0].level,20); assert.ok(records[0].reqId);
  assert.equal(JSON.stringify(records).includes('secret'),false);
  assert.equal(records[0].response_bytes, Buffer.byteLength(JSON.stringify({ok:true})));
  assert.ok(Number(records[0].handler_ms) >= 0);
});

test('server timing covers successful and failed finite responses', async () => {
  const server = Fastify();
  registerAccessLog(server);
  server.get('/rows', async () => ({messages: [{message_id: 'one'}]}));
  server.get('/failure', async () => { throw new Error('fixture'); });
  for (const path of ['/rows', '/failure']) {
    const response = await server.inject(path);
    assert.match(String(response.headers['server-timing']), /^total;dur=\d+\.\d+$/);
  }
  await server.close();
});

test('instrumentation does not defer explicit sends from async handlers', async t => {
  const records: Record<string, unknown>[] = [];
  const server = Fastify({disableRequestLogging: true, logger: {level: 'debug',
    stream: new Writable({write(chunk, _encoding, done) { records.push(JSON.parse(String(chunk))); done(); }})}});
  t.after(() => server.close());
  registerAccessLog(server);
  server.get('/explicit', async (_request, reply) => {
    reply.send({messages: [{message_id: 'one'}]});
  });
  const response = await server.inject('/explicit');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {messages: [{message_id: 'one'}]});
  assert.match(String(response.headers['server-timing']), /^total;dur=\d+\.\d+$/);
  assert.equal(records.length, 1);
  assert.equal(records[0].msg, 'Request completed');
  assert.equal(records[0].rows, 1);
});

test('SSE timing records one complete frame across split CRLF without contents', async () => {
  const records: Record<string, unknown>[] = [];
  const server = Fastify({disableRequestLogging: true, logger: {level: 'debug',
    stream: new Writable({write(chunk, _encoding, done) { records.push(JSON.parse(String(chunk))); done(); }})}});
  registerAccessLog(server);
  server.get('/events', async (_request, reply) => {
    reply.hijack();
    reply.raw.setHeader('content-type', 'text/event-stream');
    reply.raw.writeHead(200);
    reply.raw.write('data: secret-content\r\n\r');
    reply.raw.write('\n');
    reply.raw.write('data: another-secret\n\n');
    reply.raw.end();
  });
  await server.inject('/events');
  await server.close();
  const frames = records.filter(record => record.msg === 'SSE first frame');
  assert.equal(frames.length, 1);
  assert.ok(Number(frames[0].headers_ms) >= 0);
  assert.ok(Number(frames[0].first_event_ms) >= Number(frames[0].headers_ms));
  assert.equal(JSON.stringify(records).includes('secret'), false);
});

test('an error emitted on a response is logged, not thrown out of the process', async () => {
  // Node turns an 'error' event with no listener into an uncaught exception. A write
  // after end on an SSE response took production down that way on 2026-12-09.
  const records:Record<string,unknown>[]=[];
  const server=Fastify({disableRequestLogging:true,logger:{level:'debug',stream:new Writable({write(chunk,_encoding,done){records.push(JSON.parse(String(chunk)));done()}})}});
  registerAccessLog(server);
  server.get('/stream', async (_request, reply) => {
    reply.raw.emit('error', Object.assign(new Error('write after end'), {code: 'ERR_STREAM_WRITE_AFTER_END'}));
    return {ok: true};
  });
  await server.listen({port: 0, host: '127.0.0.1'});
  const {port} = server.server.address() as {port: number};
  const response = await fetch(`http://127.0.0.1:${port}/stream`);
  await response.text();
  await server.close();
  assert.equal(response.status, 200);
  const logged = records.find(row => row.msg === 'Response stream error');
  assert.equal(logged?.code, 'ERR_STREAM_WRITE_AFTER_END');
  assert.equal(logged?.route, '/stream');
});
