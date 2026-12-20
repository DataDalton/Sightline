import { requiredFields, waitingFor } from "../visuals/filterGate";
import { openingBreakdown, openingFilters } from "../visuals/pageDefaults";
import {
	initialQueryForVisual,
	type SourceFields,
	type VisualQueryShape,
} from "./visualSpec";

// The queries a report makes as its pages open, worked out on the server.
//
// Kept free of database and network imports so it can be tested on its own.

interface WarmableVisual {
	visualId?: string;
	visualType: string;
	sourceKey: string | null;
	config: {
		dimensions?: string[];
		measures?: string[];
		filters?: unknown[];
		options?: Record<string, unknown>;
	};
}

interface WarmablePage {
	pageId: string;
	sourceKey: string | null;
	config?: { requireFilter?: unknown } | null;
	visuals: WarmableVisual[];
}

export interface WarmableReport {
	reportId: string;
	sourceKey: string | null;
	pages: WarmablePage[];
}

// The fields a filter's opening query is read against.
type FilterSource = ReturnType<Parameters<typeof openingFilters>[2]>;

// The queries a report makes when each of its pages is opened and nothing has
// been touched. Page state is empty on arrival, so a visual's filters are its
// own and those the page's filter widgets open with.
export function openingQueries(
	report: WarmableReport,
	today: Date,
	// Any registered source. A filter's opening query is read against its
	// fields even where no visual on that source is asked for.
	sourceFor: (sourceKey: string) => FilterSource,
	// The sources worth asking, or null for one to leave out.
	askableSource: (sourceKey: string) => SourceFields | null | undefined,
	// How many pages of the report to walk. Every page for one the reader is
	// opening, and the landing page only for one they have not asked for, where
	// warming the whole thing would spend the budget on pages nobody wants.
	pageLimit = Number.MAX_SAFE_INTEGER,
): VisualQueryShape[] {
	const shapes: VisualQueryShape[] = [];

	for (const page of report.pages.slice(0, pageLimit)) {
		const keyOf = (visual: WarmableVisual) =>
			visual.sourceKey ?? page.sourceKey ?? report.sourceKey;
		const widgets = page.visuals.map((visual, i) => ({
			visualId: visual.visualId ?? `w${i}`,
			visualType: visual.visualType,
			sourceKey: keyOf(visual),
			config: visual.config,
		}));

		// The same opening state the reader's page will carry, from the same
		// function, so the key this warms is the key they ask for.
		const pageFilters = Object.values(
			openingFilters(widgets, today, (widget) =>
				widget.sourceKey
					? (sourceFor(widget.sourceKey) ?? undefined)
					: undefined,
			),
		).flat();

		// What the page's breakdown and period switchers are set to as it
		// opens. A visual reading "<selected>" groups by this from the first
		// render, so warming without it keys the entry on a query the page
		// never makes.
		const breakdown = openingBreakdown(widgets);

		for (const visual of page.visuals) {
			const sourceKey = keyOf(visual);
			if (!sourceKey) continue;

			// A visual waiting for a filter asks nothing as the page opens, so
			// warming it would spend the warehouse on what that exists to save.
			const required = requiredFields(
				visual.visualType,
				visual.config?.options,
				page.config ?? undefined,
			);
			if (waitingFor(required, pageFilters).length > 0) continue;

			const source = askableSource(sourceKey);
			if (!source) continue;

			const shape = initialQueryForVisual(
				visual,
				sourceKey,
				source,
				pageFilters,
				breakdown,
			);
			if (shape) shapes.push(shape);
		}
	}

	return shapes;
}
