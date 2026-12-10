import assert from "node:assert/strict";
import { test } from "node:test";
import { formatHintFor, listSeparatorIn, listSeparatorOf } from "./formatHint";

test("a measure counted by its expression is a whole number", () => {
	assert.equal(
		formatHintFor("Active Members", "measure", "COUNT(DISTINCT member_id)"),
		"integer",
	);
	assert.equal(formatHintFor("Rows", "measure", " count(*)"), "integer");
});

test("the name still decides before the expression", () => {
	assert.equal(
		formatHintFor("Member Pct", "measure", "COUNT(*) / 2"),
		"percent",
	);
	assert.equal(
		formatHintFor("Average Size", "measure", "AVG(size)"),
		"decimal",
	);
	assert.equal(formatHintFor("Average Size", "measure"), "decimal");
});

test("a dimension described as separated by semicolons is a list", () => {
	assert.equal(
		formatHintFor(
			"Sales Reps",
			"dimension",
			"REPS",
			"The reps covering the account, separated by semicolons",
		),
		"list",
	);
	assert.equal(
		formatHintFor(
			"Owners",
			"dimension",
			"concat_ws('; ', collect_set(owner))",
		),
		"list",
	);
	assert.equal(
		formatHintFor("Region", "dimension", "REGION", "Sales region"),
		"text",
	);
	assert.equal(
		formatHintFor(
			"Total",
			"measure",
			"SUM(x)",
			"Items separated by semicolons",
		),
		"decimal",
	);
});

test("a list's separator is read from how its definition describes it", () => {
	assert.equal(listSeparatorIn("Owners, separated by semicolons"), ";");
	assert.equal(listSeparatorIn("Owners, separated by a comma"), ",");
	assert.equal(listSeparatorIn("Comma-separated owner names"), ",");
	assert.equal(listSeparatorIn("Codes delimited by pipes"), "|");
	assert.equal(listSeparatorIn("Codes separated by spaces"), " ");
	assert.equal(
		listSeparatorIn("One owner per line, separated by new lines"),
		"\n",
	);
	assert.equal(listSeparatorIn("Sales split by quarter"), null);
	assert.equal(listSeparatorIn("Sales region"), null);
});

test("a list's separator is read from the expression joining it", () => {
	assert.equal(listSeparatorIn(null, "concat_ws('; ', collect_set(a))"), ";");
	assert.equal(
		listSeparatorIn(null, "concat_ws(', ', sort_array(collect_set(a)))"),
		",",
	);
	assert.equal(
		listSeparatorIn(null, "concat_ws(' ', first_name, last_name)"),
		null,
	);
	assert.equal(
		listSeparatorIn(null, "array_join(collect_set(x), ' | ')"),
		"|",
	);
	assert.equal(listSeparatorIn(null, "concat_ws(' ', collect_list(a))"), " ");
	assert.equal(
		listSeparatorIn(null, "concat_ws('\\n', collect_list(a))"),
		"\n",
	);
	assert.equal(listSeparatorIn(null, "concat_ws(' - ', a, b)"), null);
});

test("an unknown stored separator reads as a semicolon", () => {
	assert.equal(listSeparatorOf(null), ";");
	assert.equal(listSeparatorOf("%"), ";");
	assert.equal(listSeparatorOf("|"), "|");
});

test("a text dimension is never given a number format from its name", () => {
	assert.equal(
		formatHintFor("Sales Rep", "dimension", null, null, "string"),
		"text",
	);
	assert.equal(
		formatHintFor("Price Status", "dimension", null, null, "varchar(20)"),
		"text",
	);
	assert.equal(
		formatHintFor("Order Date", "dimension", null, null, "string"),
		"date",
	);
	assert.equal(
		formatHintFor("Net Sales", "dimension", null, null, "double"),
		"currency",
	);
});

test("two parts of one label are not a list", () => {
	assert.equal(
		listSeparatorIn(
			"The number and the description shown as one label, separated by a space, a colon, and a space",
		),
		null,
	);
	assert.equal(
		listSeparatorIn(
			"Names separated by a semicolon and a space, so one row",
		),
		";",
	);
});

test("the column type decides before the name", () => {
	assert.equal(
		formatHintFor("Paid Invoices", "measure", null, null, "bigint"),
		"integer",
	);
	assert.equal(
		formatHintFor("Paid Date", "dimension", null, null, "date"),
		"date",
	);
	assert.equal(
		formatHintFor(
			"Latest Install Date",
			"measure",
			null,
			null,
			"timestamp",
		),
		"date",
	);
	assert.equal(
		formatHintFor(
			"Price Line Item ID",
			"dimension",
			null,
			null,
			"decimal(38,0)",
		),
		"text",
	);
	assert.equal(
		formatHintFor("Procedures", "measure", null, null, "bigint"),
		"integer",
	);
	assert.equal(
		formatHintFor("Pct Lines Below Floor", "measure", null, null, "double"),
		"percent",
	);
	assert.equal(
		formatHintFor(
			"Billed Over Requested",
			"measure",
			null,
			null,
			"decimal(28,2)",
		),
		"currency",
	);
	assert.equal(
		formatHintFor("Is Below Floor", "dimension", null, null, "boolean"),
		"text",
	);
	assert.equal(
		formatHintFor(
			"Billed Unit Price",
			"dimension",
			null,
			null,
			"decimal(18,2)",
		),
		"currency",
	);
});

test("units are counted, business units and ratios are not money", () => {
	assert.equal(
		formatHintFor("Paid Units", "measure", null, null, "decimal(38,2)"),
		"integer",
	);
	assert.equal(
		formatHintFor(
			"Gross Sale All Business Units",
			"measure",
			null,
			null,
			"decimal(29,2)",
		),
		"currency",
	);
	assert.equal(
		formatHintFor(
			"Accrual To Payment Ratio",
			"measure",
			null,
			null,
			"decimal(38,6)",
		),
		"decimal",
	);
});

test("a discount is not a count and a mean quantity keeps its fraction", () => {
	assert.equal(
		formatHintFor(
			"Discount Amount",
			"measure",
			null,
			null,
			"decimal(28,2)",
		),
		"currency",
	);
	assert.equal(
		formatHintFor(
			"Mean Minimum Order Quantity",
			"measure",
			null,
			null,
			"decimal(38,22)",
		),
		"decimal",
	);
});
