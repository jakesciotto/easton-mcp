import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createAppFromEnv } from '../bootstrap.js'
import { authConfigFromEnv, directoryConfigFromEnv } from './config.js'

const env = {
  MCP_PUBLIC_URL: 'https://mcp.eastontc.com/',
  MCP_ALLOWED_REDIRECTS: 'https://claude.ai/api/mcp/auth_callback, http://localhost/callback',
  MCP_CIMD_HOSTS: 'claude.ai',
  MCP_ADMIN_GROUP: 'admins@eastontc.com',
}

describe('the auth config reads the environment and names a missing variable', () => {
  it('derives the resource and issuer from the public url', () => {
    const config = authConfigFromEnv(env)
    expect(config.publicUrl).toBe('https://mcp.eastontc.com')
    expect(config.resourceUrl).toBe('https://mcp.eastontc.com/mcp')
    expect(config.allowedRedirects).toHaveLength(2)
  })

  it('names the missing variable', () => {
    expect(() => authConfigFromEnv({ ...env, MCP_ADMIN_GROUP: undefined })).toThrow('MCP_ADMIN_GROUP')
  })

  it('refuses http outside loopback and test', () => {
    expect(() => authConfigFromEnv({ ...env, MCP_PUBLIC_URL: 'http://mcp.eastontc.com' })).toThrow('https')
  })
})

const pem = (type: 'ed25519' | 'rsa') =>
  (type === 'rsa'
    ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    : generateKeyPairSync('ed25519').privateKey
  ).export({ type: 'pkcs8', format: 'pem' }) as string

const directory = {
  GOOGLE_SERVICE_ACCOUNT_EMAIL: 'mcp@easton-mcp.iam.gserviceaccount.com',
  GOOGLE_PRIVATE_KEY: pem('rsa'),
  GOOGLE_WORKSPACE_ADMIN_EMAIL: 'admin@eastontc.com',
}

const boot = {
  ...env,
  MCP_JWT_SIGNING_KEY: pem('ed25519'),
  MCP_SUPABASE_URL: 'https://state.supabase.test',
  MCP_SUPABASE_SERVICE_ROLE_KEY: 'state-project-key',
  GOOGLE_OAUTH_CLIENT_ID: 'login-client',
  GOOGLE_OAUTH_CLIENT_SECRET: 'login-secret',
}

describe('outside local development the server refuses to boot without the Google directory, and a loopback server boots without it', () => {
  it('holds', async () => {
    expect(directoryConfigFromEnv({ ...env, ...directory })).toEqual({
      account: {
        serviceAccountEmail: directory.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        privateKey: directory.GOOGLE_PRIVATE_KEY.trim(),
      },
      adminEmail: directory.GOOGLE_WORKSPACE_ADMIN_EMAIL,
    })
    for (const name of Object.keys(directory)) {
      expect(() => directoryConfigFromEnv({ ...env, ...directory, [name]: ' ' }), name).toThrow(
        `missing environment variable ${name}:`,
      )
      expect(() => createAppFromEnv({ ...boot, ...directory, [name]: undefined }), name).toThrow(name)
    }
    expect(() => directoryConfigFromEnv(env)).toThrow(
      'missing environment variable GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY, GOOGLE_WORKSPACE_ADMIN_EMAIL:',
    )

    const live = await createAppFromEnv({ ...boot, ...directory }).request('/health')
    expect(((await live.json()) as { adapters: string[] }).adapters).toEqual(['core', 'docs'])

    for (const local of ['http://localhost:8787', 'http://127.0.0.1:8787']) {
      expect(directoryConfigFromEnv({ ...env, MCP_PUBLIC_URL: local })).toBeNull()
      const res = await createAppFromEnv({ ...boot, MCP_PUBLIC_URL: local }).request('/health')
      expect(res.status).toBe(200)
    }
    expect(directoryConfigFromEnv({ ...env, NODE_ENV: 'test' })).toBeNull()
  })
})
