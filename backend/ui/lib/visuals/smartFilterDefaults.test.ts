import assert from "node:assert/strict";
import { test } from "node:test";
import {
	countMeasureOf,
	opensWithDateWindow,
	isSeparateFilterControl,
	smartFilterFor,
} from "./smartFilterDefaults";

test("controls filtering on a field or a cutoff are left to people, switches are not", () => {
	assert.equal(isSeparateFilterControl("dropdownFilter"), true);
	assert.equal(isSeparateFilterControl("dateRangeFilter"), true);
	assert.equal(isSeparateFilterControl("smartFilter"), false);
	assert.equal(isSeparateFilterControl("barChart"), false);
	assert.equal(isSeparateFilterControl("dimensionSwitch"), false);
	assert.equal(isSeparateFilterControl("thresholdControl"), true);
});

test("the plainest count is shown beside values, never an average of one", () => {
	assert.equal(
		countMeasureOf([
			{ name: "Net Sales" },
			{ name: "Median Order Count" },
			{ name: "Distinct Customer Count" },
			{ name: "Order Count" },
		]),
		"Order Count",
	);
	assert.equal(
		countMeasureOf([{ name: "oc", displayName: "Order Count" }]),
		"oc",
	);
	assert.equal(countMeasureOf([{ name: "Net Sales" }]), null);
	assert.equal(countMeasureOf([{ name: "Account Rate" }]), null);
});

test("an automated smart filter names no search fields and no pins", () => {
	const smart = smartFilterFor([{ name: "Order Count" }]);
	assert.equal(smart.visualType, "smartFilter");
	assert.deepEqual(smart.dimensions, []);
	assert.deepEqual(smart.measures, ["Order Count"]);
	assert.deepEqual(smartFilterFor([]).measures, []);
});

test("a page opens on a date window from a preset or a period in the query", () => {
	const smart = (defaultQuery: string) => ({
		visualType: "smartFilter",
		config: { options: { defaultQuery } },
	});
	assert.equal(opensWithDateWindow([smart("orderDate:last12m")]), true);
	assert.equal(opensWithDateWindow([smart("(orderDate:ytd | x=1)")]), true);
	assert.equal(opensWithDateWindow([smart("status=Open")]), false);
	assert.equal(
		opensWithDateWindow([
			{
				visualType: "dateRangeFilter",
				config: { options: { defaultPreset: "30d" } },
			},
		]),
		true,
	);
	assert.equal(opensWithDateWindow([]), false);
});
