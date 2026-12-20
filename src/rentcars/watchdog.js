#!/usr/bin/env node

const fs = require("node:fs");

const ACTIVE_STATUSES = new Set([
  "in_progress",
  "pending",
  "queued",
  "requested",
  "waiting"
]);
const NON_FAILURE_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
const MERGE_JOB_NAMES = new Set([
  "Merge RentCars.pl report",
  "Merge and publish RentCars.pl report"
]);
const ACCESS_DENIED_STEP_NAME = "Stop retries when RentCars.pl denies access";
const DAYTIME_RUN_TITLE = "RentCars daytime run";
// Runs started on time by the OVH server timer (workflow_dispatch with scheduled_slot).
const OVH_NIGHT_RUN_TITLE = "RentCars daily run (OVH)";
const OVH_DAYTIME_RUN_TITLE = "RentCars daytime run (OVH)";
const SLOT_CLAIM_WINDOW_MS = 36 * 60 * 60 * 1000;
const WARSAW_TIME = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

function primaryRunCycleDate(time) {
  const parts = Object.fromEntries(WARSAW_TIME.formatToParts(new Date(time)).map(({ type, value }) => [type, value]));
  // The 19:17 collection belongs to the following morning, including across DST changes.
  const nextDay = Number(parts.hour) * 60 + Number(parts.minute) >= 19 * 60 + 17;
  return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + Number(nextDay)))
    .toISOString().slice(0, 10);
}

function timestamp(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isWatchdogRecovery(run) {
  return run?.event === "workflow_dispatch"
    && String(run?.display_title || "") === "RentCars watchdog recovery";
}

/** True for a run the OVH timer started for the 19:17 or 10:17 slot. */
function isOvhScheduledRun(run) {
  const title = String(run?.display_title || "");
  return run?.event === "workflow_dispatch" && (title === OVH_NIGHT_RUN_TITLE || title === OVH_DAYTIME_RUN_TITLE);
}

/** True for any run that stands for a planned collection: GitHub schedule or the OVH timer. */
function isScheduledRun(run) {
  return run?.event === "schedule" || isOvhScheduledRun(run);
}

/** True for the 10:17 (afternoon report) collection, whichever timer started it. */
function isDaytimeRun(run) {
  const title = String(run?.display_title || "");
  return (run?.event === "schedule" && title === DAYTIME_RUN_TITLE)
    || (isOvhScheduledRun(run) && title === OVH_DAYTIME_RUN_TITLE);
}

function recoveryProfile(run) {
  return isDaytimeRun(run) ? "daytime" : "night";
}

function warsawDateOf(time) {
  const parts = Object.fromEntries(WARSAW_TIME.formatToParts(new Date(time)).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * Identifies the planned collection a run stands for, e.g. "night:2026-11-23"
 * (19:17 run for the 23rd morning report) or "daytime:2026-11-23"; null for
 * manual and watchdog recovery runs.
 */
function scheduledSlotKey(run) {
  const createdAt = timestamp(run?.created_at);
  if (!isScheduledRun(run) || createdAt == null) {
    return null;
  }
  return isDaytimeRun(run)
    ? `daytime:${warsawDateOf(createdAt)}`
    : `night:${primaryRunCycleDate(createdAt)}`;
}

/**
 * Returns the earliest trusted run that already claimed the current run's slot,
 * or null when the current run is the first one and must collect data. A delayed
 * GitHub schedule run thereby skips the slot the OVH timer started on time.
 */
function findEarlierSlotClaim(currentRun, runs, options = {}) {
  const key = scheduledSlotKey(currentRun);
  const currentTime = timestamp(currentRun?.created_at);
  if (!key || currentTime == null || !isTrustedDailyRun(currentRun, options)) {
    return null;
  }
  const isEarlier = (run) => {
    const time = timestamp(run?.created_at);
    return time != null && (time < currentTime || (time === currentTime && Number(run.id) < Number(currentRun.id)));
  };
  return (Array.isArray(runs) ? runs : [])
    .filter((run) => Number(run?.id) !== Number(currentRun.id))
    .filter((run) => isTrustedDailyRun(run, options) && scheduledSlotKey(run) === key && isEarlier(run))
    .filter((run) => currentTime - timestamp(run.created_at) <= SLOT_CLAIM_WINDOW_MS)
    .sort((left, right) => timestamp(left.created_at) - timestamp(right.created_at) || Number(left.id) - Number(right.id))[0]
    || null;
}

async function includeTriggeredRun(runs, options = {}) {
  const env = options.env || process.env;
  const availableRuns = Array.isArray(runs) ? runs : [];
  if (env.WATCHDOG_MODE !== "workflow_run") {
    return availableRuns;
  }

  const runId = Number(env.WATCHDOG_TRIGGER_RUN_ID);
  if (!runId) {
    return availableRuns;
  }
  const otherRuns = availableRuns.filter((run) => Number(run?.id) !== runId);

  const repository = String(env.WATCHDOG_REPOSITORY || "");
  const defaultBranch = String(env.WATCHDOG_DEFAULT_BRANCH || "");
  const apiUrl = String(env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const runUrl = `${apiUrl}/repos/${repository}/actions/runs/${runId}`;
  const eventRun = {
    id: runId,
    event: env.WATCHDOG_TRIGGER_EVENT,
    status: env.WATCHDOG_TRIGGER_STATUS,
    conclusion: env.WATCHDOG_TRIGGER_CONCLUSION,
    run_attempt: Number(env.WATCHDOG_TRIGGER_ATTEMPT) || 1,
    created_at: env.WATCHDOG_TRIGGER_CREATED_AT,
    display_title: env.WATCHDOG_TRIGGER_TITLE,
    head_branch: env.WATCHDOG_TRIGGER_BRANCH,
    head_repository: { full_name: env.WATCHDOG_TRIGGER_REPOSITORY },
    repository: { full_name: repository }
  };

  try {
    const token = options.token || env.GITHUB_TOKEN;
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (!repository || !defaultBranch || !token || typeof fetchImpl !== "function") {
      throw new Error("Repository, default branch, GITHUB_TOKEN, and fetch are required.");
    }
    const response = await fetchImpl(`${runUrl}?inspection=${Date.now()}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "Cache-Control": "no-cache",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28"
      },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status || "unknown"}`);
    }
    const exactRun = await response.json();
    if (Number(exactRun?.id) !== runId || !isTrustedDailyRun(exactRun, { repository, defaultBranch })) {
      throw new Error("The exact run response did not match the trusted triggered run.");
    }
    return [...otherRuns, {
      ...exactRun,
      jobs_url: `${runUrl}/jobs`
    }];
  } catch (error) {
    return [...otherRuns, {
      ...eventRun,
      has_scrape_jobs: null,
      core_jobs_succeeded: null,
      reporting_jobs_failed: null,
      reporting_only_failure: null,
      job_evidence_error: `Could not inspect exact run metadata: ${error instanceof Error ? error.message : String(error)}`
    }];
  }
}

function isTrustedDailyRun(run, options = {}) {
  const repository = String(options.repository || "");
  const defaultBranch = String(options.defaultBranch || "");
  if (!repository || !defaultBranch) {
    return false;
  }

  const sourceRepository = String(run?.head_repository?.full_name || "");
  const eventRepository = String(run?.repository?.full_name || repository);
  const trustedEvent = isScheduledRun(run) || isWatchdogRecovery(run);
  return trustedEvent
    && sourceRepository === repository
    && eventRepository === repository
    && run?.head_branch === defaultBranch;
}

function emptyDecision() {
  return { action: "none", runId: null, runAttempt: 0 };
}

function decisionForRun(action, run) {
  return {
    action,
    runId: Number(run?.id),
    runAttempt: Number(run?.run_attempt) || 1
  };
}

function isScrapeJob(job) {
  return String(job?.name || "").startsWith("Scrape chunk ");
}

function isMergeJob(job) {
  return MERGE_JOB_NAMES.has(String(job?.name || ""));
}

function isReportingJob(job) {
  const name = String(job?.name || "");
  return name === "Publish RentCars.pl report" || name.startsWith("Notify Telegram");
}

function isFailedJob(job) {
  const conclusion = String(job?.conclusion || "");
  return Boolean(conclusion) && !NON_FAILURE_CONCLUSIONS.has(conclusion);
}

function summarizeJobEvidence(jobs) {
  const availableJobs = Array.isArray(jobs) ? jobs : [];
  const scrapeJobs = availableJobs.filter(isScrapeJob);
  const mergeJobs = availableJobs.filter(isMergeJob);
  const failedJobs = availableJobs.filter(isFailedJob);
  const reportingFailures = failedJobs.filter(isReportingJob);
  const coreJobsSucceeded = scrapeJobs.length > 0
    && mergeJobs.length > 0
    && [...scrapeJobs, ...mergeJobs].every((job) => job.conclusion === "success");

  return {
    has_scrape_jobs: scrapeJobs.some((job) => job.conclusion !== "skipped"),
    access_denied: mergeJobs.some((job) => (job.steps || []).some((step) => (
      step?.name === ACCESS_DENIED_STEP_NAME && step.conclusion === "failure"
    ))),
    core_jobs_succeeded: coreJobsSucceeded,
    reporting_jobs_failed: reportingFailures.length > 0,
    reporting_only_failure: coreJobsSucceeded
      && reportingFailures.length > 0
      && failedJobs.length === reportingFailures.length
  };
}

function relevantInspectionFailure(runs, referenceRun) {
  const referenceId = Number(referenceRun?.id);
  const referenceTime = timestamp(referenceRun?.created_at);
  return (Array.isArray(runs) ? runs : [])
    .filter((run) => {
      if (!run?.job_evidence_error) {
        return false;
      }
      if (Number(run?.id) === referenceId) {
        return true;
      }
      const runTime = timestamp(run?.created_at);
      return referenceTime != null && runTime != null && runTime >= referenceTime;
    })
    .sort((left, right) => (timestamp(right.created_at) || 0) - (timestamp(left.created_at) || 0))[0];
}

function newerCancellation(runs, referenceRun) {
  return runs.find((run) => run?.conclusion === "cancelled"
    && (timestamp(run.created_at) || 0) >= (timestamp(referenceRun.created_at) || 0));
}

function decideCompletedRunRecovery(triggeredRun, runs, options = {}) {
  if (!isTrustedDailyRun(triggeredRun, options) || triggeredRun?.status !== "completed") {
    return emptyDecision();
  }

  const trustedRuns = (Array.isArray(runs) ? runs : [])
    .filter((run) => isTrustedDailyRun(run, options))
    .filter((run) => recoveryProfile(run) === recoveryProfile(triggeredRun));
  const currentRun = trustedRuns
    .filter((run) => Number(run?.id) === Number(triggeredRun.id))
    .sort((left, right) => (Number(right?.run_attempt) || 1) - (Number(left?.run_attempt) || 1))[0]
    || triggeredRun;
  if (currentRun.conclusion === "cancelled") {
    return emptyDecision();
  }
  const activeRun = trustedRuns
    .filter((run) => ACTIVE_STATUSES.has(run?.status))
    .sort((left, right) => (timestamp(right.created_at) || 0) - (timestamp(left.created_at) || 0))[0];

  if (activeRun) {
    return decisionForRun("monitor", activeRun);
  }

  const runId = Number(currentRun.id);
  const runAttempt = Number(currentRun.run_attempt) || 1;
  if (currentRun.status !== "completed" || NON_FAILURE_CONCLUSIONS.has(currentRun.conclusion)
    || newerCancellation(trustedRuns, currentRun)) {
    return emptyDecision();
  }

  const inspectionFailure = relevantInspectionFailure([...trustedRuns, currentRun], currentRun);
  if (inspectionFailure) {
    return decisionForRun("inspection_failed", inspectionFailure);
  }

  const newerSupersedingRun = trustedRuns
    .filter((run) => (
      Number(run?.id) !== runId
      && run?.status === "completed"
      && (timestamp(run.created_at) || 0) > (timestamp(currentRun.created_at) || 0)
      && (
        (run?.conclusion === "success" && run?.has_scrape_jobs === true)
        || run?.reporting_only_failure === true
      )
    ))
    .sort((left, right) => (timestamp(right.created_at) || 0) - (timestamp(left.created_at) || 0))[0];
  if (newerSupersedingRun) {
    return newerSupersedingRun.reporting_only_failure === true
      ? decisionForRun("reporting_failed", newerSupersedingRun)
      : emptyDecision();
  }
  if (currentRun.reporting_only_failure === true) {
    return decisionForRun("reporting_failed", currentRun);
  }
  // The run's own Telegram message reports the refusal; a rerun would only repeat it.
  if (currentRun.access_denied === true) {
    return currentRun.reporting_jobs_failed === true ? decisionForRun("reporting_failed", currentRun) : emptyDecision();
  }
  if (runAttempt >= 3) {
    return { action: "exhausted", runId, runAttempt };
  }
  return { action: "rerun", runId, runAttempt };
}

async function enrichRunJobEvidence(runs, options = {}) {
  const token = options.token || process.env.GITHUB_TOKEN;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  return Promise.all((Array.isArray(runs) ? runs : []).map(async (run) => {
    if (typeof run?.has_scrape_jobs === "boolean" || run?.job_evidence_error) {
      return run;
    }
    try {
      if (!run?.jobs_url) {
        throw new Error(`Run ${run?.id || "unknown"} does not provide jobs_url.`);
      }
      if (!token || typeof fetchImpl !== "function") {
        throw new Error("GITHUB_TOKEN and fetch are required to inspect watchdog job evidence.");
      }

      const separator = String(run.jobs_url).includes("?") ? "&" : "?";
      const response = await fetchImpl(`${run.jobs_url}${separator}per_page=100&inspection=${run.id}-${run.run_attempt || 1}-${Date.now()}`, {
        headers: {
          Accept: "application/vnd.github+json",
          "Cache-Control": "no-cache",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28"
        },
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) {
        throw new Error(`Could not inspect jobs for run ${run.id}: HTTP ${response.status || "unknown"}.`);
      }
      const payload = await response.json();
      if (!Array.isArray(payload?.jobs) || !Number.isInteger(payload.total_count)
        || payload.total_count !== payload.jobs.length
        || (run.status === "completed" && payload.jobs.length === 0)) {
        throw new Error(`Incomplete jobs response for run ${run.id}.`);
      }
      const jobs = payload.jobs;
      return {
        ...run,
        ...summarizeJobEvidence(jobs)
      };
    } catch (error) {
      return {
        ...run,
        has_scrape_jobs: null,
        core_jobs_succeeded: null,
        reporting_jobs_failed: null,
        reporting_only_failure: null,
        job_evidence_error: error instanceof Error ? error.message : String(error)
      };
    }
  }));
}

function selectNewestPrimaryRun(runs) {
  const orderedRuns = (Array.isArray(runs) ? [...runs] : [])
    .filter((run) => isScheduledRun(run) || isWatchdogRecovery(run))
    .sort((left, right) => (timestamp(right.created_at) || 0) - (timestamp(left.created_at) || 0));

  for (const run of orderedRuns) {
    if (run?.job_evidence_error) {
      return null;
    }
    if (run?.has_scrape_jobs === true || (
      ACTIVE_STATUSES.has(run?.status) && isWatchdogRecovery(run)
    )) {
      return run;
    }
  }
  return null;
}

function classifyDailyRuns(runs, options = {}) {
  const now = timestamp(options.now) ?? Date.now();
  const maxAgeMs = Number(options.maxAgeMs) || null;
  const recentRuns = (Array.isArray(runs) ? runs : [])
    .filter((run) => isScheduledRun(run) || isWatchdogRecovery(run))
    .filter((run) => recoveryProfile(run) === "night")
    .filter((run) => !options.repository || isTrustedDailyRun(run, options))
    .filter((run) => {
      const createdAt = timestamp(run?.created_at);
      return createdAt != null && now >= createdAt && (maxAgeMs
        ? now - createdAt <= maxAgeMs
        : primaryRunCycleDate(createdAt) === primaryRunCycleDate(now));
    });
  const candidates = recentRuns
    .filter((run) => {
      if (run?.has_scrape_jobs === true) {
        return true;
      }
      if (run?.status === "completed" && run?.conclusion && run.conclusion !== "success") {
        return true;
      }
      return ACTIVE_STATUSES.has(run?.status) && isWatchdogRecovery(run);
    })
    .sort((left, right) => {
      const recoveryDifference = Number(ACTIVE_STATUSES.has(right?.status) && isWatchdogRecovery(right))
        - Number(ACTIVE_STATUSES.has(left?.status) && isWatchdogRecovery(left));
      const evidenceDifference = Number(right?.has_scrape_jobs === true) - Number(left?.has_scrape_jobs === true);
      return recoveryDifference
        || evidenceDifference
        || (timestamp(right.created_at) || 0) - (timestamp(left.created_at) || 0);
    });

  const primaryRun = candidates[0];
  if (!primaryRun) {
    const inspectionFailure = recentRuns
      .filter((run) => Boolean(run?.job_evidence_error))
      .sort((left, right) => (timestamp(right.created_at) || 0) - (timestamp(left.created_at) || 0))[0];
    if (inspectionFailure) {
      return {
        action: "inspection_failed",
        runId: Number(inspectionFailure.id),
        runAttempt: Number(inspectionFailure.run_attempt) || 1
      };
    }
    return { action: "missing", runId: null, runAttempt: 0 };
  }

  const runId = Number(primaryRun.id);
  const runAttempt = Number(primaryRun.run_attempt) || 1;
  if (ACTIVE_STATUSES.has(primaryRun.status)) {
    return { action: "monitor", runId, runAttempt };
  }
  if (primaryRun.conclusion === "cancelled" || newerCancellation(recentRuns, primaryRun)) {
    return { action: "none", runId, runAttempt };
  }
  const inspectionFailure = relevantInspectionFailure(recentRuns, primaryRun);
  if (inspectionFailure) {
    return decisionForRun("inspection_failed", inspectionFailure);
  }
  if (primaryRun.status === "completed" && NON_FAILURE_CONCLUSIONS.has(primaryRun.conclusion)) {
    return { action: "none", runId, runAttempt };
  }
  if (primaryRun.reporting_only_failure === true) {
    return { action: "reporting_failed", runId, runAttempt };
  }
  if (primaryRun.access_denied === true) {
    return { action: primaryRun.reporting_jobs_failed === true ? "reporting_failed" : "none", runId, runAttempt };
  }
  if (runAttempt >= 3) {
    return { action: "exhausted", runId, runAttempt };
  }
  return { action: "rerun", runId, runAttempt };
}

async function main() {
  const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (!Array.isArray(input) && (!Array.isArray(input.workflow_runs)
    || !Number.isInteger(input.total_count) || input.total_count !== input.workflow_runs.length)) {
    throw new Error("Incomplete workflow runs response; automatic recovery is blocked.");
  }
  const listedRuns = Array.isArray(input) ? input : input.workflow_runs;
  if (process.env.WATCHDOG_OUTPUT === "slot_claim") {
    const currentRun = JSON.parse(process.env.WATCHDOG_CURRENT_RUN || "null");
    const claim = findEarlierSlotClaim(currentRun, listedRuns, {
      repository: process.env.WATCHDOG_REPOSITORY,
      defaultBranch: process.env.WATCHDOG_DEFAULT_BRANCH
    });
    process.stdout.write(JSON.stringify({
      slot: scheduledSlotKey(currentRun),
      claimedBy: claim ? Number(claim.id) : null
    }));
    return;
  }
  const since = timestamp(process.env.WATCHDOG_SINCE);
  if (since != null && listedRuns.some((run) => timestamp(run.created_at) == null || timestamp(run.created_at) < since)) {
    throw new Error("Workflow runs response is outside the requested date window; automatic recovery is blocked.");
  }
  console.error(`Watchdog evidence: ${JSON.stringify({ since: process.env.WATCHDOG_SINCE || null,
    runs: listedRuns.map(({ id, run_attempt, created_at, status, conclusion }) =>
      ({ id, run_attempt, created_at, status, conclusion })) })}`);
  const runs = await includeTriggeredRun(listedRuns);
  const enrichedRuns = await enrichRunJobEvidence(runs);
  for (const run of enrichedRuns.filter((entry) => entry?.job_evidence_error)) {
    console.error(`Watchdog warning for run ${run.id}: ${run.job_evidence_error}`);
  }
  if (process.env.WATCHDOG_OUTPUT === "latest_primary_run_id") {
    const latestPrimaryRun = selectNewestPrimaryRun(enrichedRuns);
    if (!latestPrimaryRun) {
      throw new Error("No primary RentCars run with scrape job evidence was found.");
    }
    process.stdout.write(String(latestPrimaryRun.id));
    return;
  }
  const options = {
    now: process.env.WATCHDOG_NOW || undefined,
    repository: process.env.WATCHDOG_REPOSITORY || undefined,
    defaultBranch: process.env.WATCHDOG_DEFAULT_BRANCH || undefined
  };
  if (process.env.WATCHDOG_MODE === "workflow_run") {
    const triggeredRunId = Number(process.env.WATCHDOG_TRIGGER_RUN_ID);
    const apiRun = enrichedRuns.find((run) => Number(run?.id) === triggeredRunId);
    const triggeredRun = apiRun || {
      has_scrape_jobs: null,
      core_jobs_succeeded: null,
      reporting_jobs_failed: null,
      reporting_only_failure: null,
      job_evidence_error: `Triggered run ${triggeredRunId || "unknown"} was not returned by the runs API.`,
      id: triggeredRunId,
      event: process.env.WATCHDOG_TRIGGER_EVENT,
      status: process.env.WATCHDOG_TRIGGER_STATUS,
      conclusion: process.env.WATCHDOG_TRIGGER_CONCLUSION,
      run_attempt: Number(process.env.WATCHDOG_TRIGGER_ATTEMPT) || 1,
      created_at: process.env.WATCHDOG_TRIGGER_CREATED_AT,
      display_title: process.env.WATCHDOG_TRIGGER_TITLE,
      head_branch: process.env.WATCHDOG_TRIGGER_BRANCH,
      head_repository: { full_name: process.env.WATCHDOG_TRIGGER_REPOSITORY },
      repository: { full_name: process.env.WATCHDOG_REPOSITORY }
    };
    process.stdout.write(JSON.stringify(decideCompletedRunRecovery(
      triggeredRun,
      enrichedRuns,
      options
    )));
    return;
  }
  process.stdout.write(JSON.stringify(classifyDailyRuns(enrichedRuns, options)));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

module.exports = {
  OVH_DAYTIME_RUN_TITLE,
  OVH_NIGHT_RUN_TITLE,
  findEarlierSlotClaim,
  isDaytimeRun,
  isOvhScheduledRun,
  isScheduledRun,
  scheduledSlotKey,
  primaryRunCycleDate,
  classifyDailyRuns,
  decideCompletedRunRecovery,
  enrichRunJobEvidence,
  includeTriggeredRun,
  isTrustedDailyRun,
  selectNewestPrimaryRun
};
