import assert from "node:assert/strict";
import { test } from "node:test";
import {
	countMeasureOf,
	isSeparateFilterControl,
	smartFilterFor,
} from "./smartFilterDefaults";

test("controls filtering on one field are left to people, switches are not", () => {
	assert.equal(isSeparateFilterControl("dropdownFilter"), true);
	assert.equal(isSeparateFilterControl("dateRangeFilter"), true);
	assert.equal(isSeparateFilterControl("smartFilter"), false);
	assert.equal(isSeparateFilterControl("barChart"), false);
	assert.equal(isSeparateFilterControl("dimensionSwitch"), false);
	assert.equal(isSeparateFilterControl("thresholdControl"), false);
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
