import { optionValue } from "./catalog";
import {
	defaultSearchFields,
	parseQuery,
	smartFieldsOf,
} from "../query/smartQuery";

// The filters a page carries before anybody touches it.
//
// A filter widget can declare what it is set to on arrival, which is worth
// having twice over: a page that opens on a sensible slice is closer to what
// the reader came for, and it asks the warehouse for far less than a page that
// opens on everything.
//
// Applying that in an effect after mount would defeat both. The visuals render
// first, issue their unfiltered query, and only then does the widget narrow
// them, so the page runs the widest query it has every time and then throws the
// answer away. It has to be in the opening state, which is why this is computed
// from the stored page rather than announced by the widget.
//
// Shared with the warmer for the same reason the query shape is: a default the
// server does not know about is a warm cache entry keyed on a filter the page
// never asks for.

export interface FilterClause {
	field: string;
	op: string;
	value?: string;
	values?: string[];
	// A smart filter's whole query. See lib/query/smartQuery.
	tree?: unknown;
}

// The fields of the source a visual reads, which a smart filter's query is
// read against.
type SourceFields = Parameters<typeof smartFieldsOf>[0];

const startOfDay = (d: Date) =>
	new Date(d.getFullYear(), d.getMonth(), d.getDate());

// The calendar day a local date falls on. Read from the local parts because
// toISOString converts to UTC first, which east of Greenwich turns local
// midnight into the previous day.
export const localIsoDate = (d: Date) =>
	`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
		d.getDate(),
	).padStart(2, "0")}`;
const iso = localIsoDate;

// Resolved against a date the caller supplies rather than against now(), so the
// server and the browser computing the same preset an hour apart still agree on
// the day, and so this stays testable.
export function resolvePreset(
	label: string,
	today: Date,
): [string, string] | null {
	const n = startOfDay(today);
	// Stepped by calendar day rather than by a fixed count of milliseconds,
	// so a daylight saving change inside the range does not land an hour
	// short on the day before.
	const back = (days: number): [string, string] => [
		iso(new Date(n.getFullYear(), n.getMonth(), n.getDate() - days)),
		iso(n),
	];

	switch (label) {
		case "7d":
			return back(7);
		case "30d":
			return back(30);
		case "90d":
			return back(90);
		case "12m":
			return [
				iso(new Date(n.getFullYear() - 1, n.getMonth(), n.getDate())),
				iso(n),
			];
		case "MTD":
			return [iso(new Date(n.getFullYear(), n.getMonth(), 1)), iso(n)];
		case "QTD":
			return [
				iso(
					new Date(
						n.getFullYear(),
						Math.floor(n.getMonth() / 3) * 3,
						1,
					),
				),
				iso(n),
			];
		case "YTD":
			return [iso(new Date(n.getFullYear(), 0, 1)), iso(n)];
		default:
			return null;
	}
}

interface WidgetVisual {
	visualId: string;
	visualType: string;
	sourceKey?: string | null;
	config: {
		dimensions?: string[];
		measures?: string[];
		options?: Record<string, unknown>;
	};
}

// Keyed by the widget that contributes them, matching how page filter state is
// held, so a reader clearing one widget clears exactly what it added.
export function openingFilters(
	visuals: WidgetVisual[],
	today: Date,
	// The source each visual reads. A smart filter's query on open needs it
	// to know what its words name, and opens on nothing without it.
	sourceOf?: (visual: WidgetVisual) => SourceFields,
): Record<string, FilterClause[]> {
	const opening: Record<string, FilterClause[]> = {};

	for (const visual of visuals) {
		const field = visual.config.dimensions?.[0];

		if (visual.visualType === "smartFilter") {
			const text = optionValue<string>(
				visual.visualType,
				visual.config,
				"defaultQuery",
			);
			if (!text?.trim() || !sourceOf) continue;
			const fields = smartFieldsOf(
				sourceOf(visual),
				optionValue<string>(
					visual.visualType,
					visual.config,
					"aliases",
				) ?? "",
			);
			if (fields.length === 0) continue;
			const searchFields =
				visual.config.dimensions && visual.config.dimensions.length > 0
					? visual.config.dimensions
					: defaultSearchFields(fields);
			const { query } = parseQuery(text, fields, searchFields);
			if (query.all.length > 0) {
				opening[visual.visualId] = [
					{ field: "", op: "tree", tree: query },
				];
			}
			continue;
		}

		if (visual.visualType === "dateRangeFilter") {
			const preset = optionValue<string>(
				visual.visualType,
				visual.config,
				"defaultPreset",
			);
			if (!field || !preset) continue;
			const range = resolvePreset(preset, today);
			if (!range) continue;
			opening[visual.visualId] = [
				{ field, op: "gte", value: range[0] },
				{ field, op: "lte", value: range[1] },
			];
			continue;
		}

		if (visual.visualType === "dropdownFilter") {
			if (
				field &&
				optionValue<boolean>(
					visual.visualType,
					visual.config,
					"openOnNewest",
				) === true
			) {
				opening[visual.visualId] = [{ field, op: "is_latest" }];
				continue;
			}
			const raw = optionValue<string>(
				visual.visualType,
				visual.config,
				"defaultValues",
			);
			if (!field || !raw) continue;
			const multiple =
				optionValue<boolean>(
					visual.visualType,
					visual.config,
					"multiple",
				) !== false;
			const values = raw
				.split(",")
				.map((v) => v.trim())
				.filter(Boolean);
			if (values.length === 0) continue;
			opening[visual.visualId] = [
				{
					field,
					op:
						optionValue<string>(
							visual.visualType,
							visual.config,
							"match",
						) === "exclude"
							? "neq"
							: "eq",
					values: multiple ? values : values.slice(0, 1),
				},
			];
			continue;
		}

		if (visual.visualType === "toggleFilter") {
			const on = optionValue<boolean>(
				visual.visualType,
				visual.config,
				"defaultOn",
			);
			if (!field || on !== true) continue;
			const onValue =
				optionValue<string>(
					visual.visualType,
					visual.config,
					"onValue",
				) ?? "true";
			opening[visual.visualId] = [{ field, op: "eq", values: [onValue] }];
			continue;
		}

		if (visual.visualType === "thresholdControl") {
			const cutoff = optionValue<number>(
				visual.visualType,
				visual.config,
				"defaultValue",
			);
			const measure = visual.config.measures?.[0] ?? field;
			if (!measure || typeof cutoff !== "number") continue;
			const above =
				optionValue<string>(
					visual.visualType,
					visual.config,
					"direction",
				) !== "below";
			opening[visual.visualId] = [
				{
					field: measure,
					op: above ? "gte" : "lte",
					value: String(cutoff),
				},
			];
		}
	}

	return opening;
}

// What the breakdown and period switchers are set to before anybody touches
// them.
//
// The other controls on a page contribute filters, and the note at the top of
// this file explains why their defaults have to be known here rather than
// applied in an effect. The switchers are the exception that was missed: they
// do not narrow rows, they decide which field a visual groups by, and they do
// apply their default in an effect after mount. DimensionSwitch selects its
// first option the moment it renders.
//
// So a page carrying a switcher opens with a breakdown chosen, and the server
// believed it opened with none. Every visual reading "<selected>" was warmed
// without that dimension and asked for with it, which is two different queries
// and therefore two different cache keys: the warm entry was never read, and
// the reader still waited on the warehouse.
//
// The first option wins because that is what the control does. Taken from the
// switcher's stored dimensions unfiltered, because that is the list the control
// is handed.
export function openingBreakdown(visuals: WidgetVisual[]): {
	selected: string | null;
	grain: string | null;
} {
	let selected: string | null = null;
	let grain: string | null = null;

	for (const visual of visuals) {
		const first = visual.config.dimensions?.[0] ?? null;
		if (!first) continue;
		// First one on the page wins, matching a reader's single selection: two
		// switchers of the same scope share one piece of page state, and the
		// one that mounts first is the one that sets it.
		if (visual.visualType === "dimensionSwitch" && selected === null) {
			selected = first;
		}
		if (visual.visualType === "periodSwitch" && grain === null) {
			grain = first;
		}
	}

	return { selected, grain };
}
