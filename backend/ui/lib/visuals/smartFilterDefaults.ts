import { mergeableFilterTypes } from "./smartFilterMerge";
import { parsePeriod } from "../query/relativeDates";

// What automation puts on a page for filtering. One smart filter per page
// already offers every field of its dataset, so the assistant and the
// background upkeep never add a separate control for a field, and a new field
// needs no filter change at all.

// Controls that filter on a field's values, each of which the smart filter
// already covers, so automation leaves them to people. Switches and the
// threshold control change what a chart shows rather than filtering a field,
// so they stay available.
export function isSeparateFilterControl(type: string): boolean {
	return mergeableFilterTypes.has(type);
}

interface PageControlLike {
	visualType: string;
	config: { options?: Record<string, unknown> };
}

// Whether a page opens on a date window, from a date range's preset or a
// period in the smart filter's opening query. Settings that compare with an
// earlier period only have something to move when it does.
export function opensWithDateWindow(visuals: PageControlLike[]): boolean {
	return visuals.some((visual) => {
		const options = visual.config.options ?? {};
		if (visual.visualType === "dateRangeFilter") {
			return Boolean(options.defaultPreset);
		}
		if (visual.visualType !== "smartFilter") return false;
		const query =
			typeof options.defaultQuery === "string"
				? options.defaultQuery
				: "";
		return [...query.matchAll(/[:=]([^\s()]+)/g)].some(
			(match) => parsePeriod(match[1]) !== null,
		);
	});
}

interface MeasureLike {
	name: string;
	displayName?: string | null;
}

// Averages, medians and rates of a count are not a count of rows.
const notACount = /\b(mean|median|average|avg|pct|percent|rate|ratio)\b/i;

// The measure a smart filter shows beside each value, so a reader sees how
// many rows a value holds. The plainest measure named as a count, or none
// when the dataset has no count.
export function countMeasureOf(measures: MeasureLike[]): string | null {
	const counts = measures.filter((measure) => {
		const label = measure.displayName || measure.name;
		return /\bcount\b/i.test(label) && !notACount.test(label);
	});
	if (counts.length === 0) return null;
	const plainest = [...counts].sort(
		(a, b) =>
			(a.displayName || a.name).length - (b.displayName || b.name).length,
	)[0];
	return plainest.name;
}

// The smart filter automation places on a page it builds. No search fields
// and no pins, so plain words search the dataset's naming fields and the
// pins follow what readers filter on most.
export function smartFilterFor(measures: MeasureLike[]): {
	visualType: "smartFilter";
	title: string;
	dimensions: string[];
	measures: string[];
} {
	const count = countMeasureOf(measures);
	return {
		visualType: "smartFilter",
		title: "Smart filter",
		dimensions: [],
		measures: count ? [count] : [],
	};
}
