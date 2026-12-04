import {betterAuth} from 'better-auth';
import {drizzleAdapter} from 'better-auth/adapters/drizzle';
import {drizzle} from 'drizzle-orm/d1';
import {integer, sqliteTable, text} from 'drizzle-orm/sqlite-core';
import {resolveRuntimeConfig} from './config';
import type {WorkerEnv} from './env';

export const user = sqliteTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('emailVerified', {mode: 'boolean'}).notNull().default(false),
  image: text('image'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
});

export const session = sqliteTable('session', {
  id: text('id').primaryKey(),
  expiresAt: text('expiresAt').notNull(),
  token: text('token').notNull().unique(),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
  ipAddress: text('ipAddress'),
  userAgent: text('userAgent'),
  userId: text('userId')
    .notNull()
    .references(() => user.id, {onDelete: 'cascade'}),
});

export const account = sqliteTable('account', {
  id: text('id').primaryKey(),
  accountId: text('accountId').notNull(),
  providerId: text('providerId').notNull(),
  userId: text('userId')
    .notNull()
    .references(() => user.id, {onDelete: 'cascade'}),
  accessToken: text('accessToken'),
  refreshToken: text('refreshToken'),
  idToken: text('idToken'),
  accessTokenExpiresAt: text('accessTokenExpiresAt'),
  refreshTokenExpiresAt: text('refreshTokenExpiresAt'),
  scope: text('scope'),
  password: text('password'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
});

export const verification = sqliteTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: text('expiresAt').notNull(),
  createdAt: text('createdAt'),
  updatedAt: text('updatedAt'),
});

export function isAuthConfigured(env: WorkerEnv): boolean {
  return resolveRuntimeConfig(env).betterAuth.configured;
}

export function createAuth(env: WorkerEnv, requestUrl?: string) {
  const cfg = resolveRuntimeConfig(env);
  if (!cfg.betterAuth.configured) {
    return null;
  }
  const db = drizzle(env.DB, {
    schema: {user, session, account, verification},
  });
  let baseURL = cfg.betterAuth.baseUrl;
  if (!baseURL && requestUrl) {
    try {
      baseURL = new URL(requestUrl).origin;
    } catch {
      baseURL = 'http://localhost:3000';
    }
  }
  return betterAuth({
    database: drizzleAdapter(db, {
      provider: 'sqlite',
      usePlural: false,
      schema: {user, session, account, verification},
    }),
    secret: cfg.betterAuth.secret,
    baseURL: baseURL || 'http://localhost:3000',
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: ['cf-connecting-ip'],
      },
    },
  });
}
