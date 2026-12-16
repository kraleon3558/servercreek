import { env, createExecutionContext, waitOnExecutionContext, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import worker from '../src';

const API = 'http://example.com/api/v1/coddle';
const PROD_ORIGIN = 'https://kraleon3558.github.io';

// Tests run against an empty in-memory D1. Mirror schema.sql here
// (D1's exec() can't handle multi-line statements, so use prepare()).
beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare(
			`CREATE TABLE IF NOT EXISTS counters (
				name  TEXT PRIMARY KEY,
				value INTEGER NOT NULL DEFAULT 0
			)`
		),
		env.DB.prepare(`INSERT OR IGNORE INTO counters (name, value) VALUES ('coddles', 0)`),
	]);
});

function post(body, origin = PROD_ORIGIN) {
	const headers = origin === null ? {} : { Origin: origin };
	return SELF.fetch(API, { method: 'POST', headers, body });
}

async function readTotal() {
	const res = await post(JSON.stringify({ coddles: 0 }));
	return (await res.json()).coddles;
}

// Calls the worker directly so the test can choose env.ALLOW_LOCALHOST.
async function fetchWithEnv(request, overrides) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(request, { ...env, ...overrides }, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

describe('POST /api/v1/coddle', () => {
	it('reads the total without writing when coddles is 0', async () => {
		const res = await post(JSON.stringify({ coddles: 0 }));
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toBe('application/json');
		expect(await res.json()).toEqual({ coddles: 0 });
	});

	it('adds the posted coddles and returns the new total', async () => {
		const before = await readTotal();
		const res = await post(JSON.stringify({ coddles: 5 }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ coddles: before + 5 });
		expect(await readTotal()).toBe(before + 5);
	});

	it('caps one request at 300 and floors fractions', async () => {
		const before = await readTotal();
		await post(JSON.stringify({ coddles: 99999 }));
		expect(await readTotal()).toBe(before + 300);
		await post(JSON.stringify({ coddles: 2.9 }));
		expect(await readTotal()).toBe(before + 302);
	});

	it('treats negative, missing and non-numeric values as a read', async () => {
		const before = await readTotal();
		for (const body of [{ coddles: -10 }, {}, { coddles: 'lots' }, null]) {
			const res = await post(JSON.stringify(body));
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ coddles: before });
		}
	});

	it('rejects invalid JSON with 400', async () => {
		const res = await post('nope');
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
	});
});

describe('origin gate and CORS', () => {
	it('allows the GitHub Pages origin and echoes it back', async () => {
		const res = await post(JSON.stringify({ coddles: 0 }));
		expect(res.status).toBe(200);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe(PROD_ORIGIN);
		expect(res.headers.get('Vary')).toBe('Origin');
	});

	it.each([
		['missing', null],
		['file:// pages (null)', 'null'],
		['an unknown site', 'https://evil.example'],
		['the unowned supercreek.moe domain', 'https://supercreek.moe'],
		['github.io with a path-like suffix', 'https://kraleon3558.github.io.evil.example'],
	])('returns 403 for %s origin', async (_label, origin) => {
		const res = await post(JSON.stringify({ coddles: 1 }), origin);
		expect(res.status).toBe(403);
	});

	it('allows localhost only when ALLOW_LOCALHOST is "true"', async () => {
		const make = () =>
			new Request(API, {
				method: 'POST',
				headers: { Origin: 'http://localhost:3000' },
				body: JSON.stringify({ coddles: 0 }),
			});
		expect((await fetchWithEnv(make(), { ALLOW_LOCALHOST: 'true' })).status).toBe(200);
		expect((await fetchWithEnv(make(), { ALLOW_LOCALHOST: 'false' })).status).toBe(403);
	});

	it('answers OPTIONS preflight with 204 and CORS headers', async () => {
		const res = await SELF.fetch(API, { method: 'OPTIONS', headers: { Origin: PROD_ORIGIN } });
		expect(res.status).toBe(204);
		expect(res.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
	});
});

describe('routing', () => {
	it('returns 404 for other paths and methods', async () => {
		const other = await SELF.fetch('http://example.com/', { headers: { Origin: PROD_ORIGIN } });
		expect(other.status).toBe(404);
		const get = await SELF.fetch(API, { headers: { Origin: PROD_ORIGIN } });
		expect(get.status).toBe(404);
	});
});
