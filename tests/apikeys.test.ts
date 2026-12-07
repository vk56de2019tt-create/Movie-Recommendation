import assert from 'node:assert/strict';
import test from 'node:test';
import type {D1Database, KVNamespace} from '@cloudflare/workers-types';
import app from '../src/worker/index.ts';
import type {WorkerEnv} from '../src/worker/env.ts';
import {
  decryptWorkspaceSecret,
  encryptWorkspaceSecret,
  resolveEnvForWorkspace,
  upsertWorkspaceProviderSecret,
  validateSearxngUrl,
  WorkspaceSecretsConfigError,
  WorkspaceSecretsDecryptionError,
  WorkspaceSecretsValidationError,
} from '../src/worker/workspaceSecrets.ts';

function makeTestMasterKeyBase64(fillByte = 0x42): string {
  const bytes = new Uint8Array(32).fill(fillByte);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

interface StoredSecretRow {
  id: string;
  workspace_id: string;
  provider: string;
  encrypted_value: string;
  iv: string;
  key_version: number;
  last_four: string;
  last_tested_at: string | null;
  last_test_status: string | null;
  last_test_detail: string | null;
  created_at: string;
  updated_at: string;
}

function createInMemoryAppDb(): {
  db: D1Database;
  workspaces: Map<string, {id: string; token_hash: string; user_id: string | null; label: string; created_at: string; last_seen_at: string}>;
  secrets: StoredSecretRow[];
} {
  const workspaces = new Map<
    string,
    {id: string; token_hash: string; user_id: string | null; label: string; created_at: string; last_seen_at: string}
  >();
  const secrets: StoredSecretRow[] = [];

  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const normalized = sql.replace(/\s+/g, ' ').trim();
    const stmt = {
      bind(...b: unknown[]) {
        args = b;
        return stmt;
      },
      async first<T>() {
        if (/SELECT 1 FROM workspaces LIMIT 1/i.test(normalized)) {
          return {1: 1} as T;
        }
        if (/SELECT id, token_hash, user_id, label FROM workspaces WHERE id = \?/i.test(normalized)) {
          const ws = workspaces.get(String(args[0]));
          return (ws ? {id: ws.id, token_hash: ws.token_hash, user_id: ws.user_id, label: ws.label} : null) as T | null;
        }
        return null as T | null;
      },
      async all<T>() {
        if (/PRAGMA table_info\(research_candidates\)/i.test(normalized)) {
          return {
            results: [
              'genres_json',
              'moods_json',
              'themes_json',
              'format',
              'catalog_verified',
              'constraints_verified',
              'verification_status',
              'unverified_constraints_json',
            ].map((name) => ({name})) as T[],
            success: true,
            meta: {},
          };
        }
        if (/FROM workspace_provider_secrets WHERE workspace_id = \?/i.test(normalized)) {
          const wsId = String(args[0]);
          const matched = secrets.filter((s) => s.workspace_id === wsId);
          return {results: matched as T[], success: true, meta: {}};
        }
        return {results: [] as T[], success: true, meta: {}};
      },
      async run() {
        if (/INSERT INTO workspaces/i.test(normalized)) {
          const [id, token_hash, label, created_at, last_seen_at] = args as string[];
          workspaces.set(id, {id, token_hash, user_id: null, label, created_at, last_seen_at});
        } else if (/INSERT INTO workspace_provider_secrets/i.test(normalized)) {
          const [id, workspace_id, provider, encrypted_value, iv, key_version, last_four, created_at, updated_at] =
            args as [string, string, string, string, string, number, string, string, string];
          const idx = secrets.findIndex((s) => s.workspace_id === workspace_id && s.provider === provider);
          const row: StoredSecretRow = {
            id,
            workspace_id,
            provider,
            encrypted_value,
            iv,
            key_version,
            last_four,
            last_tested_at: null,
            last_test_status: null,
            last_test_detail: null,
            created_at,
            updated_at,
          };
          if (idx >= 0) {
            secrets[idx] = row;
          } else {
            secrets.push(row);
          }
        } else if (/DELETE FROM workspace_provider_secrets WHERE workspace_id = \? AND provider = \?/i.test(normalized)) {
          const [workspace_id, provider] = args as [string, string];
          for (let i = secrets.length - 1; i >= 0; i -= 1) {
            if (secrets[i].workspace_id === workspace_id && secrets[i].provider === provider) {
              secrets.splice(i, 1);
            }
          }
        } else if (/UPDATE workspace_provider_secrets/i.test(normalized)) {
          const [last_tested_at, last_test_status, last_test_detail, workspace_id, provider] = args as [
            string,
            string,
            string,
            string,
            string,
          ];
          const row = secrets.find((s) => s.workspace_id === workspace_id && s.provider === provider);
          if (row) {
            row.last_tested_at = last_tested_at;
            row.last_test_status = last_test_status;
            row.last_test_detail = last_test_detail;
          }
        }
        return {success: true, meta: {}};
      },
      async raw() {
        return [];
      },
    };
    return stmt;
  };

  const db = {
    prepare,
    async batch() {
      return [];
    },
    async exec() {
      return {count: 0, duration: 0};
    },
  } as unknown as D1Database;

  return {db, workspaces, secrets};
}

test('AES-256-GCM workspace secret encryption uses unique nonces and enforces AAD binding', async () => {
  const masterKey = new Uint8Array(32).fill(0x2a);
  const first = await encryptWorkspaceSecret(masterKey, {
    workspaceId: 'ws-alpha',
    provider: 'serper',
    plaintext: 'secret-token-1234',
  });
  const second = await encryptWorkspaceSecret(masterKey, {
    workspaceId: 'ws-alpha',
    provider: 'serper',
    plaintext: 'secret-token-1234',
  });

  assert.notEqual(first.iv, second.iv, 'each encryption must generate a fresh random nonce');
  assert.notEqual(first.encryptedValue, second.encryptedValue);
  assert.equal(first.lastFour, '••••1234');

  const decrypted = await decryptWorkspaceSecret(masterKey, {
    workspaceId: 'ws-alpha',
    provider: 'serper',
    encryptedValue: first.encryptedValue,
    iv: first.iv,
  });
  assert.equal(decrypted, 'secret-token-1234');

  // Cross-workspace or cross-provider ciphertext swapping must fail authentication
  await assert.rejects(
    () =>
      decryptWorkspaceSecret(masterKey, {
        workspaceId: 'ws-beta',
        provider: 'serper',
        encryptedValue: first.encryptedValue,
        iv: first.iv,
      }),
    WorkspaceSecretsDecryptionError,
  );
  await assert.rejects(
    () =>
      decryptWorkspaceSecret(masterKey, {
        workspaceId: 'ws-alpha',
        provider: 'tavily',
        encryptedValue: first.encryptedValue,
        iv: first.iv,
      }),
    WorkspaceSecretsDecryptionError,
  );
});

test('workspace secrets fail closed when WORKSPACE_SECRETS_ENCRYPTION_KEY is missing or malformed', async () => {
  const {db} = createInMemoryAppDb();
  const prevKey = process.env.WORKSPACE_SECRETS_ENCRYPTION_KEY;
  delete process.env.WORKSPACE_SECRETS_ENCRYPTION_KEY;

  try {
    const envNoKey: WorkerEnv = {DB: db};
    await assert.rejects(
      () => upsertWorkspaceProviderSecret(envNoKey, db, 'ws-1', 'serper', 'serper-secret-abcdef'),
      WorkspaceSecretsConfigError,
    );

    const envShortKey: WorkerEnv = {DB: db, WORKSPACE_SECRETS_ENCRYPTION_KEY: btoa('too-short')};
    await assert.rejects(
      () => upsertWorkspaceProviderSecret(envShortKey, db, 'ws-1', 'serper', 'serper-secret-abcdef'),
      WorkspaceSecretsConfigError,
    );

    // Keyless zero-row workspace resolves cleanly without needing an encryption key
    const keylessResolved = await resolveEnvForWorkspace(envNoKey, db, 'ws-empty');
    assert.equal(keylessResolved.sourceByProvider.serper, 'unset');

    // Once a row exists, missing encryption key fails closed during decryption
    const validKey = makeTestMasterKeyBase64(0x71);
    await upsertWorkspaceProviderSecret(
      {DB: db, WORKSPACE_SECRETS_ENCRYPTION_KEY: validKey},
      db,
      'ws-1',
      'serper',
      'serper-secret-abcdef',
    );
    await assert.rejects(
      () => resolveEnvForWorkspace(envNoKey, db, 'ws-1'),
      WorkspaceSecretsConfigError,
    );
  } finally {
    if (prevKey !== undefined) {
      process.env.WORKSPACE_SECRETS_ENCRYPTION_KEY = prevKey;
    }
  }
});

test('validateSearxngUrl blocks SSRF loopback, private network, metadata, and non-HTTPS URLs', () => {
  const disallowed = [
    'http://search.example.org',
    'https://localhost:8080',
    'https://127.0.0.1/search',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/search',
    'https://172.16.10.4/search',
    'https://192.168.1.25/search',
    'https://[::1]/search',
    'https://[fe80::1]/search',
    'https://user:pass@search.example.org',
    'https://metadata.google.internal/computeMetadata/v1/',
  ];
  for (const url of disallowed) {
    assert.throws(
      () => validateSearxngUrl(url),
      WorkspaceSecretsValidationError,
      `expected SSRF validation to reject ${url}`,
    );
  }

  assert.equal(validateSearxngUrl('https://searx.example.org///'), 'https://searx.example.org');
});

test('resolveEnvForWorkspace isolates workspace secrets per request without mutating base env', async () => {
  const {db} = createInMemoryAppDb();
  const baseEnv: WorkerEnv = {
    DB: db,
    WORKSPACE_SECRETS_ENCRYPTION_KEY: makeTestMasterKeyBase64(0x33),
    SERPER_API_KEY: 'env-serper-default-1234',
  };

  await upsertWorkspaceProviderSecret(baseEnv, db, 'ws-a', 'serper', 'ws-a-serper-secret-9999');

  const resolvedA = await resolveEnvForWorkspace(baseEnv, db, 'ws-a');
  const resolvedB = await resolveEnvForWorkspace(baseEnv, db, 'ws-b');

  assert.equal(resolvedA.env.SERPER_API_KEY, 'ws-a-serper-secret-9999');
  assert.equal(resolvedA.sourceByProvider.serper, 'workspace');

  assert.equal(resolvedB.env.SERPER_API_KEY, 'env-serper-default-1234');
  assert.equal(resolvedB.sourceByProvider.serper, 'environment');

  assert.equal(baseEnv.SERPER_API_KEY, 'env-serper-default-1234');
});

test('HTTP /api/keys routes enforce auth, CSRF, masking, no-store, SSRF checks, and keep keyless discovery working', async () => {
  const {db, secrets} = createInMemoryAppDb();
  const env: WorkerEnv = {
    DB: db,
    CACHE_KV: undefined as unknown as KVNamespace,
    WORKSPACE_SECRETS_ENCRYPTION_KEY: makeTestMasterKeyBase64(0x55),
  };

  // Unauthenticated access rejected
  const unauthRes = await app.fetch(new Request('http://localhost/api/keys'), env);
  assert.equal(unauthRes.status, 401);

  // Initialize workspace
  const initRes = await app.fetch(new Request('http://localhost/api/workspace/init', {method: 'POST'}), env);
  assert.equal(initRes.status, 200);
  const initJson = (await initRes.json()) as {recoveryKey: string};
  const cred = initJson.recoveryKey;
  assert.ok(cred.includes('.'));

  // Initial GET /api/keys shows keyless built-in sources active and all providers optional/unset
  const listRes = await app.fetch(
    new Request('http://localhost/api/keys', {headers: {'X-Reelmark-Credential': cred}}),
    env,
  );
  assert.equal(listRes.status, 200);
  assert.equal(listRes.headers.get('Cache-Control'), 'no-store');
  const listJson = (await listRes.json()) as {
    encryptionConfigured: boolean;
    keylessSourcesActive: string[];
    providers: Array<{provider: string; optional: boolean; configured: boolean; source: string}>;
  };
  assert.equal(listJson.encryptionConfigured, true);
  assert.ok(listJson.keylessSourcesActive.includes('Wikipedia'));
  assert.ok(listJson.keylessSourcesActive.includes('DuckDuckGo Web'));
  assert.ok(listJson.providers.every((p) => p.optional === true));

  // Cross-origin cookie-style mutation without custom header or matching Origin rejected (403)
  const csrfRes = await app.fetch(
    new Request('http://localhost/api/keys/serper', {
      method: 'PUT',
      headers: {
        Cookie: `reelmark_ws=${encodeURIComponent(cred)}`,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({value: 'serper-live-secret-abcd'}),
    }),
    env,
  );
  assert.equal(csrfRes.status, 403);

  // Valid PUT /api/keys/serper stores ciphertext and returns masked preview only
  const rawSecret = 'serper-live-secret-abcd';
  const putRes = await app.fetch(
    new Request('http://localhost/api/keys/serper', {
      method: 'PUT',
      headers: {
        'X-Reelmark-Credential': cred,
        'X-Requested-With': 'fetch',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({value: rawSecret}),
    }),
    env,
  );
  assert.equal(putRes.status, 200);
  assert.equal(putRes.headers.get('Cache-Control'), 'no-store');
  const putText = await putRes.text();
  assert.ok(!putText.includes(rawSecret), 'PUT response must never echo raw API key');
  const putJson = JSON.parse(putText) as {provider: {maskedPreview: string; source: string; configured: boolean}};
  assert.equal(putJson.provider.source, 'workspace');
  assert.equal(putJson.provider.configured, true);
  assert.equal(putJson.provider.maskedPreview, '••••abcd');
  assert.equal(secrets.length, 1);
  assert.notEqual(secrets[0].encrypted_value, rawSecret);

  // GET /api/keys never exposes plaintext or ciphertext
  const afterGetRes = await app.fetch(
    new Request('http://localhost/api/keys', {headers: {'X-Reelmark-Credential': cred}}),
    env,
  );
  const afterGetText = await afterGetRes.text();
  assert.ok(!afterGetText.includes(rawSecret));
  assert.ok(!afterGetText.includes(secrets[0].encrypted_value));

  // SSRF test check rejected with HTTP 400
  const ssrfTestRes = await app.fetch(
    new Request('http://localhost/api/keys/searxng/test', {
      method: 'POST',
      headers: {
        'X-Reelmark-Credential': cred,
        'X-Requested-With': 'fetch',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({value: 'https://169.254.169.254/latest'}),
    }),
    env,
  );
  assert.equal(ssrfTestRes.status, 400);

  // DELETE /api/keys/serper removes stored secret
  const delRes = await app.fetch(
    new Request('http://localhost/api/keys/serper', {
      method: 'DELETE',
      headers: {
        'X-Reelmark-Credential': cred,
        'X-Requested-With': 'fetch',
      },
    }),
    env,
  );
  assert.equal(delRes.status, 200);
  assert.equal(secrets.length, 0);
});
