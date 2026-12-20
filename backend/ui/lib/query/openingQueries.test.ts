import assert from "node:assert/strict";
import { test } from "node:test";
import { openingQueries, type WarmableReport } from "./openingQueries";
import { initialQueryForVisual } from "./visualSpec";
import { openingFilters } from "../visuals/pageDefaults";

// What the server asks ahead of a reader has to be what their page asks, or the
// answer is stored under a key nobody reads.

const day = new Date(2026, 7, 25);
const orders = {
	dimensions: [
		{ name: "Order Date", dataType: "date", formatHint: null },
		{ name: "Region", dataType: "string", formatHint: null },
	],
	measures: [{ name: "Revenue", dataType: "double", formatHint: null }],
};
const sourceFor = (key: string) => (key === "orders" ? orders : undefined);

const smartFilter = {
	visualId: "filter",
	visualType: "smartFilter",
	sourceKey: null,
	config: {
		dimensions: [],
		measures: [],
		options: { defaultQuery: "orderDate:last12m" },
	},
};
const chart = {
	visualId: "chart",
	visualType: "barChart",
	sourceKey: null,
	config: { dimensions: ["Region"], measures: ["Revenue"] },
};
const report: WarmableReport = {
	reportId: "r",
	sourceKey: "orders",
	pages: [{ pageId: "p", sourceKey: null, visuals: [smartFilter, chart] }],
};

test("a page opening on a smart filter is asked with that filter", () => {
	const [asked, ...others] = openingQueries(
		report,
		day,
		sourceFor,
		sourceFor,
	);
	assert.equal(others.length, 0);

	// The page itself, where every visual already carries its source.
	const pageFilters = Object.values(
		openingFilters(
			[smartFilter, chart].map((visual) => ({
				...visual,
				sourceKey: "orders",
			})),
			day,
			(visual) => sourceFor(visual.sourceKey ?? ""),
		),
	).flat();
	assert.equal(pageFilters.length, 1);
	assert.deepEqual(
		asked,
		initialQueryForVisual(chart, "orders", orders, pageFilters),
	);
	assert.equal(asked.filters?.length, 1);
});

test("a filter is read even where its source is not worth asking", () => {
	const other = { ...chart, sourceKey: "returns" };
	const shapes = openingQueries(
		{
			...report,
			pages: [{ ...report.pages[0], visuals: [smartFilter, other] }],
		},
		day,
		sourceFor,
		(key) => (key === "returns" ? orders : null),
	);
	assert.equal(shapes.length, 1);
	assert.equal(shapes[0].filters?.length, 1);
});

test("a source not worth asking is left out, and so are later pages", () => {
	assert.deepEqual(
		openingQueries(report, day, sourceFor, () => null),
		[],
	);
	const twoPages = {
		...report,
		pages: [report.pages[0], { ...report.pages[0], pageId: "q" }],
	};
	assert.equal(openingQueries(twoPages, day, sourceFor, sourceFor).length, 2);
	assert.equal(
		openingQueries(twoPages, day, sourceFor, sourceFor, 1).length,
		1,
	);
});
