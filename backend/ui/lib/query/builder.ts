import { valuelessOperators } from "../search/types";
import { parsePeriod, periodRange } from "./relativeDates";
import { listSeparatorOf } from "../semantic/formatHint";
import {
	findField,
	findMissingField,
	quotedSourceRef,
	type SemanticField,
	type SemanticSource,
} from "../semantic/types";
import {
	QuerySpecError,
	defaultBins,
	type QueryFilter,
	type QuerySpec,
	type FilterNode,
} from "./spec";
import { distributionColumns } from "./visualSpec";

// Compiles a validated QuerySpec into Databricks SQL.
//
// Most sources are metric views, which carry their own semantic layer: each
// measure already defines its aggregation, read with MEASURE(), and the caller
// never writes SUM or AVG. That is the point of them. Re-deriving aggregation
// here would let the app disagree with every other consumer of the same view,
// which is exactly the drift metric views exist to prevent.
//
// Plain tables have no such layer, so their fields carry an expression the
// registry supplies.
//
// Two rules make this safe, both structural rather than a matter of
// remembering:
//
//   1. Every identifier in the output comes from the semantic registry. A
//      client sends field names; a name the source does not define is rejected
//      here rather than interpolated.
//   2. Every value from the client is bound as a named parameter. No client
//      value is ever concatenated into the SQL string.
//
// Row filtering is not this module's job. The query runs under the caller's
// own token, so Unity Catalog applies row filters and column masks during the
// scan. The platform deliberately does not reimplement them.

// A field the query names that its source used to publish and no longer does.
//
// Told apart from a name the source never had, because the two call for
// different things. A typo is the author's to fix, and a field that went away
// upstream is something the reader should be told happened rather than shown a
// warehouse error. The message names only the field and what became of it, so
// it is safe to pass to the reader as it is.
export class MissingFieldError extends QuerySpecError {
	readonly field: string;
	readonly renamedTo: string | null;

	constructor(
		field: string,
		renamedTo: string | null = null,
		detail: { sourceTitle?: string; candidate?: string | null } = {},
	) {
		const where = detail.sourceTitle
			? `the ${detail.sourceTitle} dataset`
			: "its dataset";
		super(
			renamedTo
				? `"${field}" was renamed to "${renamedTo}" in ${where}. This item still uses the old name.`
				: detail.candidate
					? `"${field}" is no longer in ${where}. It may have been renamed to "${detail.candidate}".`
					: `"${field}" is no longer in ${where}.`,
		);
		this.name = "MissingFieldError";
		this.field = field;
		this.renamedTo = renamedTo;
	}
}

// Every field name a spec refers to, wherever it sits.
export function specFieldNames(spec: QuerySpec): string[] {
	const names: string[] = [...spec.dimensions, ...spec.measures];
	const walk = (node: FilterNode) => {
		if ("all" in node) node.all.forEach(walk);
		else if ("any" in node) node.any.forEach(walk);
		else if ("not" in node) walk(node.not);
		else names.push(node.field);
	};
	spec.filters.forEach(walk);
	for (const group of spec.anyOf ?? []) group.forEach(walk);
	if (spec.where) walk(spec.where);
	for (const entry of spec.sort) names.push(entry.field);
	names.push(...(spec.distribution?.detail ?? []));
	return names;
}

// Throws MissingFieldError for the first field in the spec its source no
// longer publishes. Cheap, so it runs before any cache is asked. An answer
// cached before the field went would otherwise go on being served.
export function assertFieldsPresent(
	source: SemanticSource,
	spec: QuerySpec,
): void {
	if (!source.missingFields || source.missingFields.size === 0) return;
	for (const name of specFieldNames(spec)) missingFieldCheck(source, name);
}

function missingFieldCheck(source: SemanticSource, name: string): void {
	const missing = findMissingField(source, name);
	if (!missing) return;
	throw new MissingFieldError(name, missing.renamedTo, {
		sourceTitle: source.title,
		candidate: missing.renameCandidate,
	});
}

export interface CompiledQuery {
	sql: string;
	params: Record<string, unknown>;
	// Output column names in order, so the client reads the result set without
	// guessing.
	columns: string[];
}

// Databricks quotes identifiers with backticks. Metric view field names carry
// spaces, so every reference is quoted and embedded backticks are doubled.
export function quoteIdent(name: string): string {
	return `\`${name.replace(/`/g, "``")}\``;
}

// How a field is referenced in a SELECT, WHERE, GROUP BY or HAVING clause.
//
// For a metric view the reference is the field name, with measures wrapped in
// MEASURE(). For a table it is the expression the registry carries.
function fieldRef(source: SemanticSource, field: SemanticField): string {
	if (source.kind === "metric_view") {
		return field.kind === "measure"
			? `MEASURE(${quoteIdent(field.name)})`
			: quoteIdent(field.name);
	}

	if (!field.sqlExpr) {
		throw new QuerySpecError(
			`Field "${field.name}" on table source "${source.sourceKey}" has no expression`,
		);
	}
	return field.sqlExpr;
}

function isNumericType(dataType: string | null): boolean {
	return (
		dataType !== null &&
		/int|double|decimal|float|long|numeric|bigint|smallint/i.test(dataType)
	);
}

function isDateType(dataType: string | null): boolean {
	return dataType !== null && /date|timestamp/i.test(dataType);
}

function isTimestampType(dataType: string | null): boolean {
	return dataType !== null && /timestamp/i.test(dataType);
}

// The day after a calendar date written as YYYY-MM-DD, or null when the value
// is not one. A date on its own names a whole day, and against a timestamp
// column the end of that day is the start of the next.
export function nextDay(value: string): string | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return null;
	const [year, month, day] = match.slice(1).map(Number);
	const date = new Date(Date.UTC(year, month - 1, day));
	// Refuses a date that does not exist, such as the thirtieth of February,
	// which Date would otherwise roll into the next month.
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		return null;
	}
	date.setUTCDate(date.getUTCDate() + 1);
	return date.toISOString().slice(0, 10);
}

// A value matched literally inside a LIKE pattern, with the pattern characters
// and the escape character itself escaped by a backslash, which is the default
// escape on every warehouse the platform reads.
function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function buildFilterSql(
	source: SemanticSource,
	field: SemanticField,
	filter: QueryFilter,
	index: number,
	params: Record<string, unknown>,
): string {
	const expr = fieldRef(source, field);
	const marker = `f${index}`;

	// The newest value is read from the whole source, under the same access
	// as the query around it, so it is the newest the reader can see and is
	// not narrowed by the other filters on the page. A metric view will not
	// aggregate a dimension, so it is the first value in descending order
	// there, and the maximum on a table.
	if (filter.op === "is_latest") {
		if (field.kind === "measure") {
			throw new QuerySpecError(
				`"${field.name}" is a measure. Only a dimension has a newest value.`,
			);
		}
		const newest =
			source.kind === "metric_view"
				? `(SELECT ${expr} FROM ${quotedSourceRef(source)} WHERE ${expr} IS NOT NULL GROUP BY ${expr} ORDER BY ${expr} DESC LIMIT 1)`
				: `(SELECT MAX(${expr}) FROM ${quotedSourceRef(source)})`;
		return `${expr} = ${newest}`;
	}

	// One whole item of a list held as text, such as "Ann Lee; Bo Diaz", split
	// on the field's own separator. The list is put between separators with
	// the spaces around them taken out,
	// so an item is found only between two of them, and "Bo" does not match
	// "Bo Diaz". Written with LIKE rather than a split so it runs the same on
	// every warehouse the platform reads.
	if (filter.op === "has_item") {
		if (field.kind === "measure") {
			throw new QuerySpecError(
				`"${field.name}" is a measure. Only a dimension holds items.`,
			);
		}
		const items = (
			filter.values && filter.values.length > 0
				? filter.values
				: [filter.value ?? ""]
		)
			.map((item) => String(item).trim())
			.filter((item) => item !== "");
		if (items.length === 0) {
			throw new QuerySpecError(
				`An item match on "${field.name}" names no item`,
			);
		}
		// The separator goes in as a parameter, so a new line or a pipe needs
		// no escaping in the statement, and no field setting can write SQL.
		const separator = listSeparatorOf(field.listSeparator);
		const sep = `${marker}_sep`;
		const padded = `${marker}_sep_after`;
		const leading = `${marker}_sep_before`;
		params[sep] = separator;
		params[padded] = `${separator} `;
		params[leading] = ` ${separator}`;
		// Cast, since CONCAT takes any type and Postgres will not guess one
		// for a bare parameter.
		const at = `CAST(:${sep} AS STRING)`;
		const list = `CONCAT(${at}, REPLACE(REPLACE(LOWER(COALESCE(CAST(${expr} AS STRING), '')), :${padded}, ${at}), :${leading}, ${at}), ${at})`;
		const parts = items.map((item, i) => {
			const name = `${marker}_${i}`;
			params[name] =
				`%${separator}${escapeLike(item.toLowerCase())}${separator}%`;
			return `${list} LIKE :${name}`;
		});
		return parts.length === 1 ? parts[0] : `(${parts.join(" OR ")})`;
	}

	// A period that moves with the calendar, turned into dates on the day the
	// query is built. See lib/query/relativeDates.
	if (filter.op === "within") {
		const period = parsePeriod(filter.value ?? "");
		if (!period) {
			throw new QuerySpecError(
				`"${filter.value ?? ""}" is not a period, such as last90d or thisquarter`,
			);
		}
		const range = periodRange(period, new Date());
		params[`${marker}_from`] = range.from;
		params[`${marker}_until`] = range.until;
		return `(${expr} >= CAST(:${marker}_from AS TIMESTAMP) AND ${expr} < CAST(:${marker}_until AS TIMESTAMP))`;
	}

	if (valuelessOperators.has(filter.op)) {
		return filter.op === "is_empty"
			? `(${expr} IS NULL OR CAST(${expr} AS STRING) = '')`
			: `(${expr} IS NOT NULL AND CAST(${expr} AS STRING) <> '')`;
	}

	// A set of accepted values becomes an IN over individually bound markers,
	// compared the same way a single value is.
	//
	// Every value arrives from a client as a string, so a set was matched
	// against the column as it stands: on a boolean that is a type mismatch the
	// warehouse refuses outright, on a timestamp it is a comparison that never
	// matches, and on text it was the one case-sensitive comparison in a module
	// whose whole rule is that a reader never has to guess at casing.
	if (filter.values && filter.values.length > 0) {
		const numeric = isNumericType(field.dataType);
		const date = isDateType(field.dataType);

		// A calendar date against a timestamp matches the whole day rather
		// than its first instant, so each one becomes a range of its own.
		const days = isTimestampType(field.dataType)
			? filter.values.map((value) => nextDay(String(value)))
			: [];
		if (days.length > 0 && days.some((d) => d !== null)) {
			const parts = filter.values.map((value, i) => {
				const name = `${marker}_${i}`;
				params[name] = value;
				const end = days[i];
				if (end === null) {
					return `${expr} = CAST(:${name} AS TIMESTAMP)`;
				}
				params[`${name}_end`] = end;
				return `(${expr} >= CAST(:${name} AS TIMESTAMP) AND ${expr} < CAST(:${name}_end AS TIMESTAMP))`;
			});
			const any = `(${parts.join(" OR ")})`;
			return filter.op === "neq" ? `NOT ${any}` : any;
		}

		const markers = filter.values.map((value, i) => {
			const name = `${marker}_${i}`;
			params[name] = numeric ? Number(value) : value;
			if (numeric) return `:${name}`;
			return date ? `CAST(:${name} AS TIMESTAMP)` : `LOWER(:${name})`;
		});

		// Coalesced, so a row with no value is excluded by an IN and kept by a
		// NOT IN rather than both dropping it: NOT IN against NULL is NULL,
		// which is not a match.
		const target =
			numeric || date
				? expr
				: `LOWER(COALESCE(CAST(${expr} AS STRING), ''))`;

		return filter.op === "neq"
			? `${target} NOT IN (${markers.join(", ")})`
			: `${target} IN (${markers.join(", ")})`;
	}

	const value = filter.value ?? "";
	const numeric = isNumericType(field.dataType);
	const date = isDateType(field.dataType);

	switch (filter.op) {
		case "eq":
		case "neq": {
			const operator = filter.op === "eq" ? "=" : "<>";
			if (numeric) {
				params[marker] = Number(value);
				return `${expr} ${operator} :${marker}`;
			}
			if (date) {
				params[marker] = value;
				const end = isTimestampType(field.dataType)
					? nextDay(String(value))
					: null;
				if (end !== null) {
					// The whole day, from its first instant up to the next
					// day's, rather than only midnight.
					params[`${marker}_end`] = end;
					return filter.op === "eq"
						? `(${expr} >= CAST(:${marker} AS TIMESTAMP) AND ${expr} < CAST(:${marker}_end AS TIMESTAMP))`
						: `(${expr} < CAST(:${marker} AS TIMESTAMP) OR ${expr} >= CAST(:${marker}_end AS TIMESTAMP))`;
				}
				return `${expr} ${operator} CAST(:${marker} AS TIMESTAMP)`;
			}
			params[marker] = value;
			return `LOWER(COALESCE(CAST(${expr} AS STRING), '')) ${operator} LOWER(:${marker})`;
		}
		case "contains":
			params[marker] = `%${value}%`;
			return `LOWER(COALESCE(CAST(${expr} AS STRING), '')) LIKE LOWER(:${marker})`;
		case "starts_with":
			params[marker] = `${value}%`;
			return `LOWER(COALESCE(CAST(${expr} AS STRING), '')) LIKE LOWER(:${marker})`;
		case "ends_with":
			params[marker] = `%${value}`;
			return `LOWER(COALESCE(CAST(${expr} AS STRING), '')) LIKE LOWER(:${marker})`;
		case "like":
			params[marker] = value;
			return `LOWER(COALESCE(CAST(${expr} AS STRING), '')) LIKE LOWER(:${marker})`;
		case "gt":
		case "gte":
		case "lt":
		case "lte": {
			const operator = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[
				filter.op
			];
			if (date) {
				// Up to and including a calendar date, or after one, on a
				// timestamp column is measured from the start of the next
				// day. Otherwise the named day would end at its midnight.
				const end =
					(filter.op === "lte" || filter.op === "gt") &&
					isTimestampType(field.dataType)
						? nextDay(String(value))
						: null;
				if (end !== null) {
					params[marker] = end;
					return `${expr} ${filter.op === "lte" ? "<" : ">="} CAST(:${marker} AS TIMESTAMP)`;
				}
				params[marker] = value;
				return `${expr} ${operator} CAST(:${marker} AS TIMESTAMP)`;
			}
			params[marker] = numeric ? Number(value) : value;
			return `${expr} ${operator} :${marker}`;
		}
		default:
			throw new QuerySpecError(`Unsupported operator "${filter.op}"`);
	}
}

// Where a histogram cuts its range. Bins spread over the full extent of money
// data put every value in one bar and leave the other twenty nine empty, so
// the range runs from the first percentile to the ninety ninth and the two
// tails fold into the end bins rather than being dropped.
const binLowQuantile = 0.01;
const binHighQuantile = 0.99;

// Quantiles are read to about one part in ten thousand rather than exactly.
//
// An exact percentile has to sort the whole set, and a box plot of order value
// by division is taken over thirty six million orders: fourteen seconds against
// five for the same picture. On the same data the approximate median came back
// at 1,247.48 where the exact one is 1,247.91, which is three hundredths of a
// percent and a fraction of a pixel.
//
// The whiskers and the outlier count are not approximated. Those are real
// values compared against the fence, so the ends of the box are always figures
// that exist in the data.
const quantileAccuracy = 10000;

function quantile(expr: string, fraction: number): string {
	return `approx_percentile(${expr}, ${fraction}, ${quantileAccuracy})`;
}

interface ResolvedFilters {
	params: Record<string, unknown>;
	whereParts: string[];
	havingParts: string[];
}

// Dimension filters restrict rows before aggregation and push down into the
// underlying table; measure filters restrict groups after it. Resolved once so
// the flat and distribution branches cannot disagree about either.
function resolveFilters(
	source: SemanticSource,
	spec: QuerySpec,
): ResolvedFilters {
	const params: Record<string, unknown> = {};
	const whereParts: string[] = [];
	const havingParts: string[] = [];
	// One counter across every condition, so no two share a parameter marker.
	let index = 0;

	const compile = (filter: QueryFilter) => {
		const field = findField(source, filter.field);
		if (!field) {
			throw new QuerySpecError(
				`Unknown field "${filter.field}" on source "${source.sourceKey}"`,
			);
		}
		const text = buildFilterSql(source, field, filter, index++, params);
		// IS NOT TRUE rather than NOT, because NOT of a comparison with a
		// blank is blank and the row would be dropped. Excluding a value is
		// meant to keep the rows that do not have it, blanks included.
		return {
			kind: field.kind,
			sql: filter.negate ? `((${text}) IS NOT TRUE)` : text,
		};
	};

	for (const filter of spec.filters) {
		const { kind, sql } = compile(filter);
		if (kind === "measure") havingParts.push(sql);
		else whereParts.push(sql);
	}

	if (spec.anyOf && spec.anyOf.length > 0) {
		const groups = spec.anyOf.map((group) => group.map(compile));
		const kinds = new Set(groups.flat().map((c) => c.kind));

		// A dimension is tested per row before grouping and a measure per
		// group after it, so an alternative between the two has no single
		// place in the statement where both halves mean anything.
		if (kinds.size > 1) {
			throw new QuerySpecError(
				"An OR cannot mix a dimension and a measure. Keep either side of it to one kind.",
			);
		}

		const either = groups
			.map((group) => `(${group.map((c) => c.sql).join(" AND ")})`)
			.join(" OR ");
		if (kinds.has("measure")) havingParts.push(`(${either})`);
		else whereParts.push(`(${either})`);
	}

	// A condition tree. Every part of it has to land in one clause: a
	// dimension is tested per row before grouping and a measure per group
	// after it, so a bracket holding both kinds under OR or NOT has no single
	// place in the statement where it means anything. Under AND it does not
	// need one: a top-level AND is split, each side going to its own clause,
	// so "Region is West and (Revenue over 1m or Units over 50)" is a WHERE
	// and a HAVING.
	const whole = (
		node: FilterNode,
	): { kind: "dimension" | "measure"; sql: string } => {
		if ("all" in node || "any" in node) {
			const children = ("all" in node ? node.all : node.any).map(whole);
			const kinds = new Set(children.map((c) => c.kind));
			if (kinds.size > 1) {
				throw new QuerySpecError(
					"A bracketed OR cannot mix a dimension and a measure. Keep everything inside one OR to one kind, or join them with AND.",
				);
			}
			const joiner = "all" in node ? " AND " : " OR ";
			return {
				kind: children[0].kind,
				sql: `(${children.map((c) => c.sql).join(joiner)})`,
			};
		}
		if ("not" in node) {
			const inner = whole(node.not);
			return { kind: inner.kind, sql: `((${inner.sql}) IS NOT TRUE)` };
		}
		return compile(node);
	};

	const place = (node: FilterNode) => {
		if ("all" in node) {
			for (const child of node.all) place(child);
			return;
		}
		const { kind, sql } = whole(node);
		if (kind === "measure") havingParts.push(sql);
		else whereParts.push(sql);
	};

	if (spec.where) place(spec.where);

	return { params, whereParts, havingParts };
}

function requireField(
	source: SemanticSource,
	name: string,
	kind: "dimension" | "measure",
): SemanticField {
	const field = findField(source, name, kind);
	if (!field) {
		throw new QuerySpecError(
			`Unknown ${kind} "${name}" on source "${source.sourceKey}"`,
		);
	}
	return field;
}

// The spread of one measure across a grain, summarised by the warehouse.
//
// Both shapes start from the same inner query: the measure evaluated once per
// distinct combination of the detail fields, which is the set of values whose
// shape is being described. None of that set comes back to the client, only
// the summary of it.
function compileDistribution(
	source: SemanticSource,
	spec: QuerySpec,
): CompiledQuery {
	const distribution = spec.distribution;
	if (!distribution) throw new QuerySpecError("No distribution to compile");

	if (spec.measures.length !== 1) {
		throw new QuerySpecError(
			"A distribution describes exactly one measure",
		);
	}
	if (distribution.kind === "bins" && spec.dimensions.length > 0) {
		throw new QuerySpecError(
			"A binned distribution has no grouping. One histogram draws one set of values",
		);
	}
	if (distribution.kind === "summary" && spec.dimensions.length > 1) {
		throw new QuerySpecError(
			"A summarized distribution groups by at most one field, one box each",
		);
	}

	const measure = requireField(source, spec.measures[0], "measure");
	const groups = spec.dimensions.map((name) =>
		requireField(source, name, "dimension"),
	);
	const details = distribution.detail.map((name) =>
		requireField(source, name, "dimension"),
	);

	const { params, whereParts, havingParts } = resolveFilters(source, spec);

	// Prefixed so it cannot collide with a field name, which on these sources
	// is any phrase the author of the view wrote.
	const value = quoteIdent("__value");
	const groupAliases = groups.map((g) => quoteIdent(g.name));

	const detailSelect = [
		...groups.map((g) => {
			const ref = fieldRef(source, g);
			return ref === quoteIdent(g.name)
				? ref
				: `${ref} AS ${quoteIdent(g.name)}`;
		}),
		`${fieldRef(source, measure)} AS ${value}`,
	];
	const detailGroupBy = [...groups, ...details].map((f) =>
		fieldRef(source, f),
	);

	const inner = [
		`SELECT ${detailSelect.join(", ")}`,
		`FROM ${quotedSourceRef(source)}`,
	];
	if (whereParts.length > 0) inner.push(`WHERE ${whereParts.join(" AND ")}`);
	inner.push(`GROUP BY ${detailGroupBy.join(", ")}`);
	if (havingParts.length > 0) {
		inner.push(`HAVING ${havingParts.join(" AND ")}`);
	}

	const c = distributionColumns;

	if (distribution.kind === "bins") {
		const bins = distribution.bins ?? defaultBins;
		const lo = quoteIdent("__lo");
		const hi = quoteIdent("__hi");
		const bucket = quoteIdent("__bucket");
		const width = `((e.${hi} - e.${lo}) / ${bins})`;

		const sql = [
			"WITH detail AS (",
			inner.join("\n"),
			"),",
			"edges AS (",
			`SELECT ${quantile(value, binLowQuantile)} AS ${lo},`,
			`       ${quantile(value, binHighQuantile)} AS ${hi}`,
			`FROM detail WHERE ${value} IS NOT NULL`,
			"),",
			"placed AS (",
			// Values outside the trimmed range land in the end bins rather
			// than being dropped, so the bars still account for every value.
			`SELECT LEAST(${bins}, GREATEST(1, CASE WHEN e.${hi} <= e.${lo} THEN 1`,
			`       ELSE CAST(FLOOR((d.${value} - e.${lo}) / ${width}) AS INT) + 1 END)) AS ${bucket}`,
			`FROM detail d CROSS JOIN edges e`,
			`WHERE d.${value} IS NOT NULL`,
			"),",
			// Every bin is listed even when nothing fell in it. A bin missing
			// from the answer draws as a missing bar, which reads as a gap in
			// the data rather than as a count of zero.
			`bins AS (SELECT explode(sequence(1, ${bins})) AS ${bucket})`,
			`SELECT e.${lo} + (e.${hi} - e.${lo}) * (b.${bucket} - 1) / ${bins} AS ${quoteIdent(c.binStart)},`,
			`       e.${lo} + (e.${hi} - e.${lo}) * b.${bucket} / ${bins} AS ${quoteIdent(c.binEnd)},`,
			`       COUNT(p.${bucket}) AS ${quoteIdent(c.count)}`,
			"FROM bins b CROSS JOIN edges e",
			`LEFT JOIN placed p ON p.${bucket} = b.${bucket}`,
			`GROUP BY b.${bucket}, e.${lo}, e.${hi}`,
			`ORDER BY b.${bucket}`,
			`LIMIT ${bins}`,
		].join("\n");

		return { sql, params, columns: [c.binStart, c.binEnd, c.count] };
	}

	const q1 = quoteIdent("__q1");
	const med = quoteIdent("__med");
	const q3 = quoteIdent("__q3");
	const n = quoteIdent("__n");
	const fence = `1.5 * (q.${q3} - q.${q1})`;
	const below = `d.${value} < q.${q1} - ${fence}`;
	const above = `d.${value} > q.${q3} + ${fence}`;

	const quartileGroupBy =
		groupAliases.length > 0 ? `GROUP BY ${groupAliases.join(", ")}` : "";
	// Null safe, because a grouping field with no value is a group like any
	// other and an equality join would drop it.
	const joinOn =
		groupAliases.length > 0
			? ` ON ${groupAliases.map((a) => `d.${a} <=> q.${a}`).join(" AND ")}`
			: "";

	const outerGroupBy = [
		...groupAliases.map((a) => `q.${a}`),
		`q.${n}`,
		`q.${q1}`,
		`q.${med}`,
		`q.${q3}`,
	].join(", ");

	// Ranking, so a source with sixty eight areas can draw the twelve worth
	// looking at rather than the twelve whose names sort first. Sorting on the
	// measure means sorting on its median, which is the one number that stands
	// for a box.
	const orderParts: string[] = [];
	for (const entry of spec.sort) {
		const direction = entry.direction === "desc" ? "DESC" : "ASC";
		if (entry.field === measure.name) {
			orderParts.push(`${quoteIdent(c.median)} ${direction}`);
			continue;
		}
		const alias = groups.find((g) => g.name === entry.field);
		if (!alias) {
			throw new QuerySpecError(
				`A distribution sorts by its measure or by what it groups by, not by "${entry.field}"`,
			);
		}
		orderParts.push(`${quoteIdent(alias.name)} ${direction}`);
	}
	if (orderParts.length === 0 && groupAliases.length > 0) {
		orderParts.push(`${groupAliases[0]} ASC`);
	}

	const sql = [
		"WITH detail AS (",
		inner.join("\n"),
		"),",
		"quartiles AS (",
		`SELECT ${[...groupAliases, `COUNT(${value}) AS ${n}`].join(", ")},`,
		`       ${quantile(value, 0.25)} AS ${q1},`,
		`       ${quantile(value, 0.5)} AS ${med},`,
		`       ${quantile(value, 0.75)} AS ${q3}`,
		"FROM detail",
		quartileGroupBy,
		")",
		`SELECT ${[
			...groupAliases.map((a) => `q.${a}`),
			`q.${n} AS ${quoteIdent(c.count)}`,
			// The whisker reaches the furthest value still inside the fence,
			// not the fence itself. A whisker drawn at the fence claims a
			// value that is not in the data.
			`MIN(CASE WHEN NOT (${below}) THEN d.${value} END) AS ${quoteIdent(c.lowerWhisker)}`,
			`q.${q1} AS ${quoteIdent(c.lowerQuartile)}`,
			`q.${med} AS ${quoteIdent(c.median)}`,
			`q.${q3} AS ${quoteIdent(c.upperQuartile)}`,
			`MAX(CASE WHEN NOT (${above}) THEN d.${value} END) AS ${quoteIdent(c.upperWhisker)}`,
			// A count rather than the values. Nine hundred thousand outlying
			// orders cannot be drawn, and how many there are is the part that
			// gets read anyway.
			`COUNT(CASE WHEN ${below} OR ${above} THEN 1 END) AS ${quoteIdent(c.outliers)}`,
		].join(", ")}`,
		`FROM quartiles q ${groupAliases.length > 0 ? "JOIN" : "CROSS JOIN"} detail d${joinOn}`,
		`GROUP BY ${outerGroupBy}`,
		orderParts.length > 0 ? `ORDER BY ${orderParts.join(", ")}` : "",
		`LIMIT ${spec.limit}`,
	]
		.filter((line) => line !== "")
		.join("\n");

	return {
		sql,
		params,
		columns: [
			...groups.map((g) => g.name),
			c.count,
			c.lowerWhisker,
			c.lowerQuartile,
			c.median,
			c.upperQuartile,
			c.upperWhisker,
			c.outliers,
		],
	};
}

// Rows limited to given combinations of values, compared exactly as text.
//
// Only ever built by the server, from values it recorded, never from a
// request. Kept apart from the filters a client can send for that reason, and
// because it compares differently: a client filter ignores case so a reader
// never has to guess at it, where this has to match exactly what a row filter
// allowed and nothing more.
export interface RowRestriction {
	fields: string[];
	// One entry per allowed combination, in the order of fields. Null matches
	// a row with nothing in that field.
	tuples: (string | null)[][];
}

function restrictionSql(
	source: SemanticSource,
	restriction: RowRestriction,
	params: Record<string, unknown>,
): string {
	if (restriction.tuples.length === 0) return "FALSE";
	const refs = restriction.fields.map((name) => {
		const field = findField(source, name, "dimension");
		if (!field) {
			missingFieldCheck(source, name);
			throw new QuerySpecError(
				`Unknown dimension "${name}" on source "${source.sourceKey}"`,
			);
		}
		return fieldRef(source, field);
	});
	const alternatives = restriction.tuples.map((tuple, t) => {
		const parts = refs.map((ref, f) => {
			const value = tuple[f];
			if (value === null || value === undefined) return `${ref} IS NULL`;
			const marker = `restrict_${t}_${f}`;
			params[marker] = value;
			return `CAST(${ref} AS STRING) = :${marker}`;
		});
		return parts.length === 1 ? parts[0] : `(${parts.join(" AND ")})`;
	});
	return `(${alternatives.join(" OR ")})`;
}

// Every combination of the given fields that the person running it can see,
// as text, and at most the limit of them. Asked under that person's own token,
// so their row filter decides the answer.
export function compileDistinctValues(
	source: SemanticSource,
	fields: string[],
	limit: number,
): CompiledQuery {
	const refs = fields.map((name) => {
		const field = findField(source, name, "dimension");
		if (!field) {
			missingFieldCheck(source, name);
			throw new QuerySpecError(
				`Unknown dimension "${name}" on source "${source.sourceKey}"`,
			);
		}
		return fieldRef(source, field);
	});
	const select = refs.map((ref, i) => `CAST(${ref} AS STRING) AS v${i}`);
	return {
		sql: [
			`SELECT ${select.join(", ")}`,
			`FROM ${quotedSourceRef(source)}`,
			`GROUP BY ${refs.join(", ")}`,
			`LIMIT ${Math.max(1, Math.floor(limit))}`,
		].join("\n"),
		params: {},
		columns: refs.map((_, i) => `v${i}`),
	};
}

export function compileQuery(
	source: SemanticSource,
	spec: QuerySpec,
	options: { restriction?: RowRestriction } = {},
): CompiledQuery {
	assertFieldsPresent(source, spec);
	if (spec.distribution) return compileDistribution(source, spec);

	if (spec.dimensions.length === 0 && spec.measures.length === 0) {
		throw new QuerySpecError(
			"A query needs at least one dimension or measure",
		);
	}

	const { params, whereParts, havingParts } = resolveFilters(source, spec);
	if (options.restriction) {
		whereParts.push(restrictionSql(source, options.restriction, params));
	}
	const selectParts: string[] = [];
	const groupByParts: string[] = [];
	const columns: string[] = [];

	for (const name of spec.dimensions) {
		const field = findField(source, name, "dimension");
		if (!field) {
			throw new QuerySpecError(
				`Unknown dimension "${name}" on source "${source.sourceKey}"`,
			);
		}
		const ref = fieldRef(source, field);
		// A metric view dimension is already its own name, so aliasing it to
		// itself just adds noise.
		selectParts.push(
			ref === quoteIdent(field.name)
				? ref
				: `${ref} AS ${quoteIdent(field.name)}`,
		);
		groupByParts.push(ref);
		columns.push(field.name);
	}

	for (const name of spec.measures) {
		const field = findField(source, name, "measure");
		if (!field) {
			throw new QuerySpecError(
				`Unknown measure "${name}" on source "${source.sourceKey}"`,
			);
		}
		selectParts.push(
			`${fieldRef(source, field)} AS ${quoteIdent(field.name)}`,
		);
		columns.push(field.name);
	}

	const orderParts: string[] = [];
	for (const entry of spec.sort) {
		const field = findField(source, entry.field);
		if (!field) {
			throw new QuerySpecError(
				`Unknown sort field "${entry.field}" on source "${source.sourceKey}"`,
			);
		}
		// Ordering by the output alias avoids evaluating a measure twice and is
		// valid whether or not the query aggregates.
		orderParts.push(
			`${quoteIdent(field.name)} ${entry.direction === "desc" ? "DESC" : "ASC"}`,
		);
	}

	// A metric view always aggregates: selecting dimensions alone still reads
	// through the view's grain, and GROUP BY is what makes that explicit. A
	// table only aggregates when a measure is present, so a dimensions-only
	// query against one reads raw rows, which is what detail tables want. A
	// list of a field's values asks for distinct, which groups a table too.
	const aggregates =
		source.kind === "metric_view" ||
		spec.measures.length > 0 ||
		spec.distinct === true;

	const lines = [
		`SELECT ${selectParts.join(", ")}`,
		`FROM ${quotedSourceRef(source)}`,
	];
	if (whereParts.length > 0) lines.push(`WHERE ${whereParts.join(" AND ")}`);
	if (aggregates && groupByParts.length > 0) {
		lines.push(`GROUP BY ${groupByParts.join(", ")}`);
	}
	if (havingParts.length > 0) {
		if (!aggregates) {
			throw new QuerySpecError(
				"A measure filter requires at least one measure in the query",
			);
		}
		lines.push(`HAVING ${havingParts.join(" AND ")}`);
	}
	if (orderParts.length > 0) lines.push(`ORDER BY ${orderParts.join(", ")}`);

	// Limit and offset are bounded integers from parseQuerySpec, so they are
	// safe to inline. Databricks does not accept bound parameters in LIMIT.
	lines.push(`LIMIT ${spec.limit}`);
	if (spec.offset > 0) lines.push(`OFFSET ${spec.offset}`);

	return { sql: lines.join("\n"), params, columns };
}
