// Splitting a row of scorecards into named bands.
//
// A page that wants "these four are the headline, these four are ratios, these
// four are counts" had to place three separate visuals to say it, one per band.
// That worked, and it lost the labels: a scorecard row renders without a frame,
// so the titles the authors gave those visuals were never shown to anybody. The
// grouping existed in the author's head and in the stored report, and a reader
// saw three unexplained bands of tiles.
//
// So the grouping moves into the visual. Measures stay one ordered list, which
// is what the encoding rules and the query are built from, and this describes
// how to slice it.

export interface KpiGroup {
	label?: string;
	// How many of the remaining measures this band takes.
	count: number;
}

export interface ResolvedKpiGroup {
	label: string | null;
	measures: string[];
}

// Groups in the order they are declared, each taking its count from what is
// left. Anything past the last declared group becomes a final unlabelled band
// rather than disappearing, because a measure an author added and cannot see is
// worse than one in the wrong place.
export function resolveKpiGroups(
	measures: string[],
	groups: KpiGroup[] | undefined,
): ResolvedKpiGroup[] {
	if (!groups || groups.length === 0) {
		return measures.length > 0 ? [{ label: null, measures }] : [];
	}

	const resolved: ResolvedKpiGroup[] = [];
	let at = 0;

	for (const group of groups) {
		if (at >= measures.length) break;
		// A count that is missing, zero or negative would consume nothing and
		// leave the band empty, so it takes one rather than rendering a label
		// with nothing under it.
		const take = Math.max(1, Math.floor(group.count || 1));
		const slice = measures.slice(at, at + take);
		if (slice.length === 0) break;
		resolved.push({
			label: group.label?.trim() ? group.label.trim() : null,
			measures: slice,
		});
		at += slice.length;
	}

	if (at < measures.length) {
		resolved.push({ label: null, measures: measures.slice(at) });
	}

	return resolved;
}

// The groups again after measures were added to the list, so each new measure
// joins the band of the measure just before it rather than falling into an
// unlabelled band of its own at the end. A new measure at the very start joins
// the first band. Bands left empty are dropped, since a band that takes nothing
// would take the next band's first measure.
export function regroupKpis(
	before: string[],
	after: string[],
	groups: KpiGroup[] | undefined,
): KpiGroup[] | undefined {
	if (!groups || groups.length === 0) return groups;
	const resolved = resolveKpiGroups(before, groups);
	const covered = Math.min(
		before.length,
		groups.reduce(
			(sum, g) => sum + Math.max(1, Math.floor(g.count || 1)),
			0,
		),
	);
	// The unlabelled band past the declared groups, which stays implied.
	const declared =
		covered < before.length ? resolved.length - 1 : resolved.length;
	const bandOf = new Map<string, number>();
	resolved.forEach((band, index) => {
		for (const measure of band.measures) bandOf.set(measure, index);
	});
	const counts = new Array<number>(resolved.length).fill(0);
	let current = 0;
	for (const measure of after) {
		current = bandOf.get(measure) ?? current;
		if (current < counts.length) counts[current] += 1;
	}
	return groups
		.slice(0, declared)
		.map((group, index) => ({ ...group, count: counts[index] }))
		.filter((group) => group.count > 0);
}
