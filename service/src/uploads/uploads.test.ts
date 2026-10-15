import { test } from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {buildGateway} from './gateway.js';
import {objectKey, digest, type FileObjects, type ParsedText} from './objects.js';
import { ulid } from 'ulid';
import Fastify from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { db, pool } from '../db/client.js';
import { authUserTable, userFileTable } from '../db/schema.js';
import { FileRepository } from './repository.js';
import { fileIntent } from './contracts.js';
import { parseDocument } from './parser.js';
import { registerUploadRoutes } from './routes.js';
import { agentFile, executeFileTool } from './agent.js';
import { browserFiles } from './browser-files.js';
import { budTable, threadTable } from '../db/schema.js';
import { runInNewContext } from 'node:vm';
import { selectedDocumentPages } from './page-references.js';
import { hydratedImageIds, IMAGE_TOKEN_ESTIMATE } from '../browser/image-references.js';
import { estimateCanonicalMessagesBreakdown } from '../agent/context-budget.js';
import type { CanonicalMessage } from '../llm/types.js';

function pdf(text = 'Alex Example - alex@example.test - TypeScript Engineer') {
  const stream = `BT /F1 12 Tf 50 700 Td (${text}) Tj ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let data = '%PDF-1.4\n', offsets = [0];
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(data)); data += `${i+1} 0 obj\n${object}\nendobj\n`; });
  const offset = Buffer.byteLength(data);
  data += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n => String(n).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF`;
  return Buffer.from(data);
}
test('reject path names in attachment metadata', () => {
  for (const name of ['../x','a/b','.','..']) assert.equal(fileIntent.safeParse({name,mime_type:'text/plain',size_bytes:1}).success,false);
});
test('PDF text, page rendering, empty extraction and binary-safe errors', async () => {
  const result = await parseDocument(pdf(), 'resume.pdf','application/pdf');
  assert.ok('pages' in result); assert.match(result.pages.join(''), /Alex Example/); assert.equal(result.complete,true);
  const image = await parseDocument(pdf(),'resume.pdf','application/pdf',1);
  assert.ok('image' in image); assert.equal(Buffer.from(image.image,'base64')[0],255);
  const blank = await parseDocument(pdf(''),'scan.pdf','application/pdf');
  assert.ok('pages' in blank); assert.equal(blank.complete,false); assert.ok(blank.warnings.length);
  await assert.rejects(parseDocument(Buffer.from('%PDF-garbage'),'broken.pdf','application/pdf'), /file_unreadable/);
  await assert.rejects(parseDocument(Buffer.from([0,255]),'binary.txt','text/plain'));
  const text = await parseDocument(Buffer.from('Resume — 中文'),'résumé.txt','text/plain');
  assert.ok('pages' in text); assert.equal(text.pages[0],'Resume — 中文');
});
test('owned HTTP uploads, downloads, deletion, retry and origin boundaries', {skip:process.env.BUD_UPLOAD_DB_TEST !== '1'}, async () => {
  if (!['localhost','127.0.0.1'].includes(new URL(process.env.DATABASE_URL ?? 'postgres://localhost/bud').hostname)) throw Error('local database only');
  const owners = ['upload-test-'+randomUUID(),'upload-test-'+randomUUID()];
  // Only AWS I/O is replaced. Both HTTP services, live grant exchange, SQL owner
  // checks, parser and attachment hash verification run through their normal paths.
  const repository = new FileRepository();
  const originals = new Map<string, Buffer>(), docs = new Map<string, ParsedText>();
  const objects: FileObjects = {
    async put(file, bytes) {
      const key = objectKey(file.owner,file.id);
      if (originals.has(key)) throw Error('immutable');
      originals.set(key,bytes); return digest(bytes);
    },
    async original(file) {
      const bytes = originals.get(objectKey(file.owner,file.id));
      if (!bytes || digest(bytes) !== file.sha256) throw Error('checksum mismatch');
      return bytes;
    },
    async cache(file, doc) { docs.set(objectKey(file.owner,file.id),doc); },
    async cached(file) { return docs.get(objectKey(file.owner,file.id)); },
    async searchCached(owner, files, query) {
      return files.filter(file => docs.get(objectKey(owner, file.id))?.pages.some(page =>
        page.toLowerCase().includes(query.toLowerCase()))).map(file => file.id);
    },
    async remove(owner,id) { const key=objectKey(owner,id); originals.delete(key); docs.delete(key); },
  };
  process.env.UPLOADS_SERVICE_SECRET = randomUUID();
  let gateway: ReturnType<typeof buildGateway> | undefined;
  const budId = `upload-test-${randomUUID()}`, threadId = randomUUID();
  const app = Fastify();
  try {
    await db.insert(authUserTable).values(owners.map(id=>({id,name:'Upload test',email:id+'@example.test',emailVerified:false,createdAt:new Date(),updatedAt:new Date()})));
    await db.insert(budTable).values({budId,name:'Upload test',os:'test',arch:'test',createdByUserId:owners[0]});
    await db.insert(threadTable).values({threadId,budId,createdByUserId:owners[0]});
    await registerUploadRoutes(app,{repository,viewer:async(request,reply)=>{
      const userId = request.headers['test-owner'];
      if (typeof userId !== 'string' || !owners.includes(userId)) { reply.code(401).send({error:'unauthorized'}); return null; }
      return {userId,authType:request.headers['test-cookie'] ? 'cookie':'bearer',sessionId:null,email:null};
    }});
    const authority = await app.listen({host:'127.0.0.1',port:0});
    const origin = 'http://localhost:5173';
    gateway = buildGateway(objects,authority,[origin]);
    process.env.UPLOADS_API_ORIGIN = await gateway.listen({host:'127.0.0.1',port:0});
    const bytes = pdf(), headers={'test-owner':owners[0]};
    assert.equal((await app.inject({method:'POST',url:'/api/uploads',payload:{name:'x',size_bytes:1}})).statusCode,401);
    assert.equal((await app.inject({method:'POST',url:'/api/uploads',headers:{...headers,'test-cookie':'yes'},payload:{name:'x',size_bytes:1}})).statusCode,403);
    const reserve=await app.inject({method:'POST',url:'/api/uploads',headers,payload:{name:'résumé.pdf',mime_type:'application/pdf',size_bytes:bytes.length}});
    assert.equal(reserve.statusCode,201,reserve.body); const {file_id:id}=reserve.json();
    const downloadPath = `/api/uploads/${id}/download`;
    assert.equal((await app.inject({method:'PUT',url:`/api/uploads/${id}/content`,headers,payload:'old upload'})).statusCode,404);
    assert.equal((await app.inject({url:`/api/uploads/${id}/content`,headers})).statusCode,404);
    const uploadHeaders = {authorization:'Bearer '+reserve.json().transfer.ticket,'content-type':'application/octet-stream',origin};
    const foreign = {'test-owner':owners[1]};
    assert.equal((await app.inject({method:'POST',url:downloadPath,headers:foreign})).statusCode,404);
    assert.equal((await app.inject({method:'DELETE',url:`/api/uploads/${id}`,headers:foreign})).statusCode,404);
    assert.equal((await gateway.inject({method:'PUT',url:'/transfer',headers:{...uploadHeaders,origin:'https://foreign.test'},payload:bytes})).statusCode,403);
    assert.equal((await gateway.inject({method:'PUT',url:'/transfer',headers:{...uploadHeaders,authorization:'Bearer '+id},payload:bytes})).statusCode,401);
    const preflight = await gateway.inject({method:'OPTIONS',url:'/transfer',headers:{origin}});
    assert.equal(preflight.headers['access-control-allow-origin'],origin);
    const badTicket = await app.inject({method:'POST',url:'/api/uploads',headers,payload:{name:'bad.txt',size_bytes:1}});
    const badUpload = await gateway.inject({method:'PUT',url:'/transfer',headers:{...uploadHeaders,authorization:'Bearer '+badTicket.json().transfer.ticket},payload:bytes});
    assert.equal(badUpload.statusCode,413);
    const uploaded=await gateway.inject({method:'PUT',url:'/transfer',headers:uploadHeaders,payload:bytes});
    assert.equal(uploaded.statusCode,200,uploaded.body);
    assert.equal((await gateway.inject({method:'PUT',url:'/transfer',headers:uploadHeaders,payload:bytes})).statusCode,403);
    assert.deepEqual([...originals.keys()],[objectKey(owners[0],id)]);
    assert.equal((await repository.owned(owners[0],id)).document,null);
    const download=await app.inject({method:'POST',url:downloadPath,headers});
    const downloaded=await gateway.inject({url:'/transfer',headers:{authorization:'Bearer '+download.json().ticket}});
    assert.equal(downloaded.statusCode,200,downloaded.body);
    assert.deepEqual(downloaded.rawPayload,bytes);
    await assert.rejects(repository.attachments(owners[1],[id]),/file_not_found/);
    assert.equal((await repository.attachments(owners[0],[id]))[0].file_id,id);
    // Library scopes in SQL and finds cached text without exposing it in results.
    assert.equal((await app.inject({url:'/api/uploads'})).statusCode,401);
    assert.deepEqual((await app.inject({url:'/api/uploads',headers:{'test-owner':owners[1]}})).json().files,[]);
    assert.equal((await app.inject({url:'/api/uploads?query=r%C3%A9sum%C3%A9',headers})).json().files[0].file_id,id);
    assert.deepEqual((await repository.search(owners[0],{query:'%',limit:20})).files,[]);
    const context={ownerUserId:owners[0],budId,threadId,turnId:'test',signal:new AbortController().signal};
    const read = await executeFileTool(context,{type:'tool_call',tool:'files_read',callId:'read',args:{file_id:id}});
    assert.equal(read.result.ok,true); assert.match(String(read.payload.text),/Alex Example/);
    assert.equal((await repository.search(owners[0],{query:'TypeScript',limit:20})).files[0].file_id,id);
    await assert.rejects(agentFile({...context,ownerUserId:owners[1]},id),/file_not_found/);
    await assert.rejects(agentFile({...context,invocation:{id:'missing',fence:1,workerId:'other'}},id),/file_authority_expired/);
    const search=await executeFileTool(context,{type:'tool_call',tool:'files_search',callId:'search',args:{query:'résumé'}});
    assert.equal(search.result.ok,true); assert.equal((search.payload.files as Array<{file_id:string}>)[0].file_id,id);
    // Transfer grants are single-use, revocable and carry the unchanged original.
    const transfer = await browserFiles(context,[id],async()=>true);
    const grant = await runInNewContext(transfer.prefix + `uploads.attach('target','ref','obs',${JSON.stringify(id)})`,{repl:{attachFile:(value:unknown)=>value}});
    const transferred=await gateway.inject({url:'/transfer',headers:{authorization:`Bearer ${grant.ticket}`}});
    assert.equal(transferred.statusCode,200,transferred.body); assert.deepEqual(transferred.rawPayload,bytes);
    assert.equal((await gateway.inject({url:'/transfer',headers:{authorization:`Bearer ${grant.ticket}`}})).statusCode,403);
    transfer.dispose();
    for (const authorized of [true,false]) {
      const revoked=await browserFiles(context,[id],async()=>authorized);
      const ticket=await runInNewContext(revoked.prefix + `uploads.attach('target','ref','obs',${JSON.stringify(id)})`,{repl:{attachFile:(value:{ticket:string})=>value.ticket}});
      if (authorized) revoked.dispose();
      assert.equal((await gateway.inject({url:'/transfer',headers:{authorization:`Bearer ${ticket}`}})).statusCode,403);
      revoked.dispose();
    }
    const second=await repository.reserve(owners[0],{name:'second.txt',mime_type:'text/plain',size_bytes:1});
    await repository.begin(owners[0],second.id); await repository.finish(owners[0],second.id,'0'.repeat(64));
    const extra = Array.from({length:16}, () => ({id: 'file_' + ulid(), createdByUserId: owners[0],
      name:'notes.txt', mimeType:'text/plain', sizeBytes:1, state:'ready' as const, sha256:'0'.repeat(64)}));
    await db.insert(userFileTable).values(extra);
    const sparse = await repository.search(owners[0],{query:'TypeScript',limit:20});
    assert.deepEqual(sparse.files,[]);
    assert.ok(sparse.next_cursor);
    const resumed = await repository.search(owners[0],{query:'TypeScript',limit:20,cursor:sparse.next_cursor});
    assert.deepEqual(resumed.files.map(row => row.file_id),[id]);
    assert.equal(resumed.next_cursor,null);
    const firstPage=await repository.search(owners[0],{query:'',limit:1});
    assert.equal(firstPage.files.length,1); assert.ok(firstPage.next_cursor);
    const next=await repository.search(owners[0],{query:'',limit:1,cursor:firstPage.next_cursor!});
    assert.equal(next.files.length,1); assert.notEqual(next.files[0].file_id,firstPage.files[0].file_id);
    assert.equal((await app.inject({method:'DELETE',url:`/api/uploads/${id}`,headers})).statusCode,204);
    assert.equal((await app.inject({method:'POST',url:downloadPath,headers})).statusCode,404);
    assert.equal(originals.size,0); assert.equal(docs.size,0);
    await assert.rejects(repository.attachments(owners[0],[id]),/file_not_found/);
    await assert.rejects(agentFile(context,id),/file_not_found/);
    assert.deepEqual((await repository.search(owners[0],{query:'résumé',limit:20})).files,[]);
    // Database rejects ready records without verified originals.
    await assert.rejects(db.insert(userFileTable).values({id:`file_${ulid()}`,createdByUserId:owners[0],name:'x',mimeType:'text/plain',sizeBytes:1,state:'ready'}));
  } finally {
    await db.delete(budTable).where(eq(budTable.budId,budId));
    await gateway?.close(); await app.close(); await db.delete(userFileTable).where(inArray(userFileTable.createdByUserId,owners));
    await db.delete(authUserTable).where(inArray(authUserTable.id,owners));
    await pool.end();
  }
});

test('document vision window is shared by hydration, token estimates and measured anchors', () => {
  const file_id=`file_${ulid()}`;
  const messages: CanonicalMessage[] = [1,2,3].map(page=>({role:'user',content:[{type:'tool_result',tool_use_id:`read-${page}`,content:JSON.stringify({tool:'files_read',ok:true,document_page:{file_id,page}})}]}));
  assert.deepEqual([...selectedDocumentPages(messages).values()].map(value=>value.page),[2,3]);
  assert.equal(estimateCanonicalMessagesBreakdown(messages).images,2*IMAGE_TOKEN_ESTIMATE);
  assert.deepEqual(hydratedImageIds(messages),[`document:${file_id}:2`,`document:${file_id}:3`]);
  assert.deepEqual(hydratedImageIds(messages,1),[]);
});

test('DOCX extraction reads document text without shell or office dependencies', async () => {
  const bytes = Buffer.from('UEsDBBQAAAAIACwWT133S4B1wgAAAHYBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2QuQ7CMAyGX6XKiqgRAwOiLMAKDLyAlbptRC7FLsfbk3INCBjt//gsLw7XSFxcnPVcqU4kzgFYd+SQyxDJZ6UJyaHkMbUQUR+xJZhOJjPQwQt5GcvQoZaLNTXYWyk2l7xmE3ylEllWxephHFiVwhit0ShZh5OvPyjjJ6HMybuHOxN5lA0KvhIG5TfgmdudKCVTU7HHJFt02QXnkGqog+5dTpb/a77cGZrGaHrnh7aYgiZm41tny7fi0PjX/XB/9/IGUEsDBBQAAAAIACwWT11hey9DiQAAAPIAAAALAAAAX3JlbHMvLnJlbHONzzsOAiEQBuCrEA6ws1pYGKCy2dZ4AQLDIy6PDBj19lJYrMbCcuaffH9GnHHVPZbcQqyNPdKam+Sh93oEaCZg0m0qFfNIXKGk+xjJQ9Xmqj3Cfp4PQFuDK7E12WIlp8XuOLs8K/5jF+eiwVMxt4S5/6j4uhiyJo9d8nshC/a9ngbLQQn4eFG9AFBLAwQUAAAACAAsFk9d4k+SKJAAAAC2AAAAEQAAAHdvcmQvZG9jdW1lbnQueG1sRc7BDcIwDAXQVaIOgCsOHKJSiQMTwAIhNW2kxLGcVGlvDMGETEJTDlzel2Xry13RQ7RzQMpqCZ6SLudmypk1QLITBpMOkZG23TNKMHkbZYQSZWCJFlNyNAYPx7Y9QTCOmr4r+hGHtSZXpJL7i8dFXRcT2KP6vN7qvjLerDjOCml0hCgd1Muq7PLurw3+n/ZfUEsBAhQDFAAAAAgALBZPXfdLgHXCAAAAdgEAABMAAAAAAAAAAAAAAIABAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAMUAAAACAAsFk9dYXsvQ4kAAADyAAAACwAAAAAAAAAAAAAAgAHzAAAAX3JlbHMvLnJlbHNQSwECFAMUAAAACAAsFk9d4k+SKJAAAAC2AAAAEQAAAAAAAAAAAAAAgAGlAQAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAMAAwC5AAAAZAIAAAAA', 'base64');
  const document = await parseDocument(bytes, 'resume.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.ok('pages' in document); assert.match(document.pages.join(''), /Alex Example — TypeScript engineer/);
});
