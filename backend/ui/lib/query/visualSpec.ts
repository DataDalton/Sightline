import { isFilterVisual, openSortOf } from "../visuals/catalog";
import type { QueryTransform } from "./transform";
import type { QueryDistribution } from "./spec";

// The query a visual makes, decided in one place.
//
// Each visual type asks for a different shape: a chart sorts by its first
// dimension and takes five hundred rows, a scorecard takes one, a record panel
// takes two so it can tell "the record" from "one of several", a grid takes its
// first page. That knowledge used to live only inside each component, which was
// fine while the only thing building a query was the component itself.
//
// Warming needs the same question asked from the server, before any component
// exists. Writing it a second time there would be two implementations of a
// cache key, and the failure when they drift is silent: the warm entry is keyed
// off a spec nobody asks for, so it costs a warehouse query and saves nothing.
// So the renderer and the components call this too, and the type sets that
// decide which component renders what live here rather than beside them.

// Chart types the ECharts renderer handles.
export const chartTypes = new Set([
	"lineChart",
	"barChart",
	"areaChart",
	"scatterChart",
	"horizontalBarChart",
	"stackedBarChart",
	"comboChart",
	"slopeChart",
	"paretoChart",
	"histogramChart",
	"boxPlot",
	"calendarChart",
	"sankeyChart",
	"timelineChart",
	"choroplethChart",
	"pieChart",
	"donutChart",
	"treemapChart",
	"funnelChart",
	"gauge",
	"bulletChart",
	"waterfallChart",
	"heatmapChart",
	"radarChart",
	"forecastChart",
	// Kept so reports authored before the real heatmap landed still render.
	"heatmap",
]);

export const gridTypes = new Set(["table"]);

// One record, not a table of many. Both were grids until it became obvious a
// search box and an export button were the wrong furniture for a page about a
// single customer.
export const recordTypes = new Set(["definitionList", "entityHeader"]);

export interface VisualQueryShape {
	sourceKey: string;
	dimensions?: string[];
	measures?: string[];
	filters?: unknown[];
	sort?: { field: string; direction: "asc" | "desc" }[];
	limit?: number;
	offset?: number;
	// Figures worked out from the answer. Part of the shape rather than
	// applied afterwards, so the warm path and the client ask for the same
	// thing and resolve to one cache entry.
	transforms?: QueryTransform[];
	// Set by the distribution charts, which ask for a summary of a measure
	// rather than for the values behind it.
	distribution?: QueryDistribution;
}

export interface VisualInputs {
	sourceKey: string;
	dimensions: string[];
	measures: string[];
	// What the author set on this visual. Read here rather than unpacked by the
	// caller, so a component and the warmer cannot derive a different query
	// from the same settings.
	options?: Record<string, unknown>;
	// Optional so a caller with nothing applied can leave it out. Absent and
	// empty have to mean the same thing, or they would be two cache keys.
	filters?: unknown[];
	// Only a chart takes one, and only when its author set it.
	limit?: number;
	// Derived figures the author declared on this visual.
	transforms?: QueryTransform[];
}

// Rows a full-width grid asks for in its first page. Only the first page is
// worth warming: the rest arrive as the reader scrolls.
export const gridPageSize = 200;

// Rows a matrix asks for at its top level.
export const matrixLevelRows = 2000;

// The chart default, when the author has not set one.
export const chartRows = 500;

// The default for a chart drawn along a time axis. A series is one point per
// day, so the ordinary default kept the oldest days of a long range and
// dropped the most recent. This holds several years of days even when the
// series is split a few ways.
export const seriesRows = 5000;

// Charts whose first dimension runs along time.
const seriesTypes = new Set([
	"lineChart",
	"areaChart",
	"comboChart",
	"calendarChart",
	"smallMultiples",
]);

export function defaultChartRows(visualType: string): number {
	return seriesTypes.has(visualType) ? seriesRows : chartRows;
}

// Boxes a summarised distribution draws. This bounds groups rather than
// values: the values are summarised in the warehouse and never travel.
export const distributionGroups = 60;

// Column names a distribution answers in. Shared by the SQL that produces them
// and the chart that draws them, so the two cannot drift apart on what a column
// is called.
export const distributionColumns = {
	count: "Count",
	lowerWhisker: "Lower whisker",
	lowerQuartile: "Lower quartile",
	median: "Median",
	upperQuartile: "Upper quartile",
	upperWhisker: "Upper whisker",
	outliers: "Outliers",
	binStart: "Bin start",
	binEnd: "Bin end",
} as const;

// The columns a Pareto derives for itself. Named rather than generated, so the
// renderer and the query agree on them without either being told.
export const paretoShare = "Share of total";
export const paretoCumulative = "Cumulative share";

// Returns null for a visual that asks the warehouse nothing: a text panel, a
// filter widget, a switch, a notice, or a type this build does not render.
export function queryForVisual(
	visualType: string,
	inputs: VisualInputs,
): VisualQueryShape | null {
	const { sourceKey, dimensions, measures } = inputs;
	const filters = inputs.filters ?? [];
	if (!sourceKey) return null;
	if (isFilterVisual(visualType)) return null;

	// Keep only the largest few. Applied to the query rather than to the marks:
	// the point is not to draw fewer bars, it is to stop asking the warehouse
	// for four thousand rows in order to show ten. Which also changes the cache
	// key, and has to, because it is a different question.
	//
	// Only meaningful where rows are grouped by something and ranked by a
	// figure. A scorecard is already one row, and a top ten of one row is ten
	// of nothing.
	const count = Number(inputs.options?.topN);
	const by =
		typeof inputs.options?.topBy === "string" && inputs.options.topBy
			? (inputs.options.topBy as string)
			: measures[0];
	// A pie is the exception, and the reason is arithmetic rather than taste.
	//
	// It draws each slice as a share of what it was given, so truncating the
	// query to the largest six makes those six add up to a hundred percent of
	// themselves. The shares are then wrong about the whole, and nothing on the
	// chart says so. It groups its own tail into Other instead, which needs the
	// rest of the rows to sum, so it asks for them.
	const sharesTheWhole =
		visualType === "pieChart" || visualType === "donutChart";

	const top =
		!sharesTheWhole &&
		Number.isFinite(count) &&
		count > 0 &&
		dimensions.length > 0 &&
		by &&
		measures.includes(by)
			? { measure: by, count }
			: null;
	const ranked = top
		? {
				sort: [{ field: top.measure, direction: "desc" as const }],
				limit: top.count,
			}
		: null;

	if (visualType === "kpiRow") {
		// A scorecard is one aggregate with no grouping.
		if (measures.length === 0) return null;
		return { sourceKey, measures, filters, limit: 1 };
	}

	if (visualType === "matrixTable") {
		// The top level groups by the first row dimension only. Deeper levels
		// are asked for when a reader expands one, and cannot be known before
		// they do.
		const first = dimensions[0];
		if (!first) return null;
		return {
			sourceKey,
			dimensions: dimensions.slice(0, 1),
			measures,
			filters,
			sort: [{ field: first, direction: "asc" }],
			limit: matrixLevelRows,
		};
	}

	// A Pareto is ranked bars with the cumulative share drawn over them, and
	// the cumulative share is two derived figures composed: each row's share of
	// the total, accumulated down the rows. Declared here rather than left to
	// the author, because getting the pair right by hand is the whole reason
	// nobody builds one.
	if (visualType === "paretoChart") {
		const measure = measures[0];
		const dimension = dimensions[0];
		if (!measure || !dimension) return null;

		return {
			sourceKey,
			dimensions: [dimension],
			measures: [measure],
			filters,
			// Ranked, because a Pareto that is not sorted is not a Pareto: the
			// shape of the curve is the whole statement.
			sort: [{ field: measure, direction: "desc" as const }],
			limit: top?.count ?? inputs.limit ?? chartRows,
			transforms: [
				{ kind: "percentOfTotal", measure, as: paretoShare },
				{
					kind: "runningTotal",
					measure: paretoShare,
					as: paretoCumulative,
				},
			],
		};
	}

	// One query for every panel, grouped by the splitting field and then by the
	// axis, so a panel's series arrives in one run rather than interleaved with
	// the others.
	if (visualType === "smallMultiples") {
		const [split, axis] = dimensions;
		if (!split || !axis || measures.length === 0) return null;
		return {
			sourceKey,
			dimensions: [split, axis],
			measures,
			filters,
			sort: [
				{ field: split, direction: "asc" as const },
				{ field: axis, direction: "asc" as const },
			],
			limit: inputs.limit ?? seriesRows,
		};
	}

	// The shape of a measure, summarised where the values are.
	//
	// These two used to ask the flat query for one row per detail value and
	// work the shape out here. That only holds while the detail grain is
	// small, and it never is: a box plot of order value by division is taken
	// over thirty six million orders, so the five hundred rows that came back
	// were five hundred orders from whichever division sorted first. The chart
	// then drew one box, confidently, from a sample nobody chose.
	//
	// The last dimension is the grain the measure is taken at. A box plot
	// takes the one before it as the field to draw a box for; a histogram has
	// no grouping, because a second set of bars over the first is not a
	// histogram.
	if (visualType === "boxPlot" || visualType === "histogramChart") {
		const measure = measures[0];
		if (!measure || dimensions.length === 0) return null;

		const detail = [dimensions[dimensions.length - 1]];
		const grouping =
			visualType === "boxPlot" ? dimensions.slice(0, -1).slice(0, 1) : [];

		const asked = Number(inputs.options?.bins);

		// Keeping the largest few is ranking on the median, which is the one
		// number a box stands for. Without it a source with sixty eight areas
		// draws sixty eight boxes in alphabetical order.
		const keep = Number(inputs.options?.topN);
		const ranked =
			visualType === "boxPlot" && Number.isFinite(keep) && keep > 0
				? {
						sort: [{ field: measure, direction: "desc" as const }],
						limit: Math.min(Math.trunc(keep), distributionGroups),
					}
				: {
						sort: [],
						// Groups, not values. A box each for more boxes than
						// this is a picture nobody can read anyway.
						limit: distributionGroups,
					};

		return {
			sourceKey,
			dimensions: grouping,
			measures: [measure],
			filters,
			...ranked,
			distribution:
				visualType === "boxPlot"
					? { kind: "summary", detail }
					: {
							kind: "bins",
							detail,
							...(Number.isFinite(asked) && asked > 0
								? { bins: Math.trunc(asked) }
								: {}),
						},
		};
	}

	if (chartTypes.has(visualType)) {
		if (dimensions.length === 0 && measures.length === 0) return null;
		return {
			sourceKey,
			dimensions,
			measures,
			filters,
			...(ranked ?? {
				sort:
					dimensions.length > 0
						? [{ field: dimensions[0], direction: "asc" as const }]
						: [],
				limit: inputs.limit ?? defaultChartRows(visualType),
			}),
			...(inputs.transforms?.length
				? { transforms: inputs.transforms }
				: {}),
		};
	}

	if (recordTypes.has(visualType)) {
		if (dimensions.length === 0 && measures.length === 0) return null;
		return { sourceKey, dimensions, measures, filters, limit: 2 };
	}

	if (gridTypes.has(visualType)) {
		return {
			sourceKey,
			dimensions,
			measures,
			filters,
			// In the order the table opens in, the same as the grid asks for.
			...(ranked ?? {
				sort: [
					openSortOf(visualType, {
						measures,
						options: inputs.options,
					}),
				].filter((s) => s !== null),
				limit: gridPageSize,
			}),
			offset: 0,
			...(inputs.transforms?.length
				? { transforms: inputs.transforms }
				: {}),
		};
	}

	// Text, switches, notices, and anything this build does not render.
	return null;
}

// Placeholders a page resolves from its own controls.
//
// "<selected>" is whatever the page's breakdown switcher is set to and
// "<grain>" is whatever its period switcher is set to. A page carrying neither
// resolves neither, and an unresolved placeholder is dropped rather than sent
// to the warehouse as a field name.
//
// These used to be dropped unconditionally here, on the reading that a page
// opens with nothing chosen. It does not: DimensionSwitch selects its first
// option in a mount effect, so a page with a switcher opens with a breakdown
// already set. Dropping it meant the warmer asked one question and the page
// asked another, which is two cache keys, so every warmed switcher page still
// waited on the warehouse and the warm query bought nothing.
const placeholders = new Set(["<selected>", "<grain>"]);

// What the page's switchers are set to as it opens. Null means the page has no
// such control, which is the only case where a placeholder is dropped.
export interface OpeningBreakdown {
	selected: string | null;
	grain: string | null;
}

const noBreakdown: OpeningBreakdown = { selected: null, grain: null };

export interface SourceFields {
	dimensions: { name: string }[];
	measures: { name: string }[];
}

interface VisualDefinition {
	visualType: string;
	config: {
		dimensions?: string[];
		measures?: string[];
		filters?: unknown[];
		options?: Record<string, unknown>;
	};
}

// The dimensions and measures a visual reads, as a page opens.
//
// Names the source no longer defines are dropped here exactly as the renderer
// drops them, because a report and the semantic layer drift and a stale name
// must not reach the warehouse from either path.
export function fieldsForVisual(
	config: { dimensions?: string[]; measures?: string[] },
	source: SourceFields,
	// What the page's switchers are set to as it opens. Resolved here rather
	// than by the caller so this and the renderer read a placeholder the same
	// way, which is the whole point of the module.
	breakdown: OpeningBreakdown = noBreakdown,
): { dimensions: string[]; measures: string[] } {
	const knownDimensions = new Set(source.dimensions.map((f) => f.name));
	const knownMeasures = new Set(source.measures.map((f) => f.name));

	const resolve = (name: string): string | null => {
		if (name === "<selected>") return breakdown.selected;
		if (name === "<grain>") return breakdown.grain;
		return name;
	};

	return {
		dimensions: (config.dimensions ?? [])
			.map(resolve)
			// An unresolved placeholder is dropped, exactly as the renderer
			// drops one on a page carrying no switcher.
			.filter((d): d is string => d !== null && !placeholders.has(d))
			.filter((d) => knownDimensions.has(d)),
		measures: (config.measures ?? []).filter((m) => knownMeasures.has(m)),
	};
}

// The query a stored visual makes when its page is opened and nothing has been
// touched. This is the server's view, with no component and no page state.
//
// A chart with a drill hierarchy shows the top of that hierarchy rather than
// the dimension its author encoded, so the field it groups by on arrival is the
// first drill field. Getting this wrong would key the warm entry on a grouping
// the page never asks for.
export function initialQueryForVisual(
	visual: VisualDefinition,
	sourceKey: string,
	source: SourceFields,
	// What the page's filter widgets contribute before anybody touches them.
	// A page that opens on the last ninety days asks a different question from
	// one that opens on everything, and warming the second is warming a key
	// nobody reads.
	pageFilters: unknown[] = [],
	// What its switchers are set to, for the same reason.
	breakdown: OpeningBreakdown = noBreakdown,
): VisualQueryShape | null {
	const { dimensions, measures } = fieldsForVisual(
		visual.config,
		source,
		breakdown,
	);

	const drillFields = Array.isArray(visual.config.options?.drillFields)
		? (visual.config.options.drillFields as string[])
		: [];
	const canDrill = drillFields.length > 1;

	const active =
		canDrill && chartTypes.has(visual.visualType)
			? [drillFields[0]].filter(Boolean)
			: dimensions;

	// No author limit is read here. The renderer does not pass one to a chart
	// either, so both take the same default, and reading a key only one side
	// honoured would be the drift this module exists to prevent.
	return queryForVisual(visual.visualType, {
		sourceKey,
		dimensions: active,
		measures,
		options: visual.config.options,
		// Page state first, exactly as the renderer composes it: a visual's own
		// filters narrow further but never widen past what the page set.
		filters: [
			...pageFilters,
			...((visual.config.filters ?? []) as unknown[]),
		],
	});
}
