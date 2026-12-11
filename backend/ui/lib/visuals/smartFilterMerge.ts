import { fieldKey, writeValue } from "../query/smartQuery";
import { parsePeriod, periodText } from "../query/relativeDates";

// Folding a page's separate filter controls into one smart filter.
//
// A page that grew a dropdown per field ends up with a long strip of controls.
// The smart filter holds the same conditions in one box, so this takes the
// controls on one source and carries what each one said across to it:
//
//   dropdowns and filter groups become pinned fields, up to the three pin
//   slots, and their values selected on open become the query applied on open
//   a search box's fields become the fields plain words search
//   a flag toggle and a blank filter become pinned fields too, and a toggle
//   that opened switched on becomes a condition applied on open
//   a bulk value filter or a numeric range leaves only its field behind, since
//   either can be written as a condition in the box
//   a date range becomes the first pinned field, and the range it opened on becomes a
//   period applied on open, such as orderDate:last12m. Comparisons with an
//   earlier period read a period set in the smart filter as they read a
//   date range, see lib/query/compare
//   a threshold's starting cutoff becomes a condition applied on open, such
//   as orderValue>=10000. A measure cannot be pinned, so the cutoff is
//   changed by editing that condition or typing another
//
// A switch that changes what a chart shows stays where it is.

export const mergeableFilterTypes = new Set([
	"dropdownFilter",
	"filterBar",
	"searchFilter",
	"bulkFilter",
	"numericRangeFilter",
	"toggleFilter",
	"presenceFilter",
	"dateRangeFilter",
	"thresholdControl",
]);

// A date range's opening preset as a smart filter period, such as 12m as
// last12m and YTD as ytd. Null for no preset or one that is not a period.
export function presetPeriod(preset: unknown): string | null {
	const written = text(preset);
	if (!written) return null;
	const period = parsePeriod(written) ?? parsePeriod(`last${written}`);
	return period ? periodText(period) : null;
}

interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface MergeVisual {
	visualId: string;
	visualType: string;
	title: string | null;
	sourceKey: string | null;
	config: {
		dimensions?: string[];
		measures?: string[];
		filters?: unknown[];
		sort?: { field: string; direction: "asc" | "desc" }[];
		options?: Record<string, unknown>;
		parentId?: string;
	};
	layout: Rect;
	isNew?: boolean;
}

export interface MergeResult<V extends MergeVisual> {
	smart: V;
	created: boolean;
	removed: string[];
}

const pinKeys = ["pin1", "pin2", "pin3"] as const;

function names(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((v): v is string => typeof v === "string")
		: [];
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

// Reading order on the page, top row first, so pins follow the strip the
// reader saw.
function byPosition(a: MergeVisual, b: MergeVisual): number {
	return a.layout.y - b.layout.y || a.layout.x - b.layout.x;
}

// The condition a dropdown opened with, in the form readers type.
function openingCondition(visual: MergeVisual, field: string): string | null {
	const options = visual.config.options ?? {};
	const key = fieldKey(field);
	if (options.openOnNewest === true) return `${key}:newest`;

	const values = text(options.defaultValues)
		.split(",")
		.map((v) => v.trim())
		.filter(Boolean);
	if (values.length === 0) return null;

	const written =
		values.length === 1
			? writeValue(values[0])
			: `(${values.map(writeValue).join(", ")})`;
	const negate = options.match === "exclude" ? "-" : "";
	return `${negate}${key}=${written}`;
}

// Whether a visual can be folded into a smart filter on its source.
export function canMergeIntoSmartFilter(visual: MergeVisual): boolean {
	return (
		mergeableFilterTypes.has(visual.visualType) && Boolean(visual.sourceKey)
	);
}

// Folds every mergeable control sharing the starting control's source into
// that source's smart filter, making one when the page has none. Returns null
// when the starting control cannot be folded.
export function mergeIntoSmartFilter<V extends MergeVisual>(
	visuals: V[],
	startId: string,
	newId: () => string,
): MergeResult<V> | null {
	const start = visuals.find((v) => v.visualId === startId);
	if (!start || !canMergeIntoSmartFilter(start)) return null;
	const sourceKey = start.sourceKey;

	const controls = visuals
		.filter(
			(v) =>
				v.sourceKey === sourceKey &&
				mergeableFilterTypes.has(v.visualType),
		)
		.sort(byPosition);
	const existing = visuals.find(
		(v) => v.visualType === "smartFilter" && v.sourceKey === sourceKey,
	);

	const options: Record<string, unknown> = {
		...(existing?.config.options ?? {}),
	};
	const searchFields = names(existing?.config.dimensions);
	const pinned = pinKeys
		.map((k) => text(options[k]))
		.filter((field) => field !== "");
	const conditions: string[] = [];
	const opening = text(options.defaultQuery);
	if (opening) conditions.push(opening);

	const pin = (field: string) => {
		if (pinned.includes(field) || pinned.length >= pinKeys.length) return;
		pinned.push(field);
	};

	for (const control of controls) {
		const dimensions = names(control.config.dimensions);
		switch (control.visualType) {
			case "searchFilter":
				for (const field of dimensions) {
					if (!searchFields.includes(field)) searchFields.push(field);
				}
				if (!text(options.placeholder)) {
					const placeholder = text(
						control.config.options?.placeholder,
					);
					if (placeholder) options.placeholder = placeholder;
				}
				break;
			case "dropdownFilter": {
				const field = dimensions[0];
				if (!field) break;
				pin(field);
				const condition = openingCondition(control, field);
				if (condition) conditions.push(condition);
				break;
			}
			case "filterBar":
				for (const field of dimensions) pin(field);
				break;
			case "toggleFilter": {
				const field = dimensions[0];
				if (!field) break;
				pin(field);
				if (control.config.options?.defaultOn === true) {
					const on = text(control.config.options?.onValue) || "true";
					conditions.push(`${fieldKey(field)}=${writeValue(on)}`);
				}
				break;
			}
			case "presenceFilter":
				if (dimensions[0]) pin(dimensions[0]);
				break;
			case "thresholdControl": {
				const measure =
					names(control.config.measures)[0] ?? dimensions[0];
				const cutoff = control.config.options?.defaultValue;
				if (!measure || typeof cutoff !== "number") break;
				const below = control.config.options?.direction === "below";
				conditions.push(
					`${fieldKey(measure)}${below ? "<=" : ">="}${cutoff}`,
				);
				break;
			}
			case "dateRangeFilter": {
				const field = dimensions[0];
				if (!field) break;
				// The date a page was read by takes the first pin, ahead of the
				// fields already pinned, so it stays a button on the box as it
				// was a control on the strip. The last pin gives way when all
				// three are taken, and stays in the box's field menu.
				const at = pinned.indexOf(field);
				if (at >= 0) pinned.splice(at, 1);
				pinned.unshift(field);
				pinned.length = Math.min(pinned.length, pinKeys.length);
				const period = presetPeriod(
					control.config.options?.defaultPreset,
				);
				if (period) conditions.push(`${fieldKey(field)}:${period}`);
				break;
			}
			default:
				break;
		}
	}

	pinKeys.forEach((k, i) => {
		if (pinned[i]) options[k] = pinned[i];
		else delete options[k];
	});
	if (conditions.length > 0) options.defaultQuery = conditions.join(" ");

	const removed = controls.map((v) => v.visualId);
	const first = controls[0]?.layout ?? start.layout;

	const smart = existing
		? ({
				...existing,
				config: {
					...existing.config,
					dimensions: searchFields,
					options,
				},
			} as V)
		: ({
				visualId: newId(),
				visualType: "smartFilter",
				title: "Smart filter",
				sourceKey,
				config: {
					dimensions: searchFields,
					measures: [],
					filters: [],
					sort: [],
					options,
					...(start.config.parentId
						? { parentId: start.config.parentId }
						: {}),
				},
				layout: { x: 0, y: first.y, w: 12, h: 1 },
				isNew: true,
			} as unknown as V);

	return { smart, created: !existing, removed };
}
