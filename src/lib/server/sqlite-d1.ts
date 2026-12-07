/**
 * Test helper: an in-memory SQLite database with the repository's
 * migrations applied, behind a minimal D1 shim (prepare().bind().first/run/all + batch).
 * Used only by tests; not imported by application code.
 */
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface MockPreparedStatement {
	bind: (...p: unknown[]) => MockPreparedStatement;
	first: <T = unknown>() => Promise<T | null>;
	run: () => Promise<{ success: true; meta: { changes: number } }>;
	all: <T = unknown>() => Promise<{ results: T[] }>;
	_exec: () => { results: unknown[]; success: true; meta: { changes: number } };
}

function d1(sqlite: DatabaseSync): D1Database {
	const prepare = (sql: string): MockPreparedStatement => {
		let params: unknown[] = [];
		const stmt: MockPreparedStatement = {
			bind: (...p: unknown[]) => {
				params = p;
				return stmt;
			},
			first: async <T = unknown>() => (sqlite.prepare(sql).get(...(params as never[])) as T) ?? null,
			run: async () => {
				const r = sqlite.prepare(sql).run(...(params as never[]));
				return { success: true as const, meta: { changes: Number(r.changes) } };
			},
			all: async <T = unknown>() => ({ results: sqlite.prepare(sql).all(...(params as never[])) as T[] }),
			_exec: () => {
				const prepared = sqlite.prepare(sql);
				if (prepared.columns().length > 0) {
					const results = prepared.all(...(params as never[]));
					return { results, success: true as const, meta: { changes: results.length } };
				}
				const r = prepared.run(...(params as never[]));
				return { results: [], success: true as const, meta: { changes: Number(r.changes) } };
			}
		};
		return stmt;
	};
	const batch = async (stmts: MockPreparedStatement[]) => {
		sqlite.exec('BEGIN IMMEDIATE');
		try {
			const out = stmts.map((s) => s._exec());
			sqlite.exec('COMMIT');
			return out;
		} catch (e) {
			sqlite.exec('ROLLBACK');
			throw e;
		}
	};
	return { prepare, batch } as unknown as D1Database;
}

export function migratedDb(): { sqlite: DatabaseSync; db: D1Database } {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec('PRAGMA foreign_keys = ON;');
	// Keep SQLite's database-side unixepoch('subsec') synchronized with Vitest's clock (Date.now()).
	sqlite.function('unixepoch', (arg: unknown) =>
		arg === 'subsec' ? Date.now() / 1000 : Math.floor(Date.now() / 1000)
	);
	const dir = join(process.cwd(), 'migrations');
	for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
		sqlite.exec(readFileSync(join(dir, f), 'utf8'));
	}
	return { sqlite, db: d1(sqlite) };
}
