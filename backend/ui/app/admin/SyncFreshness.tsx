"use client";

import { useEffect, useState } from "react";
import { daysSince, describe } from "./when";
import styles from "./Admin.module.css";

// How old the source metadata is.
//
// Each source's fields are read from the catalog once a day on their own,
// and the button runs the same walk for every source at once. The line says
// when fields were last read by either, so a quiet week of button presses
// does not make a list synced this morning look stale, and warns only when a
// source has fallen behind its daily sync.

interface Run {
	runId: string;
	startedBy: string;
	startedOn: string;
	finishedOn: string | null;
	total: number;
	completed: number;
	error: string | null;
	// Neither finished nor heard from recently, so its replica went away
	// mid-walk. Reported by the server rather than guessed at from timestamps.
	abandoned?: boolean;
}

// Past this, a source has missed its daily sync often enough that somebody
// should be told rather than left to work it out from a timestamp.
const behindAfterDays = 2;

export interface AutomaticSync {
	newestOn: string | null;
	oldestOn: string | null;
	sources: number;
	neverSynced: number;
}

function newest(a: string | null, b: string | null): string | null {
	if (!a) return b;
	if (!b) return a;
	return new Date(a) > new Date(b) ? a : b;
}

// Keeps the relative half moving. Nothing on the pane refreshes once a sync
// has finished, so a note reading just now went on reading it for as long as
// the tab stayed open.
function useTick(every: number) {
	const [, setTick] = useState(0);
	useEffect(() => {
		const id = setInterval(() => setTick((n) => n + 1), every);
		return () => clearInterval(id);
	}, [every]);
}

export function SyncFreshness({
	run,
	automatic,
}: {
	run: Run | null;
	automatic: AutomaticSync | null;
}) {
	useTick(30000);

	const latest = newest(automatic?.newestOn ?? null, run?.finishedOn ?? null);

	if (!run && !latest) {
		return (
			<div className={`${styles.notice} ${styles.noticeWarn}`}>
				<div>
					<div className={styles.noticeTitle}>
						No catalog sync has been recorded
					</div>
					<p className={styles.noticeBody}>
						Everything below came from whatever was registered by
						hand. Each source syncs on its own once a day, or run a
						sync now to pick up columns, comments and types from
						Unity Catalog.
					</p>
				</div>
			</div>
		);
	}

	if (run?.error) {
		return (
			<div className={`${styles.notice} ${styles.noticeError}`}>
				<div>
					<div className={styles.noticeTitle}>
						The last sync failed {describe(run.startedOn)}
					</div>
					<p className={styles.noticeBody}>
						{run.error} It reached {run.completed} of {run.total}{" "}
						sources, so some of the list below may be current and
						some may not.
					</p>
				</div>
			</div>
		);
	}

	// Stopped rather than running.
	//
	// A run is only under way while it is still saying so. Reading an unfinished
	// row as a running one meant a sync whose replica died two days ago was
	// still announced as in progress on every visit, with the count frozen
	// wherever it stopped, and nothing on the page suggested running another.
	if (run && !run.finishedOn && run.abandoned) {
		return (
			<div className={`${styles.notice} ${styles.noticeWarn}`}>
				<div>
					<div className={styles.noticeTitle}>
						The last sync stopped before it finished
					</div>
					<p className={styles.noticeBody}>
						It reached {run.completed} of {run.total} sources{" "}
						{describe(run.startedOn)} and has not reported since, so
						some of the list below may be current and some may not.
						Running it again picks up from the catalog as it stands
						now.
					</p>
				</div>
			</div>
		);
	}

	if (run && !run.finishedOn) {
		return (
			<div className={styles.notice}>
				<div>
					<div className={styles.noticeTitle}>A sync is running</div>
					<p className={styles.noticeBody}>
						{run.completed} of {run.total} sources, started by{" "}
						{run.startedBy} {describe(run.startedOn)}.
					</p>
				</div>
			</div>
		);
	}

	// A finished sync is always reported, not only once it is old enough to
	// complain about. Saying nothing after a successful sync left the one
	// question somebody presses the button to answer, whether it worked,
	// answerable only by the message that disappeared when they navigated
	// away.
	const manual =
		run?.finishedOn &&
		` The last sync from here ran ${describe(run.finishedOn)}, by ${run.startedBy}.`;
	const behind =
		automatic !== null &&
		automatic.sources > 0 &&
		(automatic.neverSynced > 0 ||
			(automatic.oldestOn !== null &&
				daysSince(automatic.oldestOn) > behindAfterDays));

	if (!behind) {
		return (
			<p className={styles.paneNote}>
				Fields last synced {describe(latest ?? "")}. Each source syncs
				on its own once a day.{manual || ""}
			</p>
		);
	}

	return (
		<div className={`${styles.notice} ${styles.noticeWarn}`}>
			<div>
				<div className={styles.noticeTitle}>
					{automatic.neverSynced > 0
						? `${automatic.neverSynced} of ${automatic.sources} sources have not synced yet`
						: `A source has not synced since ${describe(automatic.oldestOn ?? "")}`}
				</div>
				<p className={styles.noticeBody}>
					Each source should sync on its own once a day, so a column
					added upstream may be missing from the list below. Running a
					sync now reads every source again.{manual || ""}
				</p>
			</div>
		</div>
	);
}
