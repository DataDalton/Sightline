import { sql } from "../data/lakebase";
import type { Identity } from "../auth/identity";
import { parseMetricViewFields } from "./metricViewDefinition";
import { parseMetricViewCalculations } from "./metricViewCalculations";
import { readColumns, runCatalogQuery } from "./ucMetadata";
import { isAuthored, isPresent } from "./authoredFields";
import { defaultTableExpr, quotedRef } from "./types";
import { legacyLabel, toLabel } from "./fieldLabel";
import { formatHintFor, listSeparatorIn } from "./formatHint";
import {
	detectRenames,
	type FieldPrint,
	type RenameCandidate,
} from "./renames";
import { refreshProtection, type ProtectionResult } from "./detectProtection";

// Discovers fields a source publishes and registers the ones the app does not
// know about yet.
//
// The metadata sync in ucMetadata refreshes fields that already exist. It
// cannot see a column added after the seed ran, so a measure published to a
// metric view stays invisible to every report until it is registered here.
//
// The kind split matters and cannot be guessed. information_schema lists a
// metric view's dimensions and measures side by side with no marker saying
// which is which, and calling a measure a dimension would put it in a GROUP BY
// and change what the query means. The view's own YAML definition carries the
// split, and SHOW CREATE TABLE returns that definition, so it is read from
// there.
//
// Nothing is deleted. A field the source no longer publishes is marked missing,
// which keeps its labels and takes it out of the pickers and the query builder,
// and is reported so an admin can decide what to do with the items naming it.
// If it comes back it is simply active again. A calculation defined in the
// app is not published under its own name, so it is judged by the columns it
// reads instead. See authoredFields.ts.
//
// What each field looked like is kept as a fingerprint, so when one field goes
// and another arrives in the same sync the pair can be offered as a rename.
// See renames.ts. Nothing is renamed without somebody confirming it.
//
// Every sync also asks the catalogue whether the source carries a row filter
// or a column mask. See detectProtection.ts.

export interface FieldSyncResult {
	sourceKey: string;
	kind: string;
	// Fields the source publishes right now.
	discovered: number;
	added: string[];
	// Registered as one kind, published as the other. Corrected, because the
	// query it produces would otherwise be wrong rather than merely stale.
	reclassified: string[];
	// Registered here but no longer published, whether this sync or an
	// earlier one found it gone. Kept, marked missing, reported.
	missing: string[];
	// Found missing by this sync.
	newlyMissing: string[];
	// Missing before and published again now.
	returned: string[];
	// Likely renames among what went missing and what arrived.
	renames: RenameCandidate[];
	// Measures and dimensions whose definition in the view has changed.
	redefined?: { name: string; before: string; after: string }[];
	protection: ProtectionResult | null;
	error?: string;
}

interface DiscoveredField {
	name: string;
	kind: "dimension" | "measure";
	dataType: string | null;
	description: string | null;
	sortOrder: number;
	// The metric view expression, where there is one.
	expression: string | null;
}

// What a sync keeps of a field to recognise it by after its name changes.
interface Fingerprint {
	kind: "dimension" | "measure";
	dataType: string | null;
	comment: string | null;
	ordinal: number;
	expression: string | null;
}

// A plain table has no semantic layer, so the kind is inferred. Only an
// additive numeric column becomes a measure: an identifier is numeric too and
// summing one means nothing.
function isIdentifierLike(name: string): boolean {
	return /(_id|id|key|number|num|code|year|month|quarter|day)$/i.test(
		name.replace(/\s+/g, ""),
	);
}

function isNumericType(dataType: string | null): boolean {
	return /^(int|bigint|smallint|tinyint|double|float|decimal|numeric|long)/i.test(
		dataType ?? "",
	);
}

async function discoverFields(
	identity: Identity | null,
	catalog: string,
	schema: string,
	object: string,
	kind: string,
): Promise<DiscoveredField[]> {
	const columns = await readColumns(identity, catalog, schema, object);
	const byName = new Map(columns.map((c) => [c.columnName, c]));

	if (kind !== "metric_view") {
		return columns.map((column, index) => {
			const measure =
				isNumericType(column.dataType) &&
				!isIdentifierLike(column.columnName);
			return {
				name: column.columnName,
				kind: measure ? ("measure" as const) : ("dimension" as const),
				dataType: column.dataType,
				description: column.comment,
				sortOrder: index,
				expression: null,
			};
		});
	}

	const rows = await runCatalogQuery(
		identity,
		`SHOW CREATE TABLE ${quotedRef(catalog, schema, object)}`,
	);
	const statement = String(Object.values(rows[0] ?? {})[0] ?? "");
	const { dimensions, measures } = parseMetricViewFields(statement);

	if (dimensions.length === 0 && measures.length === 0) {
		throw new Error("The view definition listed no dimensions or measures");
	}

	// Expressions are evidence for recognising a rename and nothing else, so
	// a definition they cannot be read from still syncs its fields.
	let expressions = new Map<string, { expr: string }>();
	try {
		expressions = parseMetricViewCalculations(statement).fields;
	} catch {
		// Renames on this view are judged without the expression.
	}

	// The definition decides the order as well as the kind: it is the order an
	// author of the view chose, which groups related fields together in a way
	// alphabetical order does not.
	const fields: DiscoveredField[] = [];
	let sortOrder = 0;
	for (const [names, fieldKind] of [
		[dimensions, "dimension" as const],
		[measures, "measure" as const],
	] as const) {
		for (const name of names) {
			const column = byName.get(name);
			fields.push({
				name,
				kind: fieldKind,
				dataType: column?.dataType ?? null,
				description: column?.comment ?? null,
				sortOrder: sortOrder++,
				expression: expressions.get(name)?.expr ?? null,
			});
		}
	}
	return fields;
}

function emptyResult(
	sourceKey: string,
	kind: string,
	error: string,
	protection: ProtectionResult | null = null,
): FieldSyncResult {
	return {
		sourceKey,
		kind,
		discovered: 0,
		added: [],
		reclassified: [],
		missing: [],
		newlyMissing: [],
		returned: [],
		renames: [],
		protection,
		error,
	};
}

interface ExistingRow {
	field_name: string;
	field_kind: string;
	sql_expr: string | null;
	status: string;
	data_type: string | null;
	description: string | null;
	description_edited_on: string | null;
	sort_order: number;
	fingerprint: Partial<Fingerprint> | null;
	renamed_to: string | null;
	display_name: string | null;
}

// What a field looked like before it went missing. Rows registered before
// fingerprints were kept fall back to their own columns, which say less but
// are what there is.
function printOfExisting(row: ExistingRow): FieldPrint {
	const held = row.fingerprint ?? {};
	return {
		name: row.field_name,
		kind: row.field_kind === "measure" ? "measure" : "dimension",
		dataType: held.dataType ?? row.data_type,
		comment: held.comment ?? row.description,
		ordinal:
			typeof held.ordinal === "number" ? held.ordinal : row.sort_order,
		expression: held.expression ?? null,
	};
}

function printOfDiscovered(field: DiscoveredField): FieldPrint {
	return {
		name: field.name,
		kind: field.kind,
		dataType: field.dataType,
		comment: field.description,
		ordinal: field.sortOrder,
		expression: field.expression,
	};
}

export async function syncSourceFields(
	identity: Identity | null,
	sourceKey: string,
): Promise<FieldSyncResult> {
	const sources = await sql<{
		catalog_name: string;
		schema_name: string;
		object_name: string;
		kind: string;
	}>(
		`SELECT catalog_name, schema_name, object_name, kind
		 FROM data_sources WHERE source_key = $1`,
		[sourceKey],
	);
	const source = sources[0];
	if (!source) {
		return emptyResult(sourceKey, "unknown", "Source is not registered");
	}

	// Asked whether or not the fields can be read, since a source whose
	// columns are hidden from this reader can still show a filter or mask.
	const protection = await refreshProtection(identity, sourceKey).catch(
		(error) => {
			console.warn(`Protection check failed for ${sourceKey}:`, error);
			return null;
		},
	);

	let fields: DiscoveredField[];
	try {
		fields = await discoverFields(
			identity,
			source.catalog_name,
			source.schema_name,
			source.object_name,
			source.kind,
		);
	} catch (error) {
		return emptyResult(
			sourceKey,
			source.kind,
			error instanceof Error ? error.message : "Field discovery failed",
			protection,
		);
	}

	// No columns at all is what a reader without access to the object sees,
	// not a description of the object. Taking it at its word would mark every
	// field missing.
	if (fields.length === 0) {
		return emptyResult(
			sourceKey,
			source.kind,
			"The source listed no fields. The reader may not have access to it.",
			protection,
		);
	}

	const existing = await sql<ExistingRow>(
		`SELECT field_name, field_kind, sql_expr, status, data_type,
		        description, description_edited_on::text, sort_order,
		        fingerprint, renamed_to, display_name
		 FROM source_fields WHERE source_key = $1`,
		[sourceKey],
	);
	const existingByName = new Map(existing.map((f) => [f.field_name, f]));

	const added: string[] = [];
	const reclassified: string[] = [];
	const refreshed: {
		name: string;
		description: string | null;
		dataType: string | null;
	}[] = [];
	const returned: string[] = [];

	for (const field of fields) {
		const known = existingByName.get(field.name);
		if (known === undefined) {
			await sql(
				`INSERT INTO source_fields
				   (source_key, field_name, display_name, field_kind, sql_expr,
				    data_type, description, format_hint, sort_order,
				    list_separator)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
				 ON CONFLICT (source_key, field_name) DO NOTHING`,
				[
					sourceKey,
					field.name,
					// A metric view publishes names already written for a
					// reader, so a label would only repeat the key.
					source.kind === "metric_view" ? null : toLabel(field.name),
					field.kind,
					// A metric view resolves its own expression. Restating one
					// here is how the app drifts from the view.
					source.kind === "metric_view"
						? null
						: defaultTableExpr(field.name, field.kind),
					field.dataType,
					field.description,
					formatHintFor(
						field.name,
						field.kind,
						field.expression,
						field.description,
						field.dataType,
					),
					field.sortOrder,
					field.kind === "dimension"
						? listSeparatorIn(field.description, field.expression)
						: null,
				],
			);
			added.push(field.name);
			continue;
		}

		if (known.field_kind !== field.kind) {
			// A table field still carrying the expression registration wrote
			// for its old kind takes the one for its new kind. A measure read
			// as a bare column sits in the SELECT of an aggregating query
			// without being grouped, which the warehouse refuses. An
			// expression somebody wrote by hand is left alone.
			const expr =
				source.kind !== "metric_view" &&
				known.sql_expr ===
					defaultTableExpr(field.name, known.field_kind)
					? defaultTableExpr(field.name, field.kind)
					: known.sql_expr;
			await sql(
				`UPDATE source_fields
				 SET field_kind = $3, sql_expr = $4, modified_on = now()
				 WHERE source_key = $1 AND field_name = $2`,
				[sourceKey, field.name, field.kind, expr],
			);
			reclassified.push(field.name);
		}

		if (known.status === "missing") returned.push(field.name);

		// The catalogue's comment and type are what the field is now. A
		// description is taken from it on every sync, so one corrected or
		// rewritten there reaches the app, until somebody writes their own
		// here, which is kept from then on.
		const description =
			known.description_edited_on === null &&
			(known.description ?? null) !== (field.description ?? null)
				? field.description
				: undefined;
		const dataType =
			field.dataType && field.dataType !== known.data_type
				? field.dataType
				: undefined;
		if (description !== undefined || dataType !== undefined) {
			refreshed.push({
				name: field.name,
				// A comment removed in the catalogue clears the description.
				description:
					description !== undefined ? description : known.description,
				dataType: dataType ?? known.data_type,
			});
		}
	}

	// Labels registration made under the old rule, which put every short word
	// in capitals, take the current one. A label anybody changed no longer
	// matches the old rule and is left as it is.
	const relabelled =
		source.kind === "metric_view"
			? []
			: existing
					.filter(
						(row) =>
							row.display_name !== null &&
							row.display_name === legacyLabel(row.field_name) &&
							row.display_name !== toLabel(row.field_name),
					)
					.map((row) => ({
						name: row.field_name,
						label: toLabel(row.field_name),
					}));
	if (relabelled.length > 0) {
		await sql(
			`UPDATE source_fields AS f
			 SET display_name = x.label, modified_on = now()
			 FROM jsonb_to_recordset($2::jsonb) AS x(name text, label text)
			 WHERE f.source_key = $1 AND f.field_name = x.name`,
			[sourceKey, JSON.stringify(relabelled)],
		);
	}

	if (refreshed.length > 0) {
		await sql(
			`UPDATE source_fields AS f
			 SET description = x.description, data_type = x.data_type,
			     modified_on = now()
			 FROM jsonb_to_recordset($2::jsonb)
			      AS x(name text, description text, data_type text)
			 WHERE f.source_key = $1 AND f.field_name = x.name`,
			[
				sourceKey,
				JSON.stringify(
					refreshed.map((r) => ({
						name: r.name,
						description: r.description,
						data_type: r.dataType,
					})),
				),
			],
		);
	}

	// A text dimension given a number format from its name, such as currency
	// on "Sales Rep", goes back to text. Names hold no amount, and no one
	// chooses a currency format for a column of names.
	await sql(
		`UPDATE source_fields
		 SET format_hint = 'text', modified_on = now()
		 WHERE source_key = $1 AND field_kind = 'dimension'
		   AND format_hint IN ('currency', 'percent', 'integer', 'decimal')
		   AND lower(coalesce(data_type, '')) ~ '^(string|varchar|char|text)'`,
		[sourceKey],
	);

	// A dimension whose definition says it holds a list is marked as one,
	// which is what lets a filter offer its items one at a time and match a
	// whole item. The hint is set only over the plain text hint, so a hint
	// somebody chose is kept. The separator the definition names is filled in
	// only where none is stored, so one chosen in the admin is kept too.
	for (const field of fields) {
		if (field.kind !== "dimension") continue;
		const separator = listSeparatorIn(field.description, field.expression);
		if (separator === null) continue;
		await sql(
			`UPDATE source_fields
			 SET format_hint = 'list',
			     list_separator = coalesce(list_separator, $3),
			     modified_on = now()
			 WHERE source_key = $1 AND field_name = $2
			   AND (format_hint IS NULL OR format_hint = 'text'
			        OR (format_hint = 'list' AND list_separator IS NULL))`,
			[sourceKey, field.name, separator],
		);
	}

	const published = new Set(fields.map((f) => f.name));

	// A calculation defined in the app is never published under its own name,
	// so it is here whenever the columns it reads are. One marked missing
	// while those columns were all present is returned.
	for (const known of existing) {
		if (
			known.status === "missing" &&
			isAuthored(known.field_name, known.sql_expr) &&
			isPresent(known.field_name, known.sql_expr, published)
		) {
			returned.push(known.field_name);
		}
	}

	// A field that came back is an ordinary field again. Whatever was said
	// about it while it was gone no longer applies.
	if (returned.length > 0) {
		await sql(
			`UPDATE source_fields
			 SET status = 'active', missing_since = NULL, renamed_to = NULL,
			     rename_candidate = NULL, rename_confidence = NULL,
			     announced_on = NULL, modified_on = now()
			 WHERE source_key = $1 AND field_name = ANY($2::text[])`,
			[sourceKey, returned],
		);
	}

	// A definition that moved since the last look. Only where one was recorded before,
	// since a first look has nothing to compare with.
	const redefined = fields.flatMap((field) => {
		const before = existingByName.get(field.name)?.fingerprint?.expression;
		return before && field.expression && before !== field.expression
			? [{ name: field.name, before, after: field.expression }]
			: [];
	});

	// What every published field looks like now, in one statement. Only
	// published fields are written, so a missing field keeps the fingerprint
	// it had when it was last seen, which is what a rename is judged by.
	await sql(
		`UPDATE source_fields AS f
		 SET fingerprint = x.fp
		 FROM jsonb_to_recordset($2::jsonb) AS x(name text, fp jsonb)
		 WHERE f.source_key = $1 AND f.field_name = x.name
		   AND f.fingerprint IS DISTINCT FROM x.fp`,
		[
			sourceKey,
			JSON.stringify(
				fields.map((field) => ({
					name: field.name,
					fp: {
						kind: field.kind,
						dataType: field.dataType,
						comment: field.description,
						ordinal: field.sortOrder,
						expression: field.expression,
					} satisfies Fingerprint,
				})),
			),
		],
	);

	const gone = existing.filter(
		(f) => !isPresent(f.field_name, f.sql_expr, published),
	);
	const newlyMissing = gone
		.filter((f) => f.status !== "missing")
		.map((f) => f.field_name);

	if (newlyMissing.length > 0) {
		await sql(
			`UPDATE source_fields
			 SET status = 'missing', missing_since = now(), modified_on = now()
			 WHERE source_key = $1 AND field_name = ANY($2::text[])`,
			[sourceKey, newlyMissing],
		);
	}

	// Offered, never applied. A field already remapped by an administrator
	// has its answer.
	const byName = new Map(fields.map((f) => [f.name, f]));
	const renames = detectRenames(
		gone.filter((f) => !f.renamed_to).map(printOfExisting),
		added
			.map((name) => byName.get(name))
			.filter((f): f is DiscoveredField => Boolean(f))
			.map(printOfDiscovered),
	);
	for (const rename of renames) {
		await sql(
			`UPDATE source_fields
			 SET rename_candidate = $3, rename_confidence = $4
			 WHERE source_key = $1 AND field_name = $2`,
			[sourceKey, rename.from, rename.to, rename.confidence],
		);
	}

	await sql(
		`UPDATE data_sources SET fields_synced_on = now() WHERE source_key = $1`,
		[sourceKey],
	);

	// A sync never changes whether a source is active. An inactive source is
	// one somebody unregistered, and registering it again is what restores it.

	return {
		sourceKey,
		kind: source.kind,
		discovered: fields.length,
		added,
		reclassified,
		missing: gone.map((f) => f.field_name),
		newlyMissing,
		returned,
		renames,
		redefined,
		protection,
	};
}

export async function syncAllSourceFields(
	identity: Identity | null,
): Promise<FieldSyncResult[]> {
	const sources = await sql<{ source_key: string }>(
		`SELECT source_key FROM data_sources WHERE is_active
		 ORDER BY source_key`,
	);

	const results: FieldSyncResult[] = [];
	// Sequential, matching the metadata sync: this is a rare admin action and
	// a burst of catalogue reads would compete with reader traffic for
	// warehouse slots.
	for (const source of sources) {
		results.push(await syncSourceFields(identity, source.source_key));
	}
	return results;
}
