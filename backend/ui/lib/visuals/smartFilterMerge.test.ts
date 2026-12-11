import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeIntoSmartFilter, type MergeVisual } from "./smartFilterMerge";

function control(
	visualId: string,
	visualType: string,
	dimensions: string[],
	x: number,
	options: Record<string, unknown> = {},
	sourceKey = "sales",
): MergeVisual {
	return {
		visualId,
		visualType,
		title: visualId,
		sourceKey,
		config: { dimensions, options },
		layout: { x, y: 0, w: 3, h: 1 },
	};
}

test("controls on one source fold into a new smart filter", () => {
	const visuals = [
		control("year", "dropdownFilter", ["Period Year"], 0, {
			openOnNewest: true,
		}),
		control("region", "dropdownFilter", ["Region"], 3, {
			defaultValues: "North, South",
			match: "exclude",
		}),
		control("find", "searchFilter", ["Customer", "Owner"], 6, {
			placeholder: "Search customers",
		}),
		control("group", "filterBar", ["Status", "Stage"], 9),
		control("by", "dimensionSwitch", ["Region"], 0),
		control("other", "dropdownFilter", ["Region"], 0, {}, "returns"),
	];

	const merged = mergeIntoSmartFilter(visuals, "region", () => "new");
	assert.ok(merged);
	assert.equal(merged.created, true);
	assert.deepEqual(merged.removed, ["year", "region", "find", "group"]);
	assert.equal(merged.smart.visualType, "smartFilter");
	assert.equal(merged.smart.sourceKey, "sales");
	assert.deepEqual(merged.smart.config.dimensions, ["Customer", "Owner"]);
	assert.deepEqual(merged.smart.config.options, {
		pin1: "Period Year",
		pin2: "Region",
		pin3: "Status",
		placeholder: "Search customers",
		defaultQuery: "periodYear:newest -region=(North, South)",
	});
});

test("an existing smart filter keeps its settings and gains the rest", () => {
	const smart = control("smart", "smartFilter", ["Customer"], 0, {
		pin1: "Status",
		defaultQuery: "status=Open",
	});
	const visuals = [
		smart,
		control("find", "searchFilter", ["Customer", "Owner"], 3),
		control("stage", "dropdownFilter", ["Stage"], 6, {
			defaultValues: "Won",
		}),
	];

	const merged = mergeIntoSmartFilter(visuals, "find", () => "unused");
	assert.ok(merged);
	assert.equal(merged.created, false);
	assert.equal(merged.smart.visualId, "smart");
	assert.deepEqual(merged.removed, ["find", "stage"]);
	assert.deepEqual(merged.smart.config.dimensions, ["Customer", "Owner"]);
	assert.equal(merged.smart.config.options?.pin1, "Status");
	assert.equal(merged.smart.config.options?.pin2, "Stage");
	assert.equal(
		merged.smart.config.options?.defaultQuery,
		"status=Open stage=Won",
	);
});

test("a control that cannot be folded returns nothing", () => {
	const visuals = [control("by", "dimensionSwitch", ["Region"], 0)];
	assert.equal(
		mergeIntoSmartFilter(visuals, "by", () => "x"),
		null,
	);
});

test("a date range becomes a pinned field and its preset a period", () => {
	const visuals = [
		control("dates", "dateRangeFilter", ["Order Date"], 0, {
			defaultPreset: "12m",
		}),
		control("ytd", "dateRangeFilter", ["Ship Date"], 3, {
			defaultPreset: "YTD",
		}),
	];
	const merged = mergeIntoSmartFilter(visuals, "dates", () => "new");
	assert.ok(merged);
	assert.deepEqual(merged.removed, ["dates", "ytd"]);
	assert.equal(merged.smart.config.options?.pin1, "Ship Date");
	assert.equal(merged.smart.config.options?.pin2, "Order Date");
	assert.equal(
		merged.smart.config.options?.defaultQuery,
		"orderDate:last12m shipDate:ytd",
	);
});

test("a toggle that opened on carries its condition, and a blank filter its field", () => {
	const visuals = [
		control("flag", "toggleFilter", ["Is Open"], 0, {
			defaultOn: true,
			onValue: "Y",
		}),
		control("blank", "presenceFilter", ["Owner"], 3),
	];
	const merged = mergeIntoSmartFilter(visuals, "flag", () => "new");
	assert.ok(merged);
	assert.deepEqual(merged.removed, ["flag", "blank"]);
	assert.equal(merged.smart.config.options?.pin1, "Is Open");
	assert.equal(merged.smart.config.options?.pin2, "Owner");
	assert.equal(merged.smart.config.options?.defaultQuery, "isOpen=Y");
});

test("a date range takes the first pin when all three are taken", () => {
	const visuals = [
		control("smart", "smartFilter", [], 0, {
			pin1: "Division",
			pin2: "Region",
			pin3: "Channel",
		}),
		control("dates", "dateRangeFilter", ["Order Date"], 3),
	];
	const merged = mergeIntoSmartFilter(visuals, "dates", () => "x");
	assert.ok(merged);
	const options = merged.smart.config.options ?? {};
	assert.deepEqual(
		[options.pin1, options.pin2, options.pin3],
		["Order Date", "Division", "Region"],
	);
});

test("a threshold's starting cutoff becomes a condition on its measure", () => {
	const visuals = [
		{
			...control("cut", "thresholdControl", ["Order Number"], 0, {
				defaultValue: 10000,
			}),
			config: {
				dimensions: ["Order Number"],
				measures: ["Order Value"],
				options: { defaultValue: 10000 },
			},
		},
		control("under", "thresholdControl", [], 3, {
			direction: "below",
		}),
	];
	const merged = mergeIntoSmartFilter(visuals, "cut", () => "new");
	assert.ok(merged);
	assert.deepEqual(merged.removed, ["cut", "under"]);
	assert.equal(
		merged.smart.config.options?.defaultQuery,
		"orderValue>=10000",
	);
	assert.equal(merged.smart.config.options?.pin1, undefined);
});
