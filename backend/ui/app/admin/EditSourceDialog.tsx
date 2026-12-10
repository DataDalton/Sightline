"use client";

import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { Modal } from "../components/shared/Modal";
import { LoadError } from "../components/shared/ErrorState";
import { SkeletonText } from "../components/shared/Skeleton";
import { Select } from "../components/shared/Select";
import { TabStrip } from "../components/shared/TabStrip";
import type { FreshnessDetail } from "../../lib/freshness/marks";
import { checkIntervals, clampCheckSeconds } from "../../lib/freshness/history";
import { CheckSetting, unitSeconds, type Unit } from "./CheckSetting";
import { LateSetting } from "./LateSetting";
import type { LatenessSetting } from "../../lib/freshness/arrivals";
import type { LatenessDetail } from "../../lib/freshness/lateness";
import { listSeparators } from "../../lib/semantic/formatHint";
import styles from "./Admin.module.css";

// Correcting how a source and its fields are presented.
//
// Registration and deactivation were the only two operations, so everything a
// report author saw came out of the catalogue verbatim: a column named badly
// upstream was a field named badly in every visual built on it, and the only
// fix was in Unity Catalog.
//
// Presentation only. The field name is the key a stored report refers to, so
// renaming it would break every visual that names it. What changes here is the
// label, the description and the format, which is what a reader sees.
//
// A sync writes only fields it has not seen before, so a correction made here
// survives the next catalogue walk.

interface Field {
	name: string;
	displayName: string | null;
	dataType: string | null;
	description: string | null;
	formatHint: string | null;
	listSeparator: string | null;
}

interface SourceDetail {
	sourceKey: string;
	title: string;
	description: string | null;
	kind: string;
	defaultTimeField: string | null;
	cacheTtlSeconds: number;
	isLive: boolean;
	freshness: FreshnessDetail | null;
	lateness: LatenessDetail | null;
	dimensions: Field[];
	measures: Field[];
}

// Matches what the formatter understands. Anything else is passed through, so
// a hint set elsewhere is not silently dropped by this list.
const formatHints = [
	{ value: "", label: "Default for the type" },
	{ value: "currency", label: "Currency" },
	{ value: "percent", label: "Percent" },
	{ value: "integer", label: "Whole number" },
	{ value: "decimal", label: "Decimal" },
	{ value: "date", label: "Date" },
	{ value: "datetime", label: "Date and time" },
	{ value: "list", label: "List of items" },
];

export function EditSourceDialog({
	sourceKey,
	onClose,
	onSaved,
}: {
	sourceKey: string;
	onClose: () => void;
	onSaved: () => void;
}) {
	const { data, error, mutate } = useSWR<{ source?: SourceDetail }>(
		`/api/admin?section=source&sourceKey=${encodeURIComponent(sourceKey)}`,
	);
	const source = data?.source;

	const [tab, setTab] = useState<"source" | "fields">("source");
	const [title, setTitle] = useState("");
	const [lateness, setLateness] = useState<LatenessSetting>({
		mode: "auto",
	});
	const [description, setDescription] = useState("");
	const [timeField, setTimeField] = useState("");
	// "live", "default", one of the preset intervals in seconds, or "custom".
	const [choice, setChoice] = useState("default");
	const [customAmount, setCustomAmount] = useState("45");
	const [customUnit, setCustomUnit] = useState<Unit>("minutes");
	const [edits, setEdits] = useState<Record<string, Partial<Field>>>({});
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);

	// Seeded once the source arrives. Held as state rather than read through,
	// so typing does not fight the revalidation. A revalidation that brings
	// back a changed freshness reading is a new object, so the seed is keyed on
	// the source rather than on the object, and does not overwrite what has
	// been typed since.
	const seededFor = useRef<string | null>(null);
	useEffect(() => {
		if (!source || seededFor.current === source.sourceKey) return;
		seededFor.current = source.sourceKey;
		setLateness(source.lateness?.setting ?? { mode: "auto" });
		setTitle(source.title);
		setDescription(source.description ?? "");
		setTimeField(source.defaultTimeField ?? "");
		const seconds = source.cacheTtlSeconds ?? 0;
		if (source.isLive) setChoice("live");
		else if (seconds === 0) setChoice("default");
		else if (checkIntervals.some((c) => c.seconds === seconds)) {
			setChoice(String(seconds));
		} else {
			const unit: Unit =
				seconds % 86400 === 0
					? "days"
					: seconds % 3600 === 0
						? "hours"
						: "minutes";
			setChoice("custom");
			setCustomUnit(unit);
			setCustomAmount(String(seconds / unitSeconds[unit]));
		}
	}, [source]);

	const fields = [...(source?.dimensions ?? []), ...(source?.measures ?? [])];

	const editField = (name: string, patch: Partial<Field>) =>
		setEdits((prev) => ({ ...prev, [name]: { ...prev[name], ...patch } }));

	const valueFor = (field: Field, key: keyof Field): string => {
		const edited = edits[field.name]?.[key];
		if (edited !== undefined) return String(edited ?? "");
		return String(field[key] ?? "");
	};

	const save = async () => {
		setBusy(true);
		setFailure(null);
		try {
			const send = async (body: Record<string, unknown>) => {
				const response = await fetch("/api/admin/sources", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				if (!response.ok) {
					const detail = await response.json().catch(() => null);
					throw new Error(detail?.error ?? "Could not save.");
				}
			};

			await send({
				action: "update",
				sourceKey,
				title,
				description,
				defaultTimeField: timeField,
				cacheTtlSeconds:
					choice === "live" || choice === "default"
						? 0
						: choice === "custom"
							? clampCheckSeconds(
									(Number(customAmount) || 0) *
										unitSeconds[customUnit],
								)
							: Number(choice),
				isLive: choice === "live",
				lateness,
			});

			const changed = Object.entries(edits).map(([name, patch]) => ({
				fieldName: name,
				...patch,
			}));
			if (changed.length > 0) {
				await send({
					action: "updateFields",
					sourceKey,
					fields: changed,
				});
			}

			onSaved();
		} catch (error) {
			setFailure(
				error instanceof Error ? error.message : "Could not save.",
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Modal isOpen onClose={onClose} title="Edit source" width="760px">
			{error && !data ? (
				<LoadError
					error={error}
					subject="source"
					onRetry={() => void mutate()}
					inline
				/>
			) : !source ? (
				<SkeletonText lines={6} />
			) : (
				<>
					<div className={styles.paneNav}>
						<TabStrip
							label="Source"
							value={tab}
							onChange={setTab}
							tabs={[
								{ id: "source", label: "Source" },
								{
									id: "fields",
									label: "Fields",
									count: fields.length,
								},
							]}
						/>
					</div>

					{tab === "source" ? (
						<div className={styles.fieldRow}>
							<label className={styles.field}>
								<span className={styles.fieldLabel}>Title</span>
								<input
									className={styles.input}
									value={title}
									onChange={(e) => setTitle(e.target.value)}
								/>
								<span className={styles.fieldHint}>
									What report authors see when they pick a
									source.
								</span>
							</label>

							<label className={styles.field}>
								<span className={styles.fieldLabel}>
									Description
								</span>
								<input
									className={styles.input}
									value={description}
									placeholder="What is in here"
									onChange={(e) =>
										setDescription(e.target.value)
									}
								/>
							</label>

							<label className={styles.field}>
								<span className={styles.fieldLabel}>
									Default time field
								</span>
								<Select
									value={timeField}
									onChange={setTimeField}
									placeholder="None"
									options={[
										{ value: "", label: "None" },
										...(source.dimensions ?? []).map(
											(f) => ({
												value: f.name,
												label: f.displayName ?? f.name,
												note: f.dataType ?? undefined,
											}),
										),
									]}
								/>
								<span className={styles.fieldHint}>
									What a date range filters on when a visual
									does not name one.
								</span>
							</label>

							<CheckSetting
								choice={choice}
								onChoice={setChoice}
								customAmount={customAmount}
								onCustomAmount={setCustomAmount}
								customUnit={customUnit}
								onCustomUnit={setCustomUnit}
								freshness={source.freshness}
							/>

							<LateSetting
								value={lateness}
								onChange={setLateness}
								detail={source.lateness}
							/>
						</div>
					) : (
						<div className={styles.tableWrap}>
							<table className={styles.table}>
								<thead>
									<tr>
										<th>Field</th>
										<th>Shown as</th>
										<th>Description</th>
										<th>Format</th>
									</tr>
								</thead>
								<tbody>
									{fields.map((field) => (
										<tr key={field.name}>
											<td className={styles.mono}>
												{field.name}
												<div
													className={styles.fieldHint}
												>
													{field.dataType ?? ""}
												</div>
											</td>
											<td>
												<input
													className={styles.input}
													value={valueFor(
														field,
														"displayName",
													)}
													placeholder={field.name}
													onChange={(e) =>
														editField(field.name, {
															displayName:
																e.target.value,
														})
													}
												/>
											</td>
											<td>
												<input
													className={styles.input}
													value={valueFor(
														field,
														"description",
													)}
													placeholder="Optional"
													onChange={(e) =>
														editField(field.name, {
															description:
																e.target.value,
														})
													}
												/>
											</td>
											<td>
												<Select
													value={valueFor(
														field,
														"formatHint",
													)}
													onChange={(v) =>
														editField(field.name, {
															formatHint: v,
														})
													}
													options={formatHints}
												/>
												{/* What splits the items, beside the
												    hint that says there are items. */}
												{valueFor(
													field,
													"formatHint",
												) === "list" && (
													<Select
														value={
															valueFor(
																field,
																"listSeparator",
															) || ";"
														}
														onChange={(v) =>
															editField(
																field.name,
																{
																	listSeparator:
																		v,
																},
															)
														}
														options={listSeparators.map(
															(s) => ({
																value: s.value,
																label: `Split on ${s.label.toLowerCase()}`,
															}),
														)}
													/>
												)}
												{valueFor(
													field,
													"formatHint",
												) === "list" &&
													(valueFor(
														field,
														"listSeparator",
													) === " " ||
														valueFor(
															field,
															"listSeparator",
														) === ",") && (
														<p
															className={
																styles.fieldHint
															}
														>
															{valueFor(
																field,
																"listSeparator",
															) === " "
																? "Every space splits an item, so this suits one word codes only. A name with a space in it is read as two items."
																: "Every comma splits an item, so a value such as Smith, John is read as two items."}
														</p>
													)}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}

					{failure && (
						<div className={styles.saveError}>{failure}</div>
					)}

					<div className={styles.rowActions}>
						<button
							type="button"
							className={styles.linkButton}
							onClick={onClose}
							disabled={busy}
						>
							Cancel
						</button>
						<button
							type="button"
							className={styles.saveButton}
							onClick={save}
							disabled={busy || !title.trim()}
						>
							{busy ? "Saving" : "Save"}
						</button>
					</div>
				</>
			)}
		</Modal>
	);
}
