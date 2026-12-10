import { createHash } from "node:crypto";
import type { Identity } from "../auth/identity";
import { resolvePolicyClass } from "../auth/policy";
import { queryAsUser } from "../data/userSession";
import { plainDates } from "../format";
import { isDatabricksApp } from "../runtime";
import { getSource } from "../semantic/registry";
import { listSeparatorOf } from "../semantic/formatHint";
import { settings } from "../settings";
import { filtersOf, QuerySpecError } from "./spec";
import { assertCanReadSource, QueryAccessError } from "./execute";
import {
	buildSharedKey,
	isShareable,
	sharedValueGet,
	sharedValueSet,
} from "./cache";
import type { QueryFilter } from "./spec";
import { compileQuery, quoteIdent } from "./builder";
import { changedSince } from "../freshness/marks";

// Distinct values for one dimension, feeding the column filter dropdown.
//
// The list respects the filters already applied to the grid, so choosing
// "Division = Medical" narrows what the Business Unit filter offers. That
// cascading behaviour is what makes a filter usable on a column with thousands
// of distinct values.
//
// Results are cached by policy class like any other read: which values exist is
// itself information Unity Catalog filters, so two users with different grants
// must not share a list.

export interface ValuesRequest {
	sourceKey: string;
	field: string;
	// Free text typed into the dropdown, matched as a contains.
	search?: string;
	// Filters currently applied to the grid, so the list cascades. Page
	// filters arrive as they are held, so a search clause or a smart filter
	// tree is among them as well as plain conditions.
	filters?: QueryFilter[];
	// A measure shown beside each value, such as a count of customers, so a
	// reader can see what a choice will keep before making it. Left out of a
	// list field, where one row holds several values and a figure per value
	// would count the same row under each of them.
	countMeasure?: string;
	limit?: number;
	// Where to start, so a list longer than one page can be read by scrolling
	// rather than only by typing. The order is the field ascending, which is
	// stable, so page two is the rows after page one rather than a fresh
	// arbitrary slice.
	offset?: number;
}

export interface ValuesResult {
	values: string[];
	// The count measure for each value, in the same order. Absent when no
	// count was asked for or the field is a list.
	counts?: (number | null)[];
	// The field holds several items per row, and the values are those items
	// one at a time rather than the combinations rows hold.
	list?: boolean;
	// True when more rows exist past the ones returned, so the caller knows
	// there is another page to ask for.
	truncated: boolean;
	source: "cache" | "warehouse";
}

const maxLimit = 500;
const defaultLimit = 100;
// How far a reader may scroll before the list asks them to type instead. Far
// enough that no ordinary column runs out, short enough that a runaway scroll
// stops.
const maxOffset = 10000;

interface CacheEntry {
	value: ValuesResult;
	computedAt: number;
	expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ValuesResult>>();
// Each policy class holds its own list for every field, search and page it
// reads, and the ceiling leaves room for many classes using filters at once.
// A list is at most one page of short strings.
const maxCacheEntries = 2000;

// Everything that changes which values come back, as one string.
// list is the separator of a list field, or null for whole values.
function requestIdentity(
	request: ValuesRequest,
	list: string | null = null,
): string {
	return JSON.stringify({
		// Item lists and whole values are different answers for one field,
		// and so are items split on different separators.
		...(list !== null ? { li: list } : {}),
		s: request.sourceKey,
		f: request.field,
		// Distinct lists. Lists kept before tables were grouped held a value
		// once per row, and naming this keeps them from being served.
		d: 1,
		q: request.search ?? "",
		l: request.limit ?? defaultLimit,
		o: request.offset ?? 0,
		// Filters change the result set, so they belong in the key.
		// Each condition as JSON, so a list of values cannot join to
		// the same text as a different list, and a negated condition
		// never shares a key with the plain one.
		...(request.countMeasure ? { cm: request.countMeasure } : {}),
		fl: (request.filters ?? [])
			.map((x) =>
				// A tree is the whole condition, so the whole clause is the
				// key. Every other clause keeps the key it always had.
				x.op === ("tree" as string)
					? JSON.stringify(x)
					: JSON.stringify([
							x.field,
							x.op,
							x.values ?? x.value ?? "",
							x.negate === true,
						]),
			)
			.sort(),
	});
}

function cacheKey(
	request: ValuesRequest,
	policyId: string,
	scoped: boolean,
	list: string | null,
): string {
	const digest = createHash("sha256")
		.update(requestIdentity(request, list))
		.digest("hex")
		.slice(0, 32);
	// Policy scope is a literal prefix rather than hashed input, so no digest
	// collision can cross a policy boundary.
	return `${scoped ? policyId : "unfiltered"}:${digest}`;
}

function evictIfNeeded(): void {
	if (cache.size <= maxCacheEntries) return;
	const now = Date.now();
	for (const [key, entry] of cache) {
		if (entry.expiresAt <= now) cache.delete(key);
	}
	if (cache.size > maxCacheEntries) {
		let excess = cache.size - maxCacheEntries;
		for (const key of cache.keys()) {
			cache.delete(key);
			if (--excess <= 0) break;
		}
	}
}

export async function getDistinctValues(
	identity: Identity,
	request: ValuesRequest,
): Promise<ValuesResult> {
	const source = getSource(request.sourceKey);
	if (!source) {
		throw new QuerySpecError(`Unknown source "${request.sourceKey}"`);
	}

	// Only dimensions have distinct values worth listing. A measure is an
	// aggregate, so its "values" would be an artefact of the grouping.
	const field = source.dimensions.find((f) => f.name === request.field);
	if (!field) {
		throw new QuerySpecError(
			`"${request.field}" is not a dimension on "${request.sourceKey}"`,
		);
	}

	await assertCanReadSource(identity, source.sourceKey);

	const policy = await resolvePolicyClass(identity);
	if (policy.degraded) {
		throw new QueryAccessError(
			"Access could not be verified. Group membership is temporarily unavailable.",
		);
	}

	// Whole, because it is written into the statement and a fractional limit
	// is refused by the warehouse.
	const limit = Math.min(
		Math.max(Math.trunc(request.limit ?? defaultLimit) || defaultLimit, 1),
		maxLimit,
	);
	// Bounded, because an offset is a number from a client and a scroll that
	// runs away should stop rather than walk the whole column.
	const offset = Math.min(
		Math.max(Math.trunc(request.offset ?? 0), 0),
		maxOffset,
	);

	// Which values exist is as filtered as the rows they came from, so this is
	// held to the same rule the result cache is: a filtered source may only be
	// shared within a policy class, and a policy class only means something once
	// the walk has read every filter. Until then the list is computed for the
	// caller and kept by nobody.
	const shareable = isShareable(source);

	const list =
		field.formatHint === "list"
			? listSeparatorOf(field.listSeparator)
			: null;
	// Only a measure the source defines, and never on a list field.
	const countMeasure =
		list === null &&
		request.countMeasure &&
		source.measures.some((m) => m.name === request.countMeasure)
			? request.countMeasure
			: undefined;
	const asked: ValuesRequest = { ...request, countMeasure };
	const key = cacheKey(asked, policy.id, source.hasRowFilter, list);
	const now = Date.now();
	// Not once the data behind it has changed, the same rule ranges follow.
	// See lib/freshness.
	const cached = shareable ? cache.get(key) : undefined;
	if (
		cached &&
		cached.expiresAt > now &&
		!changedSince(request.sourceKey, cached.computedAt)
	) {
		return { ...cached.value, source: "cache" };
	}

	const existing = shareable ? inflight.get(key) : undefined;
	if (existing) return existing;

	// The same question in the shared tier, so a list one replica read is
	// reused on every other. Keyed and guarded exactly as answers are.
	const sharedKey = buildSharedKey(
		source,
		policy,
		"values",
		requestIdentity(asked, list),
	);

	// Finished in a callback rather than inside the body. The body can throw
	// before its first await, on a filter naming an unknown field, and a
	// finally there would run before the promise is registered below, leaving
	// a rejected promise in the map that every later caller with the same key
	// would be handed.
	const pending = (async (): Promise<ValuesResult> => {
		if (shareable) {
			const held = await sharedValueGet<ValuesResult>(sharedKey);
			if (held) {
				cache.set(key, {
					value: held.value,
					computedAt: held.computedAt,
					expiresAt: held.expiresAt,
				});
				evictIfNeeded();
				return { ...held.value, source: "cache" };
			}
		}

		// Reuse the compiler so the filter and identifier handling is the
		// same as any other read, with one place deciding how a value is bound.
		const given = filtersOf(request.filters ?? []);
		const filters = [...given.filters];
		const search = request.search?.trim() ?? "";
		if (search !== "") {
			filters.push({
				field: request.field,
				op: "contains",
				value: search,
			});
		}

		const compiled =
			list !== null
				? itemListQuery(source, request.field, {
						filters,
						where: given.where,
						search,
						limit,
						offset,
					})
				: compileQuery(source, {
						sourceKey: request.sourceKey,
						dimensions: [request.field],
						measures: countMeasure ? [countMeasure] : [],
						filters,
						...(given.where ? { where: given.where } : {}),
						sort: [{ field: request.field, direction: "asc" }],
						// Each value once, on a table as well as a metric view.
						distinct: true,
						// One extra row reveals whether another page exists.
						limit: limit + 1,
						offset,
						transforms: [],
					});

		const rows = plainDates(
			identity.userToken
				? await queryAsUser(
						identity.userToken,
						compiled.sql,
						compiled.params,
						identity.email.toLowerCase(),
					)
				: !isDatabricksApp
					? await (
							await import("../data/localSession")
						).queryLocally(compiled.sql, compiled.params)
					: (() => {
							throw new QueryAccessError(
								"A user token is required to read column values.",
							);
						})(),
		);

		const truncated = rows.length > limit;
		const kept = (truncated ? rows.slice(0, limit) : rows).filter(
			(row) =>
				row[request.field] !== null &&
				row[request.field] !== undefined &&
				row[request.field] !== "",
		);
		const values = kept.map((row) => String(row[request.field]));
		const counts = countMeasure
			? kept.map((row) => {
					const n = Number(row[countMeasure]);
					return row[countMeasure] === null || !Number.isFinite(n)
						? null
						: n;
				})
			: undefined;

		const result: ValuesResult = {
			values,
			...(counts ? { counts } : {}),
			...(list !== null ? { list: true } : {}),
			truncated,
			source: "warehouse",
		};

		if (shareable) {
			// Dated from here rather than from the start of the request, so
			// a slow warehouse does not shorten the life of its own answer.
			const computedAt = Date.now();
			// Four times the result TTL, matching ranges. The set of values
			// a column takes changes when the data lands, not while somebody
			// is using a filter, so holding these as briefly as a query
			// answer refetched them constantly for no change.
			const expiresAt =
				computedAt + settings().resultTtlSeconds * 4 * 1000;
			cache.set(key, { value: result, computedAt, expiresAt });
			evictIfNeeded();
			sharedValueSet(
				sharedKey,
				policy,
				source,
				result,
				computedAt,
				expiresAt,
			);
		}
		return result;
	})().finally(() => {
		if (inflight.get(key) === pending) inflight.delete(key);
	});

	if (shareable) inflight.set(key, pending);
	return pending;
}

// The most distinct lists read before they are split into items. A list field
// holds combinations, and there are far fewer of them than rows.
const maxItemLists = 50000;

// The single items of a list field, each once, in order. The distinct lists
// the filters leave are read first through the ordinary compiler, so access,
// filters and identifiers are handled as for any other read, and then split
// on the separator.
function itemListQuery(
	source: NonNullable<ReturnType<typeof getSource>>,
	field: string,
	input: {
		filters: QueryFilter[];
		where: ReturnType<typeof filtersOf>["where"];
		search: string;
		limit: number;
		offset: number;
	},
): { sql: string; params: Record<string, unknown> } {
	const inner = compileQuery(source, {
		sourceKey: source.sourceKey,
		dimensions: [field],
		measures: [],
		filters: input.filters,
		...(input.where ? { where: input.where } : {}),
		sort: [],
		distinct: true,
		limit: maxItemLists,
		offset: 0,
		transforms: [],
	});
	const column = quoteIdent(field);
	// The field's separator is first turned into a unit separator character,
	// which no value holds, and the list split on that. split takes a pattern
	// on a warehouse, where a pipe or a slash would mean something, and the
	// unit separator means nothing in a pattern.
	const definition = source.dimensions.find((d) => d.name === field);
	const params: Record<string, unknown> = {
		...inner.params,
		item_sep: listSeparatorOf(definition?.listSeparator),
		item_unit: "\u001f",
	};
	const lines = [
		`SELECT DISTINCT TRIM(t.item) AS ${column}`,
		`FROM (${inner.sql}) s, LATERAL explode(split(REPLACE(CAST(s.${column} AS STRING), :item_sep, :item_unit), :item_unit)) AS t(item)`,
		`WHERE TRIM(t.item) <> ''`,
	];
	if (input.search !== "") {
		params.item_search = `%${input.search.toLowerCase()}%`;
		lines.push(`AND LOWER(TRIM(t.item)) LIKE :item_search`);
	}
	lines.push(`ORDER BY ${column} ASC`);
	lines.push(`LIMIT ${input.limit + 1}`);
	if (input.offset > 0) lines.push(`OFFSET ${input.offset}`);
	return { sql: lines.join("\n"), params };
}
