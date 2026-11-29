import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { validateOrganizationLogo } from '../src/modules/organizations/organization.routes';
import { createS3CompatibleObjectStorage } from '../src/services/storage/private-object-storage';

type StorageErr = Error & { statusCode?: number; code?: string; expose?: boolean; cause?: Record<string, unknown>; details?: unknown };

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

test('organization logo validation checks size, signature and declared media type', () => {
  assert.deepEqual(validateOrganizationLogo(png, 'image/png; charset=binary'), {
    body: png,
    contentType: 'image/png',
    extension: 'png',
  });
  assert.throws(() => validateOrganizationLogo(png, 'image/jpeg'));
  assert.throws(() => validateOrganizationLogo(Buffer.from('<svg/>'), 'image/svg+xml'));
  assert.throws(() => validateOrganizationLogo(Buffer.alloc(2 * 1024 * 1024 + 1), 'image/png'));
});

test('private organization logo storage signs requests and bounds reads', async (t) => {
  const objects = new Map<string, Buffer>();
  const requests: Array<{ method: string; authorization: string | undefined }> = [];
  let oversized = false;
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? '', authorization: req.headers.authorization });
    const key = (req.url ?? '').split('/').slice(2).join('/');
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(200).end();
      });
      return;
    }
    if (req.method === 'GET') {
      if (oversized) {
        res
          .writeHead(200, {
            'content-type': 'image/png',
            'content-length': String(2 * 1024 * 1024 + 1),
          })
          .end();
      } else {
        res.writeHead(200, { 'content-type': 'image/png' }).end(objects.get(key) ?? png);
      }
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(objects.has(key) ? 200 : 404).end();
      return;
    }
    if (req.method === 'DELETE') {
      if (!objects.has(key)) {
        res.writeHead(404).end();
        return;
      }
      objects.delete(key);
      res.writeHead(204).end();
      return;
    }
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const storage = createS3CompatibleObjectStorage({
    endpoint: `http://127.0.0.1:${address.port}/storage`,
    bucket: 'private-assets',
    region: 'us-east-1',
    accessKeyId: 'test-access',
    secretAccessKey: 'test-secret',
    requestTimeoutMs: 2_000,
  });
  const key = 'organization-logos/workspace-id/logo.png';

  await storage.put({ key, body: png, contentType: 'image/png' });
  assert.equal(await storage.exists(key), true);
  assert.equal(await storage.exists('organization-logos/workspace-id/missing.png'), false);
  assert.deepEqual((await storage.get(key)).body, png);
  await storage.delete(key);
  await storage.delete(key); // Deleting an already absent key is idempotent.
  assert.deepEqual(
    requests.map(({ method }) => method),
    ['PUT', 'HEAD', 'HEAD', 'GET', 'DELETE', 'DELETE'],
  );
  assert.ok(requests.every(({ authorization }) => authorization?.startsWith('AWS4-HMAC-SHA256 ')));
  await assert.rejects(storage.get('../private'));

  oversized = true;
  await assert.rejects(storage.get(key), (error: unknown) => {
    assert.equal((error as StorageErr).statusCode, 502);
    assert.equal((error as StorageErr).code, 'OBJECT_STORAGE_RESPONSE_TOO_LARGE');
    assert.equal((error as StorageErr).message, 'File storage is temporarily unavailable. Please try again or contact support.');
    assert.equal((error as StorageErr).expose, true);
    return true;
  });
});

test('storage failures return stable code and safe message without leaking secrets', async (t) => {
  const secretEndpoint = 'http://127.0.0.1:9/storage-secret';
  const secretBucket = 'secret-bucket';
  const secretAccessKey = 'AKIASECRETACCESS';
  const secretSecret = 'super-secret-key';
  const safeMessage = 'File storage is temporarily unavailable. Please try again or contact support.';

  const missing = createS3CompatibleObjectStorage({
    endpoint: '',
    bucket: '',
    region: 'us-east-1',
    accessKeyId: '',
    secretAccessKey: '',
    requestTimeoutMs: 100,
  });
  await assert.rejects(missing.get('workspace/file.txt'), (error: unknown) => {
    assert.equal((error as StorageErr).statusCode, 503);
    assert.equal((error as StorageErr).code, 'OBJECT_STORAGE_UNAVAILABLE');
    assert.equal((error as StorageErr).message, safeMessage);
    assert.equal((error as StorageErr).expose, true);
    const response = JSON.stringify({ code: (error as StorageErr).code, message: (error as StorageErr).message, details: (error as StorageErr).details });
    for (const secret of [secretEndpoint, secretBucket, secretAccessKey, secretSecret]) {
      assert.equal(response.includes(secret), false);
    }
    return true;
  });

  const unreachable = createS3CompatibleObjectStorage({
    endpoint: 'http://127.0.0.1:9',
    bucket: secretBucket,
    region: 'us-east-1',
    accessKeyId: secretAccessKey,
    secretAccessKey: secretSecret,
    requestTimeoutMs: 500,
  });
  await assert.rejects(unreachable.get('workspace/file.png'), (error: unknown) => {
    assert.equal((error as StorageErr).statusCode, 502);
    assert.equal((error as StorageErr).code, 'OBJECT_STORAGE_REQUEST_FAILED');
    assert.equal((error as StorageErr).message, safeMessage);
    assert.equal((error as StorageErr).expose, true);
    assert.equal((error as StorageErr).cause?.providerStatus, null);
    const response = JSON.stringify({ code: (error as StorageErr).code, message: (error as StorageErr).message, details: (error as StorageErr).details });
    assert.equal(response.includes(secretAccessKey), false);
    assert.equal(response.includes(secretSecret), false);
    return true;
  });

  let mode: '403' | 'bad-type' | 'ok' = 'ok';
  const server = createServer((req, res) => {
    if (mode === '403') {
      res.writeHead(403, { 'content-type': 'application/xml' }).end('<Error><Code>AccessDenied</Code></Error>');
      return;
    }
    if (req.method === 'GET' && mode === 'bad-type') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html>nope</html>');
      return;
    }
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => res.writeHead(200).end());
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png' }).end(png);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const storage = createS3CompatibleObjectStorage({
    endpoint: `http://127.0.0.1:${address.port}/storage`,
    bucket: secretBucket,
    region: 'us-east-1',
    accessKeyId: secretAccessKey,
    secretAccessKey: secretSecret,
    requestTimeoutMs: 2_000,
  });

  mode = '403';
  await assert.rejects(storage.get('workspace/file.png'), (error: unknown) => {
    assert.equal((error as StorageErr).statusCode, 502);
    assert.equal((error as StorageErr).code, 'OBJECT_STORAGE_REQUEST_FAILED');
    assert.equal((error as StorageErr).message, safeMessage);
    assert.equal((error as StorageErr).expose, true);
    assert.equal((error as StorageErr).cause?.providerStatus, 403);
    const response = JSON.stringify({ code: (error as StorageErr).code, message: (error as StorageErr).message, details: (error as StorageErr).details });
    for (const secret of [secretBucket, secretAccessKey, secretSecret, 'AccessDenied']) {
      assert.equal(response.includes(secret), false);
    }
    return true;
  });

  mode = '403';
  await assert.rejects(storage.put({ key: 'workspace/file.png', body: png, contentType: 'image/png' }), (error: unknown) => {
    assert.equal((error as StorageErr).statusCode, 502);
    assert.equal((error as StorageErr).code, 'OBJECT_STORAGE_REQUEST_FAILED');
    assert.equal((error as StorageErr).message, safeMessage);
    assert.equal((error as StorageErr).expose, true);
    assert.equal((error as StorageErr).cause?.providerStatus, 403);
    return true;
  });

  mode = 'bad-type';
  await assert.rejects(storage.get('workspace/file.png', {
    allowAnyContentType: false,
    allowedContentTypes: ['image/png'],
  }), (error: unknown) => {
    assert.equal((error as StorageErr).statusCode, 502);
    assert.equal((error as StorageErr).code, 'OBJECT_STORAGE_CONTENT_TYPE_INVALID');
    assert.equal((error as StorageErr).message, safeMessage);
    assert.equal((error as StorageErr).expose, true);
    assert.equal((error as StorageErr).cause?.providerStatus, 200);
    return true;
  });

  await assert.rejects(storage.get('workspace/file.png', {
    allowAnyContentType: false,
    allowedContentTypes: ['image/png'],
    invalidContentTypeCode: 'FILE_VERSION_CONTENT_TYPE_INVALID',
  }), (error: unknown) => {
    assert.equal((error as StorageErr).statusCode, 502);
    assert.equal((error as StorageErr).code, 'FILE_VERSION_CONTENT_TYPE_INVALID');
    assert.equal((error as StorageErr).message, safeMessage);
    assert.equal((error as StorageErr).expose, true);
    return true;
  });

  await assert.rejects(storage.get('workspace/file.png', {
    maxReadBytes: 1,
    tooLargeCode: 'FILE_VERSION_TOO_LARGE',
  }), (error: unknown) => {
    assert.equal((error as StorageErr).statusCode, 502);
    assert.equal((error as StorageErr).code, 'FILE_VERSION_TOO_LARGE');
    assert.equal((error as StorageErr).message, safeMessage);
    assert.equal((error as StorageErr).expose, true);
    return true;
  });
});

test('error handler logs provider status and redacted cause for masked storage failures', async () => {
  const { createErrorHandler } = await import('../src/middleware/error-handler');
  const { AppError } = await import('../src/utils/errors');
  const logs: Array<{ msg: string; ctx: Record<string, unknown> }> = [];
  const logger = { error: (msg: string, ctx: unknown) => logs.push({ msg, ctx: ctx as Record<string, unknown> }), warn: (msg: string, ctx: unknown) => logs.push({ msg, ctx: ctx as Record<string, unknown> }) };
  const handler = createErrorHandler(logger as never, { isProduction: true } as never);

  const err = new AppError(502, 'OBJECT_STORAGE_REQUEST_FAILED', 'File storage is temporarily unavailable. Please try again or contact support.', {
    expose: true,
    cause: { reason: 'provider_rejected', providerStatus: 403 },
  });

  let status = 0;
  let body: unknown;
  const req = { requestId: 'req-123', method: 'GET', originalUrl: '/api/v1/workspaces/w1/files/f1' } as never;
  const res = {
    headersSent: false,
    status(code: number) { status = code; return this; },
    json(payload: unknown) { body = payload; return this; },
  } as never;

  handler(err, req, res, () => {});

  assert.equal(status, 502);
  assert.equal(body.success, false);
  assert.equal(body.error.code, 'OBJECT_STORAGE_REQUEST_FAILED');
  assert.equal(body.error.message, 'File storage is temporarily unavailable. Please try again or contact support.');
  assert.equal(body.error.requestId, 'req-123');
  const responseText = JSON.stringify(body);
  assert.equal(responseText.includes('secret-bucket-name'), false);

  assert.equal(logs.length, 1);
  assert.equal(logs[0].msg, 'request_error');
  assert.equal(logs[0].ctx.requestId, 'req-123');
  assert.equal(logs[0].ctx.code, 'OBJECT_STORAGE_REQUEST_FAILED');
  assert.equal(logs[0].ctx.error.cause.providerStatus, 403);
  assert.equal(logs[0].ctx.error.cause.reason, 'provider_rejected');
});
