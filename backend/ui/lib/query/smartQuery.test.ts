import assert from "node:assert/strict";
import { test } from "node:test";
import {
	asQuery,
	chipParts,
	describeQuery,
	joinAsAny,
	negateNode,
	parseQuery,
	queryText,
	resolveField,
	setCondition,
	splitAny,
	tokenAt,
	withAliases,
	type SmartField,
} from "./smartQuery";
import { parsePeriod, periodRange } from "./relativeDates";

const fields: SmartField[] = withAliases(
	[
		{
			name: "Sales Owners",
			label: "Sales Owners",
			kind: "text",
			measure: false,
			list: true,
		},
		{
			name: "Territories",
			label: "Territories",
			kind: "text",
			measure: false,
			list: true,
		},
		{
			name: "Account Name",
			label: "Account Name",
			kind: "text",
			measure: false,
			list: false,
		},
		{
			name: "Segment",
			label: "Segment",
			kind: "text",
			measure: false,
			list: false,
		},
		{
			name: "Status",
			label: "Status",
			kind: "text",
			measure: false,
			list: false,
		},
		{
			name: "Period Year",
			label: "Period Year",
			kind: "number",
			measure: false,
			list: false,
		},
		{
			name: "Order Date",
			label: "Order Date",
			kind: "date",
			measure: false,
			list: false,
		},
		{
			name: "Opportunity",
			label: "Opportunity",
			kind: "number",
			measure: true,
			list: false,
		},
	],
	"tr=Territories",
);

const read = (text: string, search: string[] = ["Account Name"]) =>
	parseQuery(text, fields, search);

test("short names come from initials and from the author", () => {
	assert.deepEqual(fields.find((f) => f.name === "Sales Owners")?.aliases, [
		"so",
	]);
	assert.deepEqual(fields.find((f) => f.name === "Territories")?.aliases, [
		"tr",
	]);
	assert.equal(resolveField("so", fields).field?.name, "Sales Owners");
	assert.equal(
		resolveField("salesOwners", fields).field?.name,
		"Sales Owners",
	);
	assert.equal(resolveField("opp", fields).field?.name, "Opportunity");
	assert.equal(resolveField("sp", fields).field, null);
	assert.equal(resolveField("sp", fields).suggestion?.name, "Sales Owners");
});

test("a list field matches whole items with = and text with :", () => {
	const { query, problems } = read(
		'so=Smith so:smi tr=("North Coast", Delta)',
	);
	assert.deepEqual(problems, []);
	assert.deepEqual(query.all, [
		{ field: "Sales Owners", op: "has_item", values: ["Smith"] },
		{ field: "Sales Owners", op: "contains", value: "smi" },
		{
			field: "Territories",
			op: "has_item",
			values: ["North Coast", "Delta"],
		},
	]);
});

test("numbers, amounts and ranges", () => {
	const { query, problems } = read(
		"opportunity>500k periodYear:2024..2026 periodYear=2026",
	);
	assert.deepEqual(problems, []);
	assert.deepEqual(query.all, [
		{ field: "Opportunity", op: "gt", value: "500000" },
		{
			all: [
				{ field: "Period Year", op: "gte", value: "2024" },
				{ field: "Period Year", op: "lte", value: "2026" },
			],
		},
		{ field: "Period Year", op: "eq", values: ["2026"] },
	]);
});

test("dates take periods, years, months and bounds", () => {
	const { query } = read("od:last90d od:2026 od>2025-06 od<=2025-02");
	assert.deepEqual(query.all, [
		{ field: "Order Date", op: "within", value: "last90d" },
		{
			all: [
				{ field: "Order Date", op: "gte", value: "2026-01-01" },
				{ field: "Order Date", op: "lte", value: "2026-12-31" },
			],
		},
		{ field: "Order Date", op: "gt", value: "2025-06-30" },
		{ field: "Order Date", op: "lte", value: "2025-02-28" },
	]);
});

test("OR, NOT, brackets and negation", () => {
	const { query, problems } = read(
		"(segment:new OR segment:existing) -status=Closed NOT so:empty",
	);
	assert.deepEqual(problems, []);
	assert.deepEqual(query.all, [
		{
			any: [
				{ field: "Segment", op: "contains", value: "new" },
				{ field: "Segment", op: "contains", value: "existing" },
			],
		},
		{ field: "Status", op: "eq", values: ["Closed"], negate: true },
		{ field: "Sales Owners", op: "is_not_empty" },
	]);
});

test("AND binds tighter than OR", () => {
	const { query } = read("status=A segment=B OR status=C");
	assert.deepEqual(query.all, [
		{
			any: [
				{
					all: [
						{ field: "Status", op: "eq", values: ["A"] },
						{ field: "Segment", op: "eq", values: ["B"] },
					],
				},
				{ field: "Status", op: "eq", values: ["C"] },
			],
		},
	]);
});

test("plain words search the search fields and read back as typed", () => {
	const { query } = read('summit "north shore"', [
		"Account Name",
		"Territories",
	]);
	assert.equal(query.all.length, 2);
	assert.equal(queryText(query, fields), 'summit "north shore"');
	assert.deepEqual(query.all[0], {
		any: [
			{ field: "Account Name", op: "contains", value: "summit" },
			{ field: "Territories", op: "contains", value: "summit" },
		],
		search: "summit",
	});
});

test("a mistyped field is reported with a fix and the rest still reads", () => {
	const { query, problems } = read("sp:smith status=Open");
	assert.equal(query.all.length, 1);
	assert.equal(problems.length, 1);
	assert.match(problems[0].message, /Did you mean Sales Owners/);
	assert.deepEqual(problems[0].fix, { from: 0, to: 2, text: "so" });
});

test("text written from a tree reads back to the same tree", () => {
	const samples = [
		'so=Smith tr=("North Coast", Delta) opportunity>=1.5m',
		"(segment:new OR segment:existing) -status=Closed",
		"od:last90d periodYear:2024..2026 status:empty -so:empty",
		'accountName:"St. Mary*" -(status=A OR status=B) periodYear:newest',
	];
	for (const text of samples) {
		const first = read(text).query;
		const written = queryText(first, fields);
		assert.deepEqual(read(written).query, first, written);
	}
});

test("the sentence says what is applied", () => {
	const { query } = read(
		"so=Smith opportunity>500k (segment=A OR segment=B)",
	);
	assert.equal(
		describeQuery(query, fields),
		"Sales Owners includes Smith, Opportunity is over 500000 and either Segment is A or Segment is B",
	);
});

test("chips edit, negate, join and split", () => {
	let { query } = read("status=Open segment=A");
	query = setCondition(query, "Status", {
		field: "Status",
		op: "eq",
		values: ["Won"],
	});
	assert.deepEqual(query.all[0], {
		field: "Status",
		op: "eq",
		values: ["Won"],
	});
	query = joinAsAny(query, 0, 1);
	assert.equal(query.all.length, 1);
	assert.ok("any" in query.all[0]);
	query = splitAny(query, 0);
	assert.equal(query.all.length, 2);
	assert.deepEqual(negateNode(query.all[0]), {
		field: "Status",
		op: "eq",
		values: ["Won"],
		negate: true,
	});
	assert.deepEqual(chipParts(query.all[0], fields), {
		label: "Status",
		value: "Won",
		negated: false,
		field: "Status",
	});
	query = setCondition(query, "Status", null);
	assert.equal(query.all.length, 1);
});

test("a stored tree is checked before it is used", () => {
	assert.deepEqual(
		asQuery({
			all: [{ field: "A", op: "eq", values: ["x", 3] }, { bad: 1 }],
		}),
		{
			all: [{ field: "A", op: "eq", values: ["x"] }],
		},
	);
	assert.equal(asQuery("nope"), null);
});

test("the caret's term is found for suggestions", () => {
	assert.deepEqual(tokenAt("status=Open so:smi", 18), {
		from: 12,
		to: 18,
		negate: false,
		key: "so",
		op: ":",
		partial: "smi",
	});
	assert.equal(tokenAt("status=Open reg", 15).key, null);
	assert.equal(tokenAt("status=Open reg", 15).partial, "reg");
});

test("periods move with the day they are read on", () => {
	const today = new Date(Date.UTC(2026, 11, 10));
	assert.deepEqual(periodRange(parsePeriod("last 90 days")!, today), {
		from: "2026-09-12",
		until: "2026-12-11",
	});
	assert.deepEqual(periodRange(parsePeriod("this quarter")!, today), {
		from: "2026-10-01",
		until: "2027-01-01",
	});
	assert.deepEqual(periodRange(parsePeriod("lastyear")!, today), {
		from: "2025-01-01",
		until: "2026-01-01",
	});
	assert.equal(parsePeriod("last 0d"), null);
	assert.equal(parsePeriod("soon"), null);
});
