// The Nightly card's settings in main: read them with the task's state, and save them so .env and
// Task Scheduler never disagree. Saves run one at a time. A save registers (or removes) the task
// first, reads it back and checks it, then writes .env; any failure puts both back as they were:
// the previous definition re-registered, or the new task removed when there was none.

const fs = require("fs");
const path = require("path");
const {
  normalizeSchedule,
  scheduleFromEnv,
  scheduleToEnv,
  newSetId,
  renderTaskXml,
  verifyTaskXml,
  taskOwner,
  nextSlotAfter,
  sameFolder,
  slotHistory,
} = require("./schedule");

function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

function isUserOf(owner, q) {
  if (!owner) return false;
  const o = owner.toLowerCase();
  return o === String(q.sid).toLowerCase() || o === String(q.account).toLowerCase();
}

function createScheduleSettings({
  userData,
  task,
  inventory,
  readEnv,
  writeEnv,
  exePath,
  available,
  unavailableReason = null,
  now = () => new Date(),
  log = () => {},
}) {
  const backupFile = path.join(userData, "backups", "task-backup.xml");
  let queue = Promise.resolve();
  const serial = (fn) => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  const current = () => scheduleFromEnv(readEnv()).schedule;
  const wantFor = (q, schedule) => ({
    sid: q.sid,
    account: q.account,
    command: exePath,
    schedule,
    uri: task.uri,
  });

  /** The task as the page shows it. Never throws: an unreadable scheduler is a state. */
  async function taskState(schedule) {
    if (!available) return { available: false, reason: unavailableReason };
    let q;
    try {
      q = await task.query();
    } catch (error) {
      return { available: true, readable: false, error: error.code || "TASK_FAILED" };
    }
    const base = {
      available: true,
      readable: true,
      uri: task.uri,
      exists: q.exists,
      state: q.state ?? null,
      lastRunTime: q.lastRunTime ?? null,
      lastTaskResult: Number.isInteger(q.lastTaskResult) ? q.lastTaskResult : null,
      nextRunTime: q.nextRunTime ?? null,
    };
    if (!q.exists)
      return { ...base, ownedByOther: false, problems: schedule.enabled ? ["missing"] : [] };
    const owner = taskOwner(q.xml ?? "");
    if (!isUserOf(owner, q)) return { ...base, ownedByOther: true, problems: ["owned-by-other"] };
    const problems = schedule.enabled
      ? verifyTaskXml(q.xml, wantFor(q, schedule))
      : ["present-while-off"];
    return { ...base, ownedByOther: false, problems };
  }

  /** Which physical disk each folder is on; {} when unknown. */
  async function disks(folders) {
    if (!available || folders.length === 0) return {};
    try {
      return (await task.disks(folders)) ?? {};
    } catch {
      return {};
    }
  }

  /**
   * Everything the Nightly card shows: the settings, the task, the next slot, the 14-day strip,
   * the set's backups in its folder (count, bytes, newest size), free space, and whether the
   * folder is on the same physical disk as the data.
   */
  async function get() {
    const schedule = current();
    const at = now();
    const publications = inventory?.publications() ?? [];
    const inSet = publications.filter(
      (p) => p.setId === schedule.setId && sameFolder(p.destination, schedule.destination)
    );
    const newest = [...inSet].sort(
      (a, b) => Date.parse(b.snapshotAt) - Date.parse(a.snapshotAt)
    )[0];
    const dest = schedule.destination;
    const [taskInfo, diskInfo] = await Promise.all([
      taskState(schedule),
      dest ? disks([dest, userData]) : Promise.resolve({}),
    ]);
    const destDisk = dest ? diskInfo[dest] : null;
    const dataDisk = diskInfo[userData];
    const free = dest ? freeBytes(dest) : null;
    return {
      available,
      reason: available ? null : unavailableReason,
      schedule,
      nextSlot: schedule.enabled
        ? (nextSlotAfter(at, schedule.days, schedule.time)?.toISOString() ?? null)
        : null,
      task: taskInfo,
      history: slotHistory({
        now: at,
        schedule,
        publications,
        attempts: inventory?.attempts() ?? [],
      }),
      set: {
        count: inSet.length,
        bytes: inSet.reduce((sum, p) => sum + (p.size || 0), 0),
        newestBytes: newest?.size ?? null,
      },
      destination: dest
        ? {
            exists: free !== null,
            freeBytes: free,
            disk: destDisk ?? null,
            sameDiskAsData: destDisk && dataDisk ? destDisk.disk === dataDisk.disk : null,
          }
        : null,
    };
  }

  async function restore(previousXml) {
    try {
      if (previousXml) await task.register(previousXml);
      else await task.unregister();
      return true;
    } catch (error) {
      log("Restoring the backup task failed", { code: error.code });
      return false;
    }
  }

  /**
   * Save the card. Resolves { success: true, state } or { success: false, code, errors?,
   * problems? }. Codes: BACKUP_SCHEDULE_INVALID, BACKUP_SCHEDULE_UNAVAILABLE,
   * BACKUP_TASK_OWNED_BY_OTHER, BACKUP_TASK_FAILED, BACKUP_TASK_DRIFT, BACKUP_SETTINGS_WRITE.
   */
  function save(input) {
    return serial(async () => {
      if (!available) return { success: false, code: "BACKUP_SCHEDULE_UNAVAILABLE" };
      const previous = current();
      const { schedule: next, errors } = normalizeSchedule({
        ...previous,
        ...input,
        setId: undefined,
        revisedAt: undefined,
      });
      if (errors.length) return { success: false, code: "BACKUP_SCHEDULE_INVALID", errors };
      if (next.enabled && !next.destination)
        return { success: false, code: "BACKUP_SCHEDULE_INVALID", errors: ["destination"] };
      next.setId = previous.setId || newSetId();
      // Edits to when it runs are prospective; a new folder or categories need a fresh backup.
      const whenChanged =
        next.enabled !== previous.enabled ||
        next.time !== previous.time ||
        next.days.join() !== previous.days.join();
      next.revisedAt =
        whenChanged || !previous.revisedAt ? now().toISOString() : previous.revisedAt;

      let q;
      try {
        q = await task.query();
      } catch (error) {
        return { success: false, code: "BACKUP_TASK_FAILED", message: error.message };
      }
      const previousXml = q.exists ? q.xml : null;
      if (q.exists && !isUserOf(taskOwner(previousXml ?? ""), q))
        return { success: false, code: "BACKUP_TASK_OWNED_BY_OTHER" };
      if (previousXml) {
        try {
          fs.mkdirSync(path.dirname(backupFile), { recursive: true });
          fs.writeFileSync(backupFile, previousXml, "utf8");
        } catch {}
      }

      try {
        if (next.enabled) {
          const want = wantFor(q, next);
          const stored = await task.register(renderTaskXml({ ...want, startDate: now() }));
          const problems = verifyTaskXml(stored, want);
          if (problems.length) {
            await restore(previousXml);
            log("The backup task didn't take", { problems });
            return { success: false, code: "BACKUP_TASK_DRIFT", problems };
          }
        } else if (q.exists) {
          await task.unregister();
        }
      } catch (error) {
        await restore(previousXml);
        return { success: false, code: "BACKUP_TASK_FAILED", message: error.message };
      }

      try {
        await writeEnv(scheduleToEnv(next));
      } catch (error) {
        await restore(previousXml);
        log("Saving the nightly backup settings failed", { message: error.message });
        return { success: false, code: "BACKUP_SETTINGS_WRITE" };
      }
      log("Nightly backup saved", {
        enabled: next.enabled,
        days: next.days.length,
        time: next.time,
        sameFolderAsBefore: sameFolder(next.destination, previous.destination),
      });
      return { success: true, state: await get() };
    });
  }

  /** Reset app data: the task goes with the data it backs up. */
  function removeTask() {
    if (!available) return Promise.resolve(false);
    return serial(() => task.unregister().catch(() => false));
  }

  return { get, save, removeTask, current };
}

module.exports = { createScheduleSettings };
