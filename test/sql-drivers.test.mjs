// A query built from a request is found in a file that imports the database driver, once, and a bound value is not.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan } from '../src/engine.mjs';

const ID = '${req.params.id}';
const query = (method, bound) => [
  `db.${method}('SELECT * FROM users WHERE id = ' + req.params.id)`, `db.${method}(\`SELECT * FROM users WHERE id = ${ID}\`)`, `db.${method}(${bound})`,
];
const raw = (call) => [`${call}Unsafe('SELECT * FROM users WHERE id = ' + req.params.id)`, `${call}Unsafe(\`SELECT * FROM users WHERE id = ${ID}\`)`, `${call}\`SELECT * FROM users WHERE id = ${ID}\``];
const ASK = "'SELECT * FROM users WHERE id = ?', ";
// driver: [the plugin that reports it, how the file gets `db`, [joined with +, a template, the value bound]]
const DRIVERS = {
  pg: ['postgresql', "import { Pool } from 'pg';\nconst db = new Pool();", query('query', "'SELECT * FROM users WHERE id = $1', [req.params.id]")],
  postgres: ['postgresql', "import postgres from 'postgres';\nconst db = postgres();", [...query('unsafe', '').slice(0, 2), `db\`SELECT * FROM users WHERE id = ${ID}\``]],
  mysql: ['mysql', "import mysql from 'mysql';\nconst db = mysql.createConnection({});", query('query', `${ASK}[req.params.id]`)],
  mysql2: ['mysql', "import mysql from 'mysql2/promise';\nconst db = mysql.createPool({});", query('execute', `${ASK}[req.params.id]`)],
  sqlite3: ['sqlite', "import sqlite3 from 'sqlite3';\nconst db = new sqlite3.Database('a.db');", query('all', `${ASK}[req.params.id]`)],
  'better-sqlite3': ['sqlite', "import Database from 'better-sqlite3';\nconst db = new Database('a.db');", query('prepare', "'SELECT * FROM users WHERE id = ?'")],
  sequelize: ['sequelize', "import { Sequelize } from 'sequelize';\nconst db = new Sequelize('a');", query('query', `${ASK}{ replacements: [req.params.id] }`)],
  typeorm: ['typeorm', "import { DataSource } from 'typeorm';\nconst db = new DataSource({});", query('query', "'SELECT * FROM users WHERE id = $1', [req.params.id]")],
  knex: ['knex', "import knex from 'knex';\nconst db = knex({});", query('raw', `${ASK}[req.params.id]`)],
  'drizzle-orm': ['drizzle', "import { drizzle } from 'drizzle-orm/node-postgres';\nimport { sql } from 'drizzle-orm';\nconst db = drizzle('a');",
    ["db.execute(sql.raw('SELECT * FROM users WHERE id = ' + req.params.id))", `db.execute(sql.raw(\`SELECT * FROM users WHERE id = ${ID}\`))`, `db.execute(sql\`SELECT * FROM users WHERE id = ${ID}\`)`]],
  '@prisma/client': ['prisma', "import { PrismaClient } from '@prisma/client';\nconst db = new PrismaClient();", raw('db.$queryRaw')],
};

/** What the scan finds in one file, SQL findings only. */
async function sql(source) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sql-drivers-')));
  try {
    writeFileSync(join(dir, 'a.js'), source);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const r = await scan(dir);
    assert.equal(r.parseErrors, 0, source);
    return r.findings.filter((f) => f.message.includes('SQL'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const handler = (head, call) => `${head}\nexport const find = (req) => ${call};\n`;

for (const [driver, [plugin, head, [joined, template, bound]]] of Object.entries(DRIVERS)) {
  test(`${driver}: a query built from a request is one finding, a bound value is none`, async () => {
    for (const call of [joined, template]) {
      const found = await sql(handler(head, call));
      assert.deepEqual(found.map((f) => f.rule), [`${plugin}-security/no-unsafe-query`], call);
      assert.match(found[0].message, /^Unsafe SQL query [^|]+\n\s*Fix: [^|]+ \| CWE-89 \| https:\S+$/);
    }
    assert.deepEqual(await sql(handler(head, bound)), [], bound);
  });
}

test('a file that imports a query builder and its driver gets one finding, with the advice for the builder', async () => {
  const [, head, [joined, template]] = DRIVERS.typeorm;
  for (const call of [joined, template]) {
    assert.deepEqual((await sql(handler(`import pg from 'pg';\n${head}`, call))).map((f) => f.rule), ['typeorm-security/no-unsafe-query'], call);
  }
});

test('a query in an MCP tool is one finding, from the MCP rule', async () => {
  const found = await sql(`import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Pool } from 'pg';
import { z } from 'zod';
const db = new Pool();
const server = new McpServer({ name: 'demo', version: '1.0.0' });
server.registerTool('user', { inputSchema: { id: z.string() } }, async ({ id }) => {
  const r = await db.query(\`SELECT * FROM users WHERE id = \${id}\`);
  return { content: [{ type: 'text', text: r.rows[0].name }] };
});
`);
  assert.deepEqual(found.map((f) => f.rule), ['mcp-sdk-security/no-sql-injection-in-tool']);
});
