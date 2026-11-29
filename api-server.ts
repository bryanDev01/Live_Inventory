import { attachDatabasePool } from "@neon/functions";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Pool } from "pg";
import { parseImportFile } from "./import-rows";
import {
	canonicalDecimalKey,
	decimalEquals,
	formatDecimal,
	formatRounded,
	multiplyDecimals,
	parseDecimal,
	percentOf,
	parseSignedDecimal,
	subtractDecimals,
	type Decimal,
} from "./src/lib/money";
import { createHash } from "node:crypto";
import * as webpushNamespace from "web-push";

// web-push is CommonJS: keep a single binding that works in both shapes.
const webpush = ((webpushNamespace as unknown as { default?: typeof webpushNamespace }).default ?? webpushNamespace);

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

// Push notifications need a matching VAPID key pair and a contact subject.
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY ?? "";
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY ?? "";
const vapidSubject = process.env.VAPID_SUBJECT ?? "";
const pushEnabled = Boolean(vapidPublicKey && vapidPrivateKey && vapidSubject);
if (pushEnabled) webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

const pool = new Pool({
	connectionString: databaseUrl,
	max: 1,
	connectionTimeoutMillis: 10_000,
});
attachDatabasePool(pool);

// A suspended compute can drop idle clients; without this listener Node would crash the process.
pool.on("error", (error) => {
	console.error("Database pool error:", error instanceof Error ? error.name : typeof error);
});

function isConnectionError(error: unknown): boolean {
	const code = (error as { code?: string } | null)?.code;
	if (code === "ECONNRESET" || code === "ETIMEDOUT" || code === "57P01" || code === "08006") return true;
	// A cold start often surfaces as a connection timeout without a code.
	return /timeout|terminat|connection/i.test((error as Error | null)?.message ?? "");
}

// Writes are never retried: a lost acknowledgement would duplicate the row.
async function query<T = unknown>(text: string, params: unknown[] = []) {
	return pool.query<T>(text, params);
}

// Reads may be retried once, to absorb a Neon cold start.
async function queryRead<T = unknown>(text: string, params: unknown[] = []) {
	try {
		return await pool.query<T>(text, params);
	} catch (error) {
		if (!isConnectionError(error)) throw error;
		return pool.query<T>(text, params);
	}
}

const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
const authBaseUrl = process.env.NEON_AUTH_BASE_URL;
const jwks = jwksUrl ? createRemoteJWKSet(new URL(jwksUrl)) : null;
const issuer = authBaseUrl ? new URL(authBaseUrl).origin : null;

const MAX_BODY_BYTES = 16 * 1024;

// The selectable currency set is an owner decision (AGENTS.md B.11 item 9), so it comes from
// configuration instead of being decided here. Empty configuration rejects every currency explicitly.
const allowedCurrencies = (process.env.ALLOWED_CURRENCIES ?? "")
	.split(",")
	.map((code) => code.trim().toUpperCase())
	.filter(Boolean);

// The reference rate is quoted in one currency. This is the rate's domain, not a product default.
const REFERENCE_CURRENCY = "USD";

// Every allowed currency except CUP has its own reference rate. CUP is the value the rates are
// quoted in, so it never has one. USD leads because it is the priority rate (AGENTS.md B.7);
// the rest keep the order the owner configured in ALLOWED_CURRENCIES.
const rateCurrencies = [
	REFERENCE_CURRENCY,
	...allowedCurrencies.filter((code) => code !== REFERENCE_CURRENCY && code !== "CUP"),
];

const allowedOrigins = (process.env.APP_ORIGIN ?? "")
	.split(",")
	.map((origin) => origin.trim())
	.filter(Boolean);

function corsHeaders(request: Request): Record<string, string> | null {
	const origin = request.headers.get("origin");

	// A direct browser visit or a server call has no Origin: no CORS headers are needed.
	if (!origin) return {};

	if (allowedOrigins.length === 0) {
		return null;
	}

	// Preview deployments get their own host, so every vercel.app subdomain is accepted.
	const isVercelPreview = /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin);
	if (!allowedOrigins.includes(origin) && !isVercelPreview) return null;
	return {
		"access-control-allow-origin": origin,
		"access-control-allow-headers": "authorization, content-type",
		"access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
		"vary": "origin",
	};
}

type Failure = { status: number; body: unknown };

// Thrown for client mistakes. Anything else is treated as an internal error.
class ValidationError extends Error {}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
	});
}

async function readLimitedText(request: Request, limit: number): Promise<string> {
	const reader = request.body?.getReader();
	if (!reader) return "";

	const chunks: Uint8Array[] = [];
	let total = 0;

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel();
			throw new ValidationError("Body too large");
		}
		chunks.push(value);
	}

	return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
	return readJsonLimit(request, MAX_BODY_BYTES);
}

async function readJsonLimit(request: Request, limit: number): Promise<Record<string, unknown>> {
	const text = await readLimitedText(request, limit);
	if (!text) return {};

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new ValidationError("Body must be valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new ValidationError("Body must be a JSON object");
	}
	return parsed as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, key: string): string {
	const value = body[key];
	if (typeof value !== "string" || value.trim() === "") {
		throw new ValidationError(`${key} is required`);
	}
	return value.trim();
}

// Passwords are used exactly as typed: trimming them would change the credential.
function requirePassword(body: Record<string, unknown>, key: string): string {
	const value = body[key];
	if (typeof value !== "string" || value === "") {
		throw new ValidationError(`${key} is required`);
	}
	return value;
}

function requireCurrency(body: Record<string, unknown>, key: string): string {
	const value = requireString(body, key).toUpperCase();
	if (!/^[A-Z]{3}$/.test(value)) throw new ValidationError(`${key} must be a 3-letter currency code`);
	if (!allowedCurrencies.includes(value)) {
		throw new ValidationError(`${key} is not an allowed currency`);
	}
	return value;
}

// Profit limit as a percentage. The 10% default is owner-confirmed (AGENTS.md B.12).
function optionalProfitLimit(body: Record<string, unknown>, key: string): string | null {
	if (body[key] === undefined || body[key] === "") return null;
	const value = requireString(body, key);
	let parsed;
	try {
		parsed = parseDecimal(value);
	} catch {
		throw new ValidationError(`${key} must be a plain decimal, for example 10.00`);
	}
	if (parsed.n < 0n) throw new ValidationError(`${key} cannot be negative`);
	return value;
}

function requiredAmount(body: Record<string, unknown>, key: string): string {
	const value = requireString(body, key);
	let parsed;
	try {
		parsed = parseDecimal(value);
	} catch {
		throw new ValidationError(`${key} must be a plain decimal, for example 12.50`);
	}
	if (parsed.n <= 0n) throw new ValidationError(`${key} must be greater than zero`);
	return value;
}

type Identity = { sub: string; role: string; email: string };

async function authenticate(request: Request): Promise<Identity | Failure> {
	if (!jwks || !issuer) return { status: 500, body: { error: "Auth is not configured" } };

	const header = request.headers.get("authorization");
	if (!header?.toLowerCase().startsWith("bearer ")) {
		return { status: 401, body: { error: "Missing bearer token" } };
	}

	let payload: Record<string, unknown>;
	try {
		({ payload } = await jwtVerify(header.slice(7).trim(), jwks, {
			algorithms: ["EdDSA"],
			issuer,
			audience: issuer,
		}) as { payload: Record<string, unknown> });
	} catch {
		return { status: 401, body: { error: "Invalid token" } };
	}

	if (typeof payload.sub !== "string") return { status: 401, body: { error: "Invalid subject" } };

	const email = typeof payload.email === "string" ? payload.email : null;
	if (!email) return { status: 403, body: { error: "Not allowed" } };

	// A database failure here is a service error, not a bad token.
	try {
		const { rows } = await queryRead<{ role: string }>(
			`select role from app_user where lower(email) = lower($1) limit 1`,
			[email],
		);
		const row = rows[0];
		if (!row) return { status: 403, body: { error: "Not allowed" } };
		return { sub: payload.sub, role: row.role, email };
	} catch {
		return { status: 503, body: { error: "Service unavailable" } };
	}
}

function isFailure(value: Identity | Failure): value is Failure {
	return typeof value !== "object" || value === null || "status" in value;
}

type RateRow = {
	currency: string;
	cup_per_unit: string;
	source: string;
	observed_at: Date;
	fetched_at: Date;
};

type Rate = { cupPerUnit: string; source: string; observedAt: string; fetchedAt: string };

function toRate(row: RateRow | undefined): Rate | null {
	if (!row) return null;
	return {
		// Two decimals everywhere, even though the column keeps more precision for history.
		cupPerUnit: formatRounded(parseDecimal(String(row.cup_per_unit)), 2),
		source: row.source,
		observedAt: new Date(row.observed_at).toISOString(),
		fetchedAt: new Date(row.fetched_at).toISOString(),
	};
}

type RateRecord = { display: Rate; exact: string };

// One query for every currency in play, so listing products does not scale queries with rows.
async function latestRates(currencies: string[]): Promise<Map<string, RateRecord>> {
	const rates = new Map<string, RateRecord>();
	if (currencies.length === 0) return rates;

	const { rows } = await queryRead<RateRow>(
		`select distinct on (currency) currency, cup_per_unit, source, observed_at, fetched_at
		 from exchange_rate
		 where currency = any($1::text[])
		 order by currency, observed_at desc, fetched_at desc`,
		[currencies],
	);

	for (const row of rows) {
		const display = toRate(row);
		// The exact stored value feeds conversions; rounding is for display only.
		if (display) rates.set(row.currency, { display, exact: String(row.cup_per_unit) });
	}
	return rates;
}

type ProductRow = {
	id: string;
	name: string;
	purchase_amount: string;
	purchase_currency: string;
	sale_amount: string;
	sale_currency: string;
	profit_limit: string;
};

const PAGE_SIZE = 15;

type ProductPage = { products: unknown[]; page: number; pageSize: number; total: number; pages: number };

async function productsPayload(requestedPage = 1): Promise<ProductPage> {
	const count = await queryRead<{ total: number }>(`select count(*)::int as total from product`);
	const total = count.rows[0]?.total ?? 0;
	const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
	const page = Math.min(Math.max(1, Math.trunc(requestedPage) || 1), pages);

	const { rows } = await queryRead<ProductRow>(
		`select id, name, purchase_amount, purchase_currency, sale_amount, sale_currency, profit_limit
		 from product order by lower(name), id
		 limit $1 offset $2`,
		[PAGE_SIZE, (page - 1) * PAGE_SIZE],
	);

	const currencies = [...new Set(rows.flatMap((row) => [row.purchase_currency, row.sale_currency]))];
	const rates = await latestRates(currencies);

	// Exact CUP value as a rational, so profit is computed without intermediate rounding.
	const toCup = (amount: string, currency: string): { value: Decimal } | { missing: string } => {
		if (currency === "CUP") return { value: parseDecimal(amount) };
		const rate = rates.get(currency);
		if (!rate) return { missing: `no-rate-for-${currency}` };
		return { value: multiplyDecimals(amount, rate.exact) };
	};

	const products = rows.map((row) => {
		const purchase = String(row.purchase_amount);
		const sale = String(row.sale_amount);
		const purchaseRate = rates.get(row.purchase_currency)?.display ?? null;
		const saleRate = rates.get(row.sale_currency)?.display ?? null;

		const purchaseCup = toCup(purchase, row.purchase_currency);
		const saleCup = toCup(sale, row.sale_currency);

		// Profit compares both prices in CUP, so different currencies are handled correctly.
		let profitCup: string | null = null;
		let profitMargin: string | null = null;
		let profitMarkup: string | null = null;
		let profitUnavailable: string | null = null;

		if ("value" in purchaseCup && "value" in saleCup) {
			profitCup = formatDecimal(subtractDecimals(saleCup.value, purchaseCup.value));
			profitMargin = percentOf(purchaseCup.value, saleCup.value, "margin");
			profitMarkup = percentOf(purchaseCup.value, saleCup.value, "markup");
		} else {
			profitUnavailable = "missing" in purchaseCup ? purchaseCup.missing : (saleCup as { missing: string }).missing;
		}

		return {
			id: row.id,
			name: row.name,
			purchaseAmount: purchase,
			purchaseCurrency: row.purchase_currency,
			saleAmount: sale,
			saleCurrency: row.sale_currency,
			cupEquivalent: "value" in purchaseCup ? formatDecimal(purchaseCup.value) : null,
			cupUnavailable: "missing" in purchaseCup ? purchaseCup.missing : null,
			saleCupEquivalent: "value" in saleCup ? formatDecimal(saleCup.value) : null,
			rate: purchaseRate,
			saleRate,
			profitCup,
			profitMargin,
			profitMarkup,
			profitLimit: formatRounded(parseDecimal(String(row.profit_limit)), 2),
			profitUnavailable,
		};
	});

	const totalProfit = await inventoryTotalProfit();

	return {
		products,
		page,
		pageSize: PAGE_SIZE,
		total,
		pages,
		profitTotalCup: totalProfit.total,
		profitTotalMissing: totalProfit.missing,
	};
}

function toCents(value: string): bigint {
	const negative = value.startsWith("-");
	const clean = negative ? value.slice(1) : value;
	const [whole, fraction = ""] = clean.split(".");
	const cents = BigInt(whole) * 100n + BigInt((fraction + "00").slice(0, 2));
	return negative ? -cents : cents;
}

function fromCents(cents: bigint): string {
	const negative = cents < 0n;
	const absolute = negative ? -cents : cents;
	const whole = absolute / 100n;
	const fraction = String(absolute % 100n).padStart(2, "0");
	return `${negative ? "-" : ""}${whole}.${fraction}`;
}

// Total profit of the whole inventory in CUP, across every product, not only the current page.
async function inventoryTotalProfit(): Promise<{ total: string; missing: number }> {
	const { rows } = await queryRead<ProductRow>(
		`select id, name, purchase_amount, purchase_currency, sale_amount, sale_currency, profit_limit from product`,
	);
	if (rows.length === 0) return { total: "0.00", missing: 0 };

	const currencies = [...new Set(rows.flatMap((row) => [row.purchase_currency, row.sale_currency]))];
	const rates = await latestRates(currencies);

	const convert = (amount: string, currency: string): Decimal | null => {
		if (currency === "CUP") return parseDecimal(amount);
		const record = rates.get(currency);
		return record ? multiplyDecimals(amount, record.exact) : null;
	};

	let cents = 0n;
	let missing = 0;

	for (const row of rows) {
		const cost = convert(String(row.purchase_amount), row.purchase_currency);
		const sale = convert(String(row.sale_amount), row.sale_currency);
		if (!cost || !sale) {
			missing += 1;
			continue;
		}
		cents += toCents(formatDecimal(subtractDecimals(sale, cost)));
	}

	return { total: fromCents(cents), missing };
}

async function listProducts(request: Request, headers: Record<string, string>): Promise<Response> {
	const url = new URL(request.url);
	const page = Number(url.searchParams.get("page") ?? "1");
	return json(await productsPayload(page), 200, headers);
}

async function createProduct(request: Request, headers: Record<string, string>): Promise<Response> {
	const body = await readJson(request);
	const name = requireString(body, "name");
	const purchase = requiredAmount(body, "purchaseAmount");
	const sale = requiredAmount(body, "saleAmount");
	// Currency is explicit: no silent reliance on a column default.
	const purchaseCurrency = requireCurrency(body, "purchaseCurrency");
	const saleCurrency = requireCurrency(body, "saleCurrency");
	const profitLimit = optionalProfitLimit(body, "profitLimit") ?? "10";

	const { rows } = await query<{ id: string }>(
		`insert into product (name, purchase_amount, purchase_currency, sale_amount, sale_currency, profit_limit)
		 values ($1, $2, $3, $4, $5, $6) returning id`,
		[name, purchase, purchaseCurrency, sale, saleCurrency, profitLimit],
	);

	return json({ id: rows[0]?.id, ...await productsPayload(1) }, 201, headers);
}

async function updateProduct(
	request: Request,
	headers: Record<string, string>,
	id: string,
): Promise<Response> {
	const body = await readJson(request);
	const fields: string[] = [];
	const values: unknown[] = [];

	const add = (column: string, value: unknown) => {
		values.push(value);
		fields.push(`${column} = $${values.length + 1}`);
	};

	if (body.name !== undefined) add("name", requireString(body, "name"));
	if (body.purchaseAmount !== undefined) add("purchase_amount", requiredAmount(body, "purchaseAmount"));
	if (body.saleAmount !== undefined) add("sale_amount", requiredAmount(body, "saleAmount"));
	if (body.purchaseCurrency !== undefined) add("purchase_currency", requireCurrency(body, "purchaseCurrency"));
	if (body.saleCurrency !== undefined) add("sale_currency", requireCurrency(body, "saleCurrency"));
	const profitLimit = optionalProfitLimit(body, "profitLimit");
	if (profitLimit !== null) add("profit_limit", profitLimit);

	if (fields.length === 0) throw new ValidationError("Nothing to update");

	const { rowCount } = await query(
		`update product set ${fields.join(", ")}, updated_at = now() where id = $1`,
		[id, ...values],
	);
	if (rowCount === 0) return json({ error: "Product not found" }, 404, headers);

	return json({ ...await productsPayload(1) }, 200, headers);
}

async function deleteProduct(headers: Record<string, string>, id: string): Promise<Response> {
	const { rowCount } = await query(`delete from product where id = $1`, [id]);
	if (rowCount === 0) return json({ error: "Product not found" }, 404, headers);
	return json({ ...await productsPayload(1) }, 200, headers);
}

async function getRate(headers: Record<string, string>): Promise<Response> {
	const rates = await latestRates(rateCurrencies);
	// One entry per rate currency, so the screen does not need to guess which ones exist.
	const byCurrency: Record<string, Rate | null> = {};
	for (const code of rateCurrencies) {
		byCurrency[code] = rates.get(code)?.display ?? null;
	}
	return json(
		{
			// `currency` and `rate` keep describing the reference rate for older clients.
			currency: REFERENCE_CURRENCY,
			rate: byCurrency[REFERENCE_CURRENCY],
			currencies: rateCurrencies,
			rates: byCurrency,
		},
		200,
		headers,
	);
}

async function putRate(
	request: Request,
	headers: Record<string, string>,
	identity: Identity,
): Promise<Response> {
	// Rate entry is server-side work: only the admin account changes it.
	if (identity.role !== "admin") return json({ error: "Admin only" }, 403, headers);

	const body = await readJson(request);

	// The admin picks which currency is being recorded. USD stays the default for older clients.
	const currency = body.currency === undefined ? REFERENCE_CURRENCY : requireCurrency(body, "currency");
	if (!rateCurrencies.includes(currency)) {
		throw new ValidationError("currency has no reference rate");
	}

	// cupPerUsd is the original field name; cupPerUnit says the same for any currency.
	const value = requiredAmount(body, body.cupPerUnit === undefined ? "cupPerUsd" : "cupPerUnit");

	// A repeated identical value must not add a history row.
	const current = await queryRead<RateRow>(
		`select currency, cup_per_unit, source, observed_at, fetched_at
		 from exchange_rate where currency = $1
		 order by observed_at desc, fetched_at desc limit 1`,
		[currency],
	);
	const latest = current.rows[0];
	const incoming = parseDecimal(value);
	if (latest) {
		const stored = parseDecimal(String(latest.cup_per_unit));
		if (decimalEquals(stored, incoming)) {
			return json({ currency, rate: toRate(latest), alertsRaised: 0 }, 200, headers);
		}
	}

	// Uniqueness is enforced by (currency, source, observed_at) in db/migrations/001_core.sql.
	const { rows } = await query<RateRow>(
		`insert into exchange_rate (currency, cup_per_unit, source, observed_at)
		 select $1, $2, 'manual', date_trunc('minute', now())
		 on conflict (currency, source, observed_at) do nothing
		 returning currency, cup_per_unit, source, observed_at, fetched_at`,
		[currency, value],
	);

	if (!rows[0]) {
		// The row already existed: identical value means success, a different one is a real conflict.
		const existingRow = await queryRead<RateRow>(
			`select currency, cup_per_unit, source, observed_at, fetched_at
			 from exchange_rate where currency = $1 order by observed_at desc, fetched_at desc limit 1`,
			[currency],
		);
		const stored = existingRow.rows[0];
		if (stored && decimalEquals(parseDecimal(String(stored.cup_per_unit)), parseDecimal(value))) {
			return json({ currency, rate: toRate(stored), alertsRaised: 0 }, 200, headers);
		}
		return json({ error: "A different rate was already recorded this minute" }, 409, headers);
	}

	const saved = rows[0];

	// Only the USD rate raises product alerts. Whether another currency change notifies the group
	// is still an open owner decision (AGENTS.md B.11 item 10), so nothing is assumed here.
	const raised = currency === REFERENCE_CURRENCY ? await raiseProductAlerts(String(saved.cup_per_unit)) : [];
	for (const item of raised) {
		await sendRatePush({
			title: "Revisa el precio de un producto",
			body: `${item.name}: la ganancia sobre el costo bajó a ${item.percent}%, por debajo de tu límite de ${item.limit}%. Revisa su precio de venta.`,
		});
	}

	return json(
		{ currency, rate: toRate(saved), alertsRaised: raised.length },
		200,
		headers,
	);
}

async function getSettings(headers: Record<string, string>): Promise<Response> {
	const { rows } = await queryRead<{ value: string }>(
		`select value from app_setting where key = 'profitMode'`,
	);
	// No default: an unset preference stays null so the user chooses.
	return json({ profitMode: rows[0]?.value ?? null }, 200, headers);
}

// Best-effort throttle: serverless instances are per-process, so this limits bursts, not a determined attacker.
const attempts = new Map<string, { count: number; resetAt: number }>();
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 10;

function isThrottled(key: string): boolean {
	const now = Date.now();
	// Drop expired entries so the map cannot grow without bound.
	for (const [storedKey, stored] of attempts) {
		if (stored.resetAt <= now) attempts.delete(storedKey);
	}
	const entry = attempts.get(key);
	if (!entry || entry.resetAt <= now) {
		attempts.set(key, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
		return false;
	}
	entry.count += 1;
	return entry.count > MAX_ATTEMPTS;
}

// Public: exchanges the name the user types for a JWT, without exposing the internal email.
async function createSession(request: Request, headers: Record<string, string>): Promise<Response> {
	if (!authBaseUrl) return json({ error: "Auth is not configured" }, 500, headers);

	const body = await readJson(request);
	const name = requireString(body, "name");
	const password = requirePassword(body, "password");

	const key = name.toLowerCase();
	if (isThrottled(key)) return json({ error: "Too many attempts" }, 429, headers);

	const { rows } = await queryRead<{ email: string; role: string }>(
		`select email, role from app_user where lower(name) = lower($1) limit 1`,
		[name],
	);
	const account = rows[0] ?? null;
	const email = account?.email ?? null;

	// Always perform the sign-in call so an unknown name and a wrong password take similar time.
	const attemptEmail = email ?? `unknown-${crypto.randomUUID()}@invalid.local`;
	const origin = new URL(authBaseUrl).origin;
	const signIn = await fetch(`${authBaseUrl}/sign-in/email`, {
		method: "POST",
		headers: { "content-type": "application/json", origin },
		body: JSON.stringify({ email: attemptEmail, password }),
	});
	if (!email || !signIn.ok) return json({ error: "Invalid credentials" }, 401, headers);

	const cookies = (signIn.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).join("; ");
	const tokenResponse = await fetch(`${authBaseUrl}/token`, { headers: { cookie: cookies, origin } });
	if (!tokenResponse.ok) return json({ error: "Could not issue a token" }, 502, headers);

	const { token } = (await tokenResponse.json()) as { token?: string };
	if (!token) return json({ error: "Could not issue a token" }, 502, headers);

	if (!account) return json({ error: "Account is not configured" }, 500, headers);
	return json({ token, role: account.role }, 200, headers);
}

async function putSettings(request: Request, headers: Record<string, string>): Promise<Response> {
	const body = await readJson(request);
	const mode = requireString(body, "profitMode");
	if (mode !== "margin" && mode !== "markup") {
		throw new ValidationError("profitMode must be margin or markup");
	}

	await query(
		`insert into app_setting (key, value) values ('profitMode', $1)
		 on conflict (key) do update set value = excluded.value, updated_at = now()`,
		[mode],
	);

	return json({ profitMode: mode }, 200, headers);
}

function failureResponse(error: unknown, headers: Record<string, string>): Response {
	if (error instanceof ValidationError) return json({ error: error.message }, 400, headers);
	// 23505 is the unique violation raised by the product identity index.
	if ((error as { code?: string } | null)?.code === "23505") {
		return json({ error: "An identical product already exists" }, 409, headers);
	}
	if (error instanceof ConfigurationError) return json({ error: "Service is not configured" }, 503, headers);
	// Log only the error type: messages can carry driver or upstream detail.
	console.error("Unhandled API error:", error instanceof Error ? error.name : typeof error);
	return json({ error: "Unexpected error" }, 500, headers);
}

type ImportRowInput = {
	name: string;
	purchaseAmount: string;
	purchaseCurrency: string;
	saleAmount: string;
	saleCurrency: string;
};

type ImportRowResult = {
	row: number;
	values: ImportRowInput;
	status: "ok" | "error" | "duplicate";
	errors: string[];
};

// Limits are owner decisions (AGENTS.md B.9), so they must be configured explicitly.
class ConfigurationError extends Error {}

function importLimits(): { bytes: number; rows: number; uncompressed: number } {
	const megabytes = Number(process.env.IMPORT_MAX_MB);
	const rows = Number(process.env.IMPORT_MAX_ROWS);
	const expanded = Number(process.env.IMPORT_MAX_UNCOMPRESSED_MB);
	if (
		!Number.isFinite(megabytes) || megabytes <= 0 ||
		!Number.isInteger(rows) || rows <= 0 ||
		!Number.isFinite(expanded) || expanded <= 0
	) {
		throw new ConfigurationError("Import limits are not configured");
	}
	return { bytes: megabytes * 1024 * 1024, rows, uncompressed: expanded * 1024 * 1024 };
}

function validateImportRow(row: ImportRowInput): string[] {
	const errors: string[] = [];
	if (!row.name.trim()) errors.push("Missing name");

	for (const [label, value] of [
		["purchase price", row.purchaseAmount],
		["sale price", row.saleAmount],
	] as const) {
		if (!value) {
			errors.push(`Missing ${label}`);
			continue;
		}
		try {
			const parsed = parseDecimal(value);
			if (parsed.n <= 0n) errors.push(`${label} must be greater than zero`);
		} catch {
			errors.push(`${label} is not a valid number. Use a dot decimal separator, for example 12.50.`);
		}
	}

	for (const [label, value] of [
		["purchase currency", row.purchaseCurrency],
		["sale currency", row.saleCurrency],
	] as const) {
		const code = value.toUpperCase();
		if (!/^[A-Z]{3}$/.test(code)) errors.push(`${label} is invalid`);
		else if (!allowedCurrencies.includes(code)) errors.push(`${label} is not allowed`);
	}

	return errors;
}

function productKey(
	name: string,
	purchaseAmount: string,
	purchaseCurrency: string,
	saleAmount: string,
	saleCurrency: string,
): string {
	return JSON.stringify([
		name.trim(),
		canonicalDecimalKey(purchaseAmount),
		purchaseCurrency.toUpperCase(),
		canonicalDecimalKey(saleAmount),
		saleCurrency.toUpperCase(),
	]);
}

async function existingProductKeys(): Promise<Set<string>> {
	const { rows } = await queryRead<{
		name: string;
		purchase_amount: string;
		purchase_currency: string;
		sale_amount: string;
		sale_currency: string;
	}>(`select name, purchase_amount, purchase_currency, sale_amount, sale_currency from product`);

	const keys = new Set<string>();
	for (const row of rows) {
		keys.add(
			productKey(
				row.name,
				String(row.purchase_amount),
				row.purchase_currency,
				String(row.sale_amount),
				row.sale_currency,
			),
		);
	}

	return keys;
}

async function readImport(
	filename: string,
	buffer: Buffer,
	limits: { bytes: number; rows: number; uncompressed: number },
): Promise<{ rows: ImportRowResult[]; warnings: string[] }> {
	if (buffer.byteLength > limits.bytes) throw new ValidationError("The file is too large");

	let parsed;
	try {
		parsed = await parseImportFile(filename, buffer, limits.uncompressed);
	} catch (error) {
		// Client-fixable file problems must be reported, not turned into a 500.
		throw new ValidationError(error instanceof Error ? error.message : "The file could not be read");
	}

	if (parsed.rows.length > limits.rows) {
		throw new ValidationError(`The file has more than ${limits.rows} rows`);
	}

	const existing = await existingProductKeys();
	const seen = new Set<string>();
	const results: ImportRowResult[] = [];
	const warnings = [...parsed.warnings];

	for (const values of parsed.rows) {
		const { sourceRow, ...fields } = values;
		const errors = validateImportRow(fields);
		let status: ImportRowResult["status"] = errors.length > 0 ? "error" : "ok";

		if (status === "ok") {
			const key = productKey(
				fields.name,
				fields.purchaseAmount,
				fields.purchaseCurrency,
				fields.saleAmount,
				fields.saleCurrency,
			);
			if (existing.has(key) || seen.has(key)) status = "duplicate";
			seen.add(key);
		}

		results.push({ row: sourceRow, values: fields, status, errors });
	}

	return { rows: results, warnings };
}

async function importProducts(request: Request, headers: Record<string, string>): Promise<Response> {
	const limits = importLimits();
	const body = await readJsonLimit(request, limits.bytes * 2);
	const filename = typeof body.filename === "string" ? body.filename : "";
	const data = typeof body.dataBase64 === "string" ? body.dataBase64 : "";
	const mode = body.mode === "apply" ? "apply" : "preview";
	if (!filename || !data) throw new ValidationError("Missing file");

	const buffer = Buffer.from(data, "base64");
	const token = createHash("sha256").update(buffer).digest("hex");
	const providedToken = typeof body.token === "string" ? body.token : "";

	if (mode === "apply" && providedToken !== token) {
		throw new ValidationError("Preview the file before importing it");
	}

	const { rows: results, warnings } = await readImport(filename, buffer, limits);
	const summary = {
		total: results.length,
		ok: results.filter((row) => row.status === "ok").length,
		errors: results.filter((row) => row.status === "error").length,
		duplicates: results.filter((row) => row.status === "duplicate").length,
	};

	if (mode !== "apply") return json({ mode: "preview", token, summary, warnings, rows: results }, 200, headers);

	const insertable = results.filter((row) => row.status === "ok");
	if (insertable.length === 0) {
		return json({ mode: "apply", summary, warnings, inserted: 0, rows: results }, 200, headers);
	}

	// Duplicates are blocked by the product_identity_idx unique index in db/migrations/003_product_identity.sql.
	const client = await pool.connect();
	const skipped: number[] = [];
	let inserted = 0;
	try {
		await client.query("begin");
		for (const row of insertable) {
			const result = await client.query(
				`insert into product (name, purchase_amount, purchase_currency, sale_amount, sale_currency)
				 values ($1, $2, $3, $4, $5)
				 on conflict do nothing
				 returning id`,
				[
					row.values.name.trim(),
					row.values.purchaseAmount,
					row.values.purchaseCurrency.toUpperCase(),
					row.values.saleAmount,
					row.values.saleCurrency.toUpperCase(),
				],
			);
			if (result.rowCount === 1) inserted += 1;
			else skipped.push(row.row);
		}
		await client.query("commit");
	} catch (error) {
		await client.query("rollback");
		throw error;
	} finally {
		client.release();
	}

	if (skipped.length > 0) {
		// A row that the database skipped must not still report as ok.
		const skippedSet = new Set(skipped);
		for (const row of results) {
			if (skippedSet.has(row.row) && row.status === "ok") {
				row.status = "duplicate";
				summary.ok -= 1;
				summary.duplicates += 1;
			}
		}
		warnings.push(`Rows already present, not inserted: ${skipped.join(", ")}.`);
	}

	return json(
		{ mode: "apply", summary, warnings, inserted, skipped, ...await productsPayload(1) },
		200,
		headers,
	);
}


type PushRow = { endpoint: string; p256dh: string; auth: string };

// Sends the rate change to every subscribed device and drops subscriptions the push service rejects.
async function sendRatePush(payload: { title: string; body: string }): Promise<void> {
	if (!pushEnabled) return;

	const { rows } = await queryRead<PushRow>(`select endpoint, p256dh, auth from push_subscription`);
	const stale: string[] = [];

	await Promise.all(
		rows.map(async (row) => {
			try {
				await webpush.sendNotification(
					{ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
					JSON.stringify(payload),
				);
			} catch (error) {
				const status = (error as { statusCode?: number } | null)?.statusCode;
				if (status === 404 || status === 410) stale.push(row.endpoint);
			}
		}),
	);

	if (stale.length > 0) {
		await query(`delete from push_subscription where endpoint = any($1::text[])`, [stale]);
	}
}

function pushKeyResponse(headers: Record<string, string>): Response {
	return json({ key: vapidPublicKey || null }, 200, headers);
}

async function subscribePush(
	request: Request,
	headers: Record<string, string>,
	email: string,
): Promise<Response> {
	const body = await readJson(request);
	const endpoint = requireString(body, "endpoint");
	const p256dh = requireString(body, "p256dh");
	const auth = requireString(body, "auth");

	if (endpoint.length > 1000) throw new ValidationError("Invalid endpoint");
	if (!/^https?:\/\//i.test(endpoint)) throw new ValidationError("Invalid endpoint");

	await query(
		`insert into push_subscription (user_email, endpoint, p256dh, auth)
		 values ($1, $2, $3, $4)
		 on conflict (endpoint) do update
		 set user_email = excluded.user_email, p256dh = excluded.p256dh, auth = excluded.auth`,
		[email, endpoint, p256dh, auth],
	);

	return json({ ok: true }, 200, headers);
}

async function unsubscribePush(
	request: Request,
	headers: Record<string, string>,
	email: string,
): Promise<Response> {
	const body = await readJson(request);
	const endpoint = requireString(body, "endpoint");
	await query(`delete from push_subscription where endpoint = $1 and lower(user_email) = lower($2)`, [
		endpoint,
		email,
	]);
	return json({ ok: true }, 200, headers);
}

type ProductAlertRow = {
	id: string;
	product_name: string;
	profit_percent: string;
	profit_limit: string;
	rate: string;
	created_at: Date;
	read: boolean;
};

async function listAlerts(email: string | null, headers: Record<string, string>): Promise<Response> {
	const { rows } = await queryRead<ProductAlertRow>(
		`select a.id, a.product_name, a.profit_percent, a.profit_limit, a.rate, a.created_at,
		        (r.alert_id is not null) as read
		 from product_alert a
		 left join product_alert_read r on r.alert_id = a.id and lower(r.user_email) = lower($1)
		 order by a.created_at desc, a.id desc
		 limit 50`,
		[email ?? ""],
	);

	const alerts = rows.map((row) => ({
		id: row.id,
		productName: row.product_name,
		profitPercent: formatRounded(parseSignedDecimal(String(row.profit_percent)), 2),
		profitLimit: formatRounded(parseDecimal(String(row.profit_limit)), 2),
		rate: formatRounded(parseDecimal(String(row.rate)), 2),
		createdAt: new Date(row.created_at).toISOString(),
		read: row.read,
	}));

	return json({ alerts, unread: alerts.filter((alert) => !alert.read).length }, 200, headers);
}

async function markAlertsRead(
	request: Request,
	headers: Record<string, string>,
	email: string | null,
): Promise<Response> {
	// Anonymous visitors track their read state in the browser.
	if (!email) return json({ ok: true }, 200, headers);
	const body = await readJson(request);

	if (body.all === true) {
		await query(
			`insert into product_alert_read (alert_id, user_email)
			 select id, $1 from product_alert
			 on conflict do nothing`,
			[email],
		);
		return json({ ok: true }, 200, headers);
	}

	const id = requireString(body, "id");
	if (!/^\d+$/.test(id)) throw new ValidationError("Invalid alert id");
	await query(
		`insert into product_alert_read (alert_id, user_email) values ($1::bigint, $2)
		 on conflict do nothing`,
		[id, email],
	);
	return json({ ok: true }, 200, headers);
}

type RaisedAlert = { name: string; percent: string; limit: string };

// Evaluates every product against its own limit and records the ones at or below it.
async function raiseProductAlerts(rateValue: string): Promise<RaisedAlert[]> {
	const { rows } = await queryRead<ProductRow>(
		`select id, name, purchase_amount, purchase_currency, sale_amount, sale_currency, profit_limit from product`,
	);
	if (rows.length === 0) return [];

	const currencies = [...new Set(rows.flatMap((row) => [row.purchase_currency, row.sale_currency]))];
	const rates = await latestRates(currencies);

	const toCup = (amount: string, currency: string): Decimal | null => {
		if (currency === "CUP") return parseDecimal(amount);
		const record = rates.get(currency);
		return record ? multiplyDecimals(amount, record.exact) : null;
	};

	const raised: RaisedAlert[] = [];

	for (const row of rows) {
		const cost = toCup(String(row.purchase_amount), row.purchase_currency);
		const sale = toCup(String(row.sale_amount), row.sale_currency);
		if (!cost || !sale) continue;

		const markup = percentOf(cost, sale, "markup");
		if (markup === null) continue;

		const percent = parseSignedDecimal(markup);
		const threshold = parseDecimal(String(row.profit_limit));
		// Alert when the profit is at or below the limit.
		if (percent.n * threshold.d > threshold.n * percent.d) continue;

		const limitText = formatRounded(threshold, 2);
		await query(
			`insert into product_alert (product_id, product_name, profit_percent, profit_limit, rate)
			 values ($1, $2, $3, $4, $5)`,
			[row.id, row.name, markup, String(row.profit_limit), rateValue],
		);
		raised.push({ name: row.name, percent: markup, limit: limitText });
	}

	return raised;
}

async function listCurrencies(headers: Record<string, string>): Promise<Response> {
	return json({ currencies: allowedCurrencies }, 200, headers);
}

const handler = {
	async fetch(request: Request): Promise<Response> {
		const cors = corsHeaders(request);
		if (!cors) return new Response("Origin not allowed", { status: 403 });
		if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

		const url = new URL(request.url);
		const path = url.pathname.replace(/\/+$/, "") || "/";
		const productMatch = /^\/products\/([0-9a-f-]{36})$/.exec(path);

		if (path === "/session" && request.method === "POST") {
			try {
				return await createSession(request, cors);
			} catch (error) {
				return failureResponse(error, cors);
			}
		}

		// The inventory is public: anyone with the URL can read and edit products.
		// Only the rate and the profit-mode preference require the admin session.
		const auth = await authenticate(request);
		const identity = isFailure(auth) ? null : auth;
		const adminOnly =
			(path === "/rate" && request.method === "PUT") ||
			(path === "/settings" && request.method === "PUT");

		if (adminOnly) {
			if (!identity) return json({ error: "Unauthorized" }, 401, cors);
			if (identity.role !== "admin") return json({ error: "Admin only" }, 403, cors);
		}

		try {
			if (path === "/products" && request.method === "GET") return await listProducts(request, cors);
			if (path === "/products" && request.method === "POST") return await createProduct(request, cors);
			if (productMatch && request.method === "PATCH") {
				return await updateProduct(request, cors, productMatch[1]);
			}
			if (productMatch && request.method === "DELETE") return await deleteProduct(cors, productMatch[1]);
			if (path === "/rate" && request.method === "GET") return await getRate(cors);
			if (path === "/rate" && request.method === "PUT") return await putRate(request, cors, identity!);
			if (path === "/settings" && request.method === "GET") return await getSettings(cors);
			if (path === "/settings" && request.method === "PUT") return await putSettings(request, cors);
			if (path === "/currencies" && request.method === "GET") return await listCurrencies(cors);
			if (path === "/alerts" && request.method === "GET") return await listAlerts(identity?.email ?? null, cors);
			if (path === "/alerts/read" && request.method === "POST") return await markAlertsRead(request, cors, identity?.email ?? null);
			if (path === "/push/key" && request.method === "GET") return pushKeyResponse(cors);
			if (path === "/push/subscribe" && request.method === "POST") return await subscribePush(request, cors, identity?.email ?? "public");
			if (path === "/push/unsubscribe" && request.method === "POST") return await unsubscribePush(request, cors, identity?.email ?? "public");
			if (path === "/products/import" && request.method === "POST") return await importProducts(request, cors);

			return json({ error: "Not found" }, 404, cors);
		} catch (error) {
			return failureResponse(error, cors);
		}
	},
};

export default handler;



