// Periods that move with the calendar, such as the last 90 days or this
// quarter, as a filter holds them.
//
// A filter saved as "last 90 days" has to mean the last 90 days on the day it
// is read, not on the day it was saved, so the period is kept as words and
// turned into dates only when a query is built. Pure, so the query builder, the
// smart filter and the page descriptions agree on what each period covers.

export interface PeriodRange {
	// First day inside the period, as YYYY-MM-DD.
	from: string;
	// First day after the period, as YYYY-MM-DD, so a timestamp anywhere in
	// the last day still falls inside.
	until: string;
}

type Unit = "d" | "w" | "m" | "y";

const unitWords: Record<string, Unit> = {
	d: "d",
	day: "d",
	days: "d",
	w: "w",
	wk: "w",
	week: "w",
	weeks: "w",
	m: "m",
	mo: "m",
	month: "m",
	months: "m",
	y: "y",
	yr: "y",
	year: "y",
	years: "y",
};

const namedPeriods = [
	"today",
	"yesterday",
	"ytd",
	"qtd",
	"mtd",
	"thisyear",
	"lastyear",
	"thisquarter",
	"lastquarter",
	"thismonth",
	"lastmonth",
	"thisweek",
	"lastweek",
] as const;
type NamedPeriod = (typeof namedPeriods)[number];

export type Period =
	| { kind: "last"; count: number; unit: Unit }
	| { kind: "named"; name: NamedPeriod };

// The longest rolling period accepted, in each unit. Past this a date range is
// the clearer way to say it.
const maxCount: Record<Unit, number> = { d: 3660, w: 520, m: 120, y: 10 };

// Reads a period as people type one: "last 90d", "last-90-days", "last 3
// months", "ytd", "this quarter", "last_year". Null when the text is not one.
export function parsePeriod(text: string): Period | null {
	const compact = text
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
	if (compact === "") return null;

	const named = namedPeriods.find((name) => name === compact);
	if (named) return { kind: "named", name: named };

	const rolling = /^(?:last|past)(\d+)([a-z]+)$/.exec(compact);
	if (!rolling) return null;
	const unit = unitWords[rolling[2]];
	const count = Number(rolling[1]);
	if (!unit || !Number.isInteger(count) || count < 1) return null;
	if (count > maxCount[unit]) return null;
	return { kind: "last", count, unit };
}

// The canonical spelling of a period, which is what a filter stores and what a
// query string shows.
export function periodText(period: Period): string {
	if (period.kind === "named") return period.name;
	return `last${period.count}${period.unit}`;
}

const unitNames: Record<Unit, [string, string]> = {
	d: ["day", "days"],
	w: ["week", "weeks"],
	m: ["month", "months"],
	y: ["year", "years"],
};

const namedWords: Record<NamedPeriod, string> = {
	today: "today",
	yesterday: "yesterday",
	ytd: "year to date",
	qtd: "quarter to date",
	mtd: "month to date",
	thisyear: "this year",
	lastyear: "last year",
	thisquarter: "this quarter",
	lastquarter: "last quarter",
	thismonth: "this month",
	lastmonth: "last month",
	thisweek: "this week",
	lastweek: "last week",
};

// How a period reads in a sentence: "the last 90 days", "this quarter".
export function periodWords(period: Period): string {
	if (period.kind === "named") return namedWords[period.name];
	const [one, many] = unitNames[period.unit];
	return period.count === 1
		? `the last ${one}`
		: `the last ${period.count} ${many}`;
}

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (d: Date) =>
	`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));

// The dates a period covers on a given day. Worked in UTC calendar days, which
// is the calendar the warehouse compares dates in.
export function periodRange(period: Period, today: Date): PeriodRange {
	const y = today.getUTCFullYear();
	const m = today.getUTCMonth();
	const d = today.getUTCDate();
	const tomorrow = iso(day(y, m, d + 1));
	const quarterStart = Math.floor(m / 3) * 3;
	// Weeks start on Monday.
	const weekday = (today.getUTCDay() + 6) % 7;

	if (period.kind === "last") {
		const from =
			period.unit === "d"
				? day(y, m, d - period.count + 1)
				: period.unit === "w"
					? day(y, m, d - period.count * 7 + 1)
					: period.unit === "m"
						? day(y, m - period.count, d + 1)
						: day(y - period.count, m, d + 1);
		return { from: iso(from), until: tomorrow };
	}

	switch (period.name) {
		case "today":
			return { from: iso(day(y, m, d)), until: tomorrow };
		case "yesterday":
			return { from: iso(day(y, m, d - 1)), until: iso(day(y, m, d)) };
		case "ytd":
			return { from: iso(day(y, 0, 1)), until: tomorrow };
		case "qtd":
			return { from: iso(day(y, quarterStart, 1)), until: tomorrow };
		case "mtd":
			return { from: iso(day(y, m, 1)), until: tomorrow };
		case "thisyear":
			return { from: iso(day(y, 0, 1)), until: iso(day(y + 1, 0, 1)) };
		case "lastyear":
			return { from: iso(day(y - 1, 0, 1)), until: iso(day(y, 0, 1)) };
		case "thisquarter":
			return {
				from: iso(day(y, quarterStart, 1)),
				until: iso(day(y, quarterStart + 3, 1)),
			};
		case "lastquarter":
			return {
				from: iso(day(y, quarterStart - 3, 1)),
				until: iso(day(y, quarterStart, 1)),
			};
		case "thismonth":
			return { from: iso(day(y, m, 1)), until: iso(day(y, m + 1, 1)) };
		case "lastmonth":
			return { from: iso(day(y, m - 1, 1)), until: iso(day(y, m, 1)) };
		case "thisweek":
			return {
				from: iso(day(y, m, d - weekday)),
				until: iso(day(y, m, d - weekday + 7)),
			};
		case "lastweek":
			return {
				from: iso(day(y, m, d - weekday - 7)),
				until: iso(day(y, m, d - weekday)),
			};
	}
}

// Every named period, for suggestions.
export const periodSuggestions: string[] = [
	"last7d",
	"last30d",
	"last90d",
	"last12m",
	...namedPeriods,
];
