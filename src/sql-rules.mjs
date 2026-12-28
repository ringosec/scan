// secure-coding/no-sql-injection stays quiet in a file that imports a database driver: it leaves that file to the
// driver's own rule. These are those rules, one per driver. The plugins' other rules stay off.
import drizzle from 'eslint-plugin-drizzle-security';
import knex from 'eslint-plugin-knex-security';
import mysql from 'eslint-plugin-mysql-security';
import postgresql from 'eslint-plugin-postgresql-security';
import prisma from 'eslint-plugin-prisma-security';
import sequelize from 'eslint-plugin-sequelize-security';
import sqlite from 'eslint-plugin-sqlite-security';
import typeorm from 'eslint-plugin-typeorm-security';

// The query builders come first: a file can import one next to the driver it runs on, and its advice fits the call.
const plugins = {
  'prisma-security': prisma, 'drizzle-security': drizzle, 'typeorm-security': typeorm, 'sequelize-security': sequelize, 'knex-security': knex,
  'mysql-security': mysql, 'sqlite-security': sqlite, 'postgresql-security': postgresql,
};
export const SQL_RULES = Object.keys(plugins).map((name) => `${name}/no-unsafe-query`);
export const sqlConfig = { plugins, rules: Object.fromEntries(SQL_RULES.map((rule) => [rule, 'error'])) };

// This one message has no CWE number, so it could not be merged with another rule's finding or shown like the rest.
// ponytail: delete once eslint-plugin-postgresql-security puts the number in both of its messages.
const { messages } = postgresql.rules['no-unsafe-query'].meta;
if (!messages.unsafeTemplateLiteral.includes('CWE-')) messages.unsafeTemplateLiteral = messages.noUnsafeQuery;
