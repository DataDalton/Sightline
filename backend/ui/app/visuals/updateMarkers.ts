import { markerCategory } from "../../lib/updates/model";

// Draws a line at the date an update took effect, on a chart with a time axis. A chart
// whose axis is not dates is handed back as it was.

interface ChartOption {
	xAxis?: { data?: unknown[] } | { data?: unknown[] }[];
	series?: { markLine?: { data?: unknown[] } & Record<string, unknown> }[];
	[key: string]: unknown;
}

export function withUpdateMarkers<T>(
	option: T,
	markers: { at: string; label: string }[],
): T {
	const held = option as ChartOption | null;
	if (!held || markers.length === 0 || !Array.isArray(held.series))
		return option;
	const axis = Array.isArray(held.xAxis) ? held.xAxis[0] : held.xAxis;
	const categories = axis?.data;
	if (!Array.isArray(categories) || held.series.length === 0) return option;

	const names = categories.map((category) =>
		typeof category === "object" && category !== null
			? String((category as { value?: unknown }).value)
			: String(category),
	);
	const lines = markers.flatMap((marker) => {
		const at = markerCategory(names, marker.at);
		return at === null
			? []
			: [
					{
						xAxis: at,
						name: marker.label,
						label: { show: false },
						tooltip: { formatter: marker.label },
					},
				];
	});
	if (lines.length === 0) return option;

	const [first, ...rest] = held.series;
	return {
		...held,
		series: [
			{
				...first,
				markLine: {
					symbol: "none",
					silent: false,
					lineStyle: { type: "dotted", width: 1 },
					...first.markLine,
					data: [...(first.markLine?.data ?? []), ...lines],
				},
			},
			...rest,
		],
	} as T;
}

// The category axis's labels as text, and whether that axis runs down the
// side, as it does on a horizontal bar chart. Undefined without one.
export function categoryAxisOf(
	option: unknown,
): { names: string[]; sideways: boolean } | undefined {
	const held = option as
		| { xAxis?: unknown; yAxis?: unknown }
		| null
		| undefined;
	if (!held) return undefined;
	const axisOf = (axis: unknown) =>
		(Array.isArray(axis) ? axis[0] : axis) as
			| { data?: unknown[] }
			| undefined;
	const across = axisOf(held.xAxis)?.data;
	const down = axisOf(held.yAxis)?.data;
	const sideways = !Array.isArray(across) && Array.isArray(down);
	const names = sideways ? down : across;
	if (!Array.isArray(names)) return undefined;
	return {
		sideways,
		names: names.map((name) =>
			typeof name === "object" && name !== null
				? String((name as { value?: unknown }).value)
				: String(name),
		),
	};
}

// Marks points that stand out, with the reason as its tooltip. Only where the chart has a
// category axis to find them on, and on whichever side of the chart that axis is.
export function withOddMarks<T>(
	option: T,
	odd: { label: string; value: number; reason: string }[],
	color: string,
): T {
	const held = option as ChartOption;
	if (!held || odd.length === 0 || !Array.isArray(held.series)) return option;
	if (held.series.length === 0) return option;
	const axis = categoryAxisOf(option);
	if (!axis) return option;
	const { sideways } = axis;
	const shown = new Set(axis.names);
	const data = odd
		.filter((item) => shown.has(item.label))
		.map((item) => ({
			coord: sideways
				? [item.value, item.label]
				: [item.label, item.value],
			name: item.reason,
			tooltip: { formatter: `${item.label}: ${item.reason}` },
		}));
	if (data.length === 0) return option;
	const [first, ...rest] = held.series;
	return {
		...held,
		series: [
			{
				...first,
				// A small pointer just past the mark rather than a dot on
				// it, so the line or the top of the bar it calls out stays
				// readable. Above a column or a point, to the right of a
				// horizontal bar.
				markPoint: {
					symbol: "triangle",
					symbolSize: [9, 7],
					symbolRotate: sideways ? 90 : 180,
					symbolOffset: sideways ? [10, 0] : [0, -10],
					z: 20,
					label: { show: false },
					itemStyle: { color, opacity: 0.9 },
					data,
				},
			},
			...rest,
		],
	} as T;
}
