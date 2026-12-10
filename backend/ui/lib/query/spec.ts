import { transformKinds, type QueryTransform } from "./transform";
import {
	isValidOperator,
	operatorLabels,
	valuelessOperators,
	type SearchOperator,
} from "../search/types";

// What a client asks for. Every element is a name resolved against the
// semantic registry, never a SQL fragment. A request that names a field the
// source does not define is rejected rather than passed through.

export interface QueryFilter {
	field: string;
	op: SearchOperator;
	// Absent for is_empty / is_not_empty.
	value?: string;
	// Present for operators that take a set, such as an "in" style filter
	// expressed by the UI as multiple accepted values.
	values?: string[];
	// Keeps the rows the condition does not match. A row whose value is blank
	// does not match anything, so it is kept: "not Hardware" includes the rows
	// with no division at all, which is what somebody excluding one value
	// expects.
	negate?: boolean;
}

export interface QuerySort {
	field: string;
	direction: "asc" | "desc";
}

// The spread of a measure across a grain, worked out by the warehouse.
//
// A metric view answers in aggregates, so the shape of a measure is the shape
// of its values across whatever it is grouped by: order value across orders,
// margin across products. The flat query above cannot ask that, because the
// answer is one row per group while the values it is taken over run to tens of
// millions of rows. Asking for them and summarising here meant a limit, and a
// limit meant the first few hundred in whatever order they arrived, which for
// a box plot of eight divisions was five hundred orders from one of them.
//
// So the summarising happens where the rows are. `detail` names the grain the
// measure is evaluated at; `dimensions` on the spec stay the grouping, one box
// or one histogram each.
export interface QueryDistribution {
	// "summary" returns a five number summary and an outlier count per group.
	// "bins" returns a histogram of the values, and takes no grouping.
	kind: "summary" | "bins";
	detail: string[];
	// How many bins, for "bins". Ignored by "summary".
	bins?: number;
}

export interface QuerySpec {
	sourceKey: string;
	// Grouping fields. Empty means no aggregation, which is how detail and
	// lookup tables read raw rows.
	dimensions: string[];
	measures: string[];
	filters: QueryFilter[];
	// Alternatives. Each inner list is a set of conditions that must all hold,
	// and a row passes when any one set does. The whole of it applies on top of
	// filters, so "Region is West, and either Category is Hardware or Revenue
	// is over a million" is filters plus two groups.
	//
	// Absent on everything but a query somebody built by hand. A report's
	// filters are all conditions that narrow together, which is the plain list.
	anyOf?: QueryFilter[][];
	// Conditions nested to any depth, for a query written with brackets:
	// "Region is West and (Category is Hardware or Revenue over a million)".
	// Applied on top of filters and anyOf. A plain list and one level of
	// alternatives cover everything a report and the assistant ask, so this is
	// set only when somebody grouped conditions by hand.
	where?: FilterNode;
	sort: QuerySort[];
	limit: number;
	offset: number;
	// Figures worked out from the answer rather than asked of the warehouse.
	// Applied after the rows come back and before they are cached, so a hit
	// serves them too. Part of the cache key, since two specs differing only
	// in these are two different answers. Those that read every row are
	// worked out over the whole answer even when this spec asks for one page
	// of it. See lib/query/paging.
	transforms: QueryTransform[];
	// Set only by the distribution charts. Changes the shape of the answer
	// entirely, so it is compiled by its own branch rather than by adding
	// clauses to the flat query.
	distribution?: QueryDistribution;
	// Groups by the dimensions even on a table with no measure selected, so
	// each combination comes back once. Set by the list of a field's values,
	// never parsed from a request.
	distinct?: boolean;
}

// Upper bounds on the shape of a single request.
//
// These are a backstop against a malformed or runaway request, not a cost
// control and not a design rule:
//
//   Cost is bounded by maxLimit and by the warehouse timeout. Adding a column
//   to a listing does not multiply the work the way another million rows does,
//   so a low field count buys very little and costs real functionality: a
//   roster or an export is legitimately dozens of columns wide, and that is
//   exactly the kind of page this replaces.
//
//   What a given visual should use is the catalogue's business. A bar chart
//   with nine dimensions is a bad chart, and the catalogue says so per type,
//   where the reason can be explained to the author.
//
// So these sit far above anything the catalogue permits, and only refuse a
// request that is obviously not a real one. A test pins the relationship, since
// the dimension bound once sat below the table's own limit and a fourteen
// column roster was authored happily in the editor and then refused at query
// time, with nothing in the editor to suggest why.
export const maxDimensions = 100;
export const maxMeasures = 100;
export const maxFilters = 40;
// Each one is a pass over rows the warehouse has already returned, so the cost
// is small and bounded. This is a backstop against a malformed request rather
// than a design rule.
export const maxTransforms = 12;
export const maxLimit = 50000;
export const defaultLimit = 1000;
// The grain a distribution is taken at, as a count of fields. More than a
// handful is not a grain, it is a listing.
export const maxDistributionDetail = 4;
// Fewer than four bins is a bar chart with a worse label, and past a hundred
// the bars are thinner than the gaps between them.
export const minBins = 4;
export const maxBins = 100;
export const defaultBins = 20;

export class QuerySpecError extends Error {}

function asString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new QuerySpecError(`${label} must be a non-empty string`);
	}
	return value.trim();
}

function parseFilter(item: unknown, label: string): QueryFilter {
	if (!item || typeof item !== "object") {
		throw new QuerySpecError(`${label} must be an object`);
	}
	const o = item as Record<string, unknown>;
	const field = asString(o.field, `${label} field`);
	const op = asString(o.op, `${label} op`);
	if (!isValidOperator(op)) {
		throw new QuerySpecError(
			`${label} operator must be one of ${Object.keys(operatorLabels).join(", ")}`,
		);
	}
	// Only carried when set, so a filter that is not negated is spelled the
	// same way it always has been.
	const negate = o.negate === true ? { negate: true } : {};

	const operator = op as SearchOperator;
	if (valuelessOperators.has(operator)) {
		return { field, op: operator, ...negate };
	}

	if (Array.isArray(o.values)) {
		const values = o.values.map((v, j) =>
			asString(v, `${label} value ${j}`),
		);
		if (values.length === 0) {
			throw new QuerySpecError(`${label} has no values`);
		}
		return { field, op: operator, values, ...negate };
	}

	return {
		field,
		op: operator,
		value: asString(o.value, `${label} value`),
		...negate,
	};
}

// The most fields one search clause may look in.
const maxSearchFields = 40;

// Search clauses, which name several fields and match when the text is in any
// of them, split from the plain filters and written as condition trees: every
// word has to be found, each in any of the fields. A clause naming one field
// stays a plain filter.
function splitSearches(raw: unknown): { plain: unknown; searches: unknown[] } {
	if (!Array.isArray(raw)) return { plain: raw, searches: [] };
	const plain: unknown[] = [];
	const searches: unknown[] = [];
	for (const item of raw) {
		const o = item as Record<string, unknown> | null;
		// A whole condition tree held as one clause, which is how the smart
		// filter keeps a query with brackets, OR and NOT in the page state.
		// Checked as a tree by parseNode like any other.
		if (o && o.op === "tree") {
			if (o.tree && typeof o.tree === "object") searches.push(o.tree);
			continue;
		}
		const fields = Array.isArray(o?.fields)
			? (o.fields as unknown[]).filter(
					(f): f is string => typeof f === "string" && f !== "",
				)
			: [];
		if (
			!o ||
			o.op !== "contains" ||
			typeof o.value !== "string" ||
			fields.length < 2
		) {
			plain.push(item);
			continue;
		}
		const words = o.value
			.trim()
			.split(/\s+/)
			.filter((w) => w !== "");
		const named = [...new Set(fields)].slice(0, maxSearchFields);
		if (words.length === 0) continue;
		const perWord = words.map((word) => ({
			any: named.map((field) => ({ field, op: "contains", value: word })),
		}));
		searches.push(perWord.length === 1 ? perWord[0] : { all: perWord });
	}
	return { plain, searches };
}

function parseFilters(raw: unknown): QueryFilter[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		throw new QuerySpecError("filters must be an array");
	}
	if (raw.length > maxFilters) {
		throw new QuerySpecError(`at most ${maxFilters} filters are allowed`);
	}
	return raw.map((item, i) => parseFilter(item, `filter ${i}`));
}

// A condition, or conditions combined. "all" holds when every child holds, "any"
// when one does, "not" when its child does not.
export type FilterNode =
	| QueryFilter
	| { all: FilterNode[] }
	| { any: FilterNode[] }
	| { not: FilterNode };

// How deep brackets may nest. Far past anything written by hand, and low enough
// that a crafted request cannot recurse the parser into the ground.
export const maxFilterDepth = 8;

function parseNode(
	raw: unknown,
	label: string,
	depth: number,
	count: { leaves: number },
): FilterNode {
	if (depth > maxFilterDepth) {
		throw new QuerySpecError(
			`conditions nest more than ${maxFilterDepth} deep`,
		);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new QuerySpecError(`${label} must be an object`);
	}
	const o = raw as Record<string, unknown>;
	for (const key of ["all", "any"] as const) {
		if (key in o) {
			if (!Array.isArray(o[key]) || (o[key] as unknown[]).length === 0) {
				throw new QuerySpecError(
					`${label} ${key} must be a non-empty list`,
				);
			}
			const children = (o[key] as unknown[]).map((child, i) =>
				parseNode(child, `${label} ${key} ${i}`, depth + 1, count),
			);
			return key === "all" ? { all: children } : { any: children };
		}
	}
	if ("not" in o) {
		return { not: parseNode(o.not, `${label} not`, depth + 1, count) };
	}
	count.leaves++;
	return parseFilter(raw, label);
}

// Bounded together with the plain list, so splitting conditions into groups is
// not a way around the limit on how many a query may carry.
function parseAnyOf(raw: unknown, plain: number): QueryFilter[][] | null {
	if (raw === undefined || raw === null) return null;
	if (!Array.isArray(raw)) {
		throw new QuerySpecError("anyOf must be an array of condition lists");
	}
	let total = plain;
	const groups = raw.map((group, g) => {
		if (!Array.isArray(group) || group.length === 0) {
			throw new QuerySpecError(
				`anyOf group ${g} must be a non-empty list`,
			);
		}
		total += group.length;
		return group.map((item, i) =>
			parseFilter(item, `anyOf group ${g} condition ${i}`),
		);
	});
	if (total > maxFilters) {
		throw new QuerySpecError(`at most ${maxFilters} filters are allowed`);
	}
	return groups.length > 0 ? groups : null;
}

function parseSort(raw: unknown): QuerySort[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw new QuerySpecError("sort must be an array");

	return raw.map((item, i) => {
		if (!item || typeof item !== "object") {
			throw new QuerySpecError(`sort ${i} must be an object`);
		}
		const o = item as Record<string, unknown>;
		const direction =
			String(o.direction ?? "asc").toLowerCase() === "desc"
				? "desc"
				: "asc";
		return { field: asString(o.field, `sort ${i} field`), direction };
	});
}

function parseNameList(raw: unknown, label: string, max: number): string[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw))
		throw new QuerySpecError(`${label} must be an array`);
	if (raw.length > max) {
		throw new QuerySpecError(`at most ${max} ${label} are allowed`);
	}
	return raw.map((v, i) => asString(v, `${label} ${i}`));
}

// Derived figures, checked against what the query will actually return.
//
// Two rules, and both matter. Every column a transform reads has to be one the
// answer carries, which is the request's own fields plus anything an earlier
// transform produced, so the chain is validated in the order it runs. And a new
// name may not shadow a field the source defines, or a visual asking for that
// field would silently get the derived column instead.
function parseTransforms(
	raw: unknown,
	dimensions: string[],
	measures: string[],
): QueryTransform[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		throw new QuerySpecError("transforms must be an array");
	}
	if (raw.length > maxTransforms) {
		throw new QuerySpecError(
			`at most ${maxTransforms} transforms are allowed`,
		);
	}

	const known = new Set([...dimensions, ...measures]);
	const original = new Set(known);
	const out: QueryTransform[] = [];

	raw.forEach((item, i) => {
		if (!item || typeof item !== "object") {
			throw new QuerySpecError(`transform ${i} must be an object`);
		}
		const o = item as Record<string, unknown>;
		const kind = asString(o.kind, `transform ${i} kind`);
		if (!transformKinds.has(kind)) {
			throw new QuerySpecError(
				`transform ${i} kind must be one of ${[...transformKinds].join(", ")}`,
			);
		}

		const measure = asString(o.measure, `transform ${i} measure`);
		if (!known.has(measure)) {
			throw new QuerySpecError(
				`transform ${i} reads "${measure}", which this query does not return`,
			);
		}

		const as = asString(o.as, `transform ${i} name`);
		if (original.has(as)) {
			throw new QuerySpecError(
				`transform ${i} would name a column "${as}", which the source already defines`,
			);
		}

		if (kind === "ratio") {
			const denominator = asString(
				o.denominator,
				`transform ${i} denominator`,
			);
			if (!known.has(denominator)) {
				throw new QuerySpecError(
					`transform ${i} divides by "${denominator}", which this query does not return`,
				);
			}
			const scaleRaw = Number(o.scale ?? 1);
			const scale = Number.isFinite(scaleRaw) ? scaleRaw : 1;
			out.push({ kind, measure, denominator, as, scale });
		} else if (kind === "rank") {
			const direction =
				String(o.direction ?? "desc").toLowerCase() === "asc"
					? "asc"
					: "desc";
			out.push({ kind, measure, as, direction });
		} else {
			out.push({
				kind: kind as "percentOfTotal" | "runningTotal" | "indexTo",
				measure,
				as,
			});
		}

		known.add(as);
	});

	return out;
}

// Validates the shape of a client request. Field names are checked against the
// registry later, when the source is known.
export function parseQuerySpec(raw: unknown): QuerySpec {
	if (!raw || typeof raw !== "object") {
		throw new QuerySpecError("request body must be an object");
	}
	const o = raw as Record<string, unknown>;

	const limitRaw = Number(o.limit ?? defaultLimit);
	const limit = Number.isFinite(limitRaw)
		? Math.min(Math.max(Math.trunc(limitRaw), 1), maxLimit)
		: defaultLimit;

	const offsetRaw = Number(o.offset ?? 0);
	const offset = Number.isFinite(offsetRaw)
		? Math.max(Math.trunc(offsetRaw), 0)
		: 0;

	const dimensions = parseNameList(o.dimensions, "dimensions", maxDimensions);
	const measures = parseNameList(o.measures, "measures", maxMeasures);

	const distribution = parseDistribution(o.distribution);
	// A search over several fields arrives as one clause naming them all and is
	// taken out of the plain list, since "any of these fields" cannot be said
	// as conditions that all hold. It joins the condition tree instead.
	const { plain, searches } = splitSearches(o.filters);
	const filters = parseFilters(plain);
	const anyOf = parseAnyOf(o.anyOf, filters.length);
	// Counted against the same limit, so nesting is not a way around it.
	const count = {
		leaves:
			filters.length + (anyOf ?? []).reduce((n, g) => n + g.length, 0),
	};
	const given =
		o.where === undefined || o.where === null
			? null
			: parseNode(o.where, "where", 1, count);
	const searched = searches.map((search, i) =>
		parseNode(search, `search ${i}`, 1, count),
	);
	const parts = [...(given ? [given] : []), ...searched];
	const where: FilterNode | null =
		parts.length === 0
			? null
			: parts.length === 1
				? parts[0]
				: { all: parts };
	if (count.leaves > maxFilters) {
		throw new QuerySpecError(`at most ${maxFilters} filters are allowed`);
	}

	return {
		sourceKey: asString(o.sourceKey, "sourceKey"),
		dimensions,
		measures,
		filters,
		...(anyOf ? { anyOf } : {}),
		...(where ? { where } : {}),
		sort: parseSort(o.sort),
		limit,
		offset,
		transforms: parseTransforms(o.transforms, dimensions, measures),
		...(distribution ? { distribution } : {}),
	};
}

// Page filters as a list read outside a full query, such as by a value list
// or a range, split into the plain conditions and the condition tree that the
// search clauses and smart filter clauses become.
export function filtersOf(raw: unknown): {
	filters: QueryFilter[];
	where: FilterNode | null;
} {
	const { plain, searches } = splitSearches(raw);
	const filters = parseFilters(plain);
	const count = { leaves: filters.length };
	const parts = searches.map((search, i) =>
		parseNode(search, `search ${i}`, 1, count),
	);
	if (count.leaves > maxFilters) {
		throw new QuerySpecError(`at most ${maxFilters} filters are allowed`);
	}
	return {
		filters,
		where:
			parts.length === 0
				? null
				: parts.length === 1
					? parts[0]
					: { all: parts },
	};
}

function parseDistribution(raw: unknown): QueryDistribution | null {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "object") {
		throw new QuerySpecError("distribution must be an object");
	}
	const o = raw as Record<string, unknown>;

	const kind = o.kind;
	if (kind !== "summary" && kind !== "bins") {
		throw new QuerySpecError(
			'distribution.kind must be "summary" or "bins"',
		);
	}

	const detail = parseNameList(
		o.detail,
		"distribution.detail",
		maxDistributionDetail,
	);
	if (detail.length === 0) {
		throw new QuerySpecError(
			"distribution.detail must name the grain the measure is taken at",
		);
	}

	if (kind === "summary") return { kind, detail };

	const asked = Number(o.bins ?? defaultBins);
	const bins = Number.isFinite(asked)
		? Math.min(Math.max(Math.trunc(asked), minBins), maxBins)
		: defaultBins;

	return { kind, detail, bins };
}

// Canonical string for cache keying. Field order matters to the SQL, so it is
// preserved rather than sorted; filters are sorted so that two logically
// identical requests share a cache entry.
// One condition as a key. A negated one is marked, and one that is not is
// spelled exactly as it was before negation existed, so every query already
// cached keeps its key.
function filterKey(f: QueryFilter): string {
	const key = [
		f.field,
		f.op,
		// A list is written as JSON, so no two different lists join to the
		// same string.
		f.values ? JSON.stringify(f.values) : (f.value ?? ""),
	].join("\u0000");
	return f.negate ? `!${key}` : key;
}

// A condition tree as a key. Children of "all" and "any" are sorted, since the
// order they are written in does not change which rows they keep.
function nodeKey(node: FilterNode): string {
	if ("all" in node) return `&(${node.all.map(nodeKey).sort().join(",")})`;
	if ("any" in node) return `|(${node.any.map(nodeKey).sort().join(",")})`;
	if ("not" in node) return `!(${nodeKey(node.not)})`;
	return JSON.stringify(filterKey(node));
}

export function canonicalizeSpec(spec: QuerySpec): string {
	const filters = spec.filters.map(filterKey).sort();

	return JSON.stringify({
		s: spec.sourceKey,
		d: spec.dimensions,
		m: spec.measures,
		f: filters,
		// Only present when there are alternatives, for the same reason.
		...(spec.anyOf
			? {
					a: spec.anyOf
						.map((group) =>
							group.map(filterKey).sort().join("\u0001"),
						)
						.sort(),
				}
			: {}),
		// Only present when conditions were grouped, so every other query keeps
		// the key it had.
		...(spec.where ? { w: nodeKey(spec.where) } : {}),
		o: spec.sort.map((s) => `${s.field}:${s.direction}`),
		l: spec.limit,
		x: spec.offset,
		// A distribution asks a different question of the same fields, so two
		// specs differing only in it are two different answers.
		p: spec.distribution
			? [
					spec.distribution.kind,
					spec.distribution.detail.join(" "),
					spec.distribution.bins ?? 0,
				].join(":")
			: "",
		// Two specs differing only in what is derived from the answer are two
		// different answers, so the cache has to tell them apart.
		t: spec.transforms.map((t) =>
			[
				t.kind,
				t.measure,
				t.as,
				"denominator" in t ? t.denominator : "",
				"direction" in t ? t.direction : "",
				"scale" in t ? String(t.scale ?? "") : "",
			].join(" "),
		),
	});
}
