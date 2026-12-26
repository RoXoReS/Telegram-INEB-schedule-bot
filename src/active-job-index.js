// Индекс активных задач очередей в ADMIN_STORAGE.
// Позволяет ежеминутному cron находить зависшие задачи через get(),
// не расходуя лимит KV list-операций (1000/сутки на Free-плане).
const ACTIVE_JOB_INDEX_TTL_SECONDS = 48 * 60 * 60; // больше TTL самих задач (24 часа)

function normalizeJobIds(value) {
    if (!Array.isArray(value)) return [];
    const unique = [];
    for (const item of value) {
        if (typeof item !== 'string' || !item) continue;
        if (!unique.includes(item)) unique.push(item);
    }
    return unique;
}

async function loadActiveJobIds(storage, indexKey) {
    const raw = await storage.get(indexKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return normalizeJobIds(parsed);
}

export async function readActiveJobIds(storage, indexKey) {
    if (!storage || !indexKey) return [];
    try {
        return await loadActiveJobIds(storage, indexKey);
    } catch (error) {
        console.error(`Error reading active job index ${indexKey}:`, error);
        return [];
    }
}

async function writeActiveJobIds(storage, indexKey, jobIds) {
    const normalized = normalizeJobIds(jobIds);
    try {
        if (normalized.length === 0) {
            await storage.delete(indexKey);
            return;
        }
        await storage.put(indexKey, JSON.stringify(normalized), {
            expirationTtl: ACTIVE_JOB_INDEX_TTL_SECONDS
        });
    } catch (error) {
        console.error(`Error writing active job index ${indexKey}:`, error);
    }
}

export async function addActiveJobId(storage, indexKey, jobId) {
    if (!storage || !indexKey || typeof jobId !== 'string' || !jobId) return;
    let jobIds;
    try {
        jobIds = await loadActiveJobIds(storage, indexKey);
    } catch (error) {
        console.error(`Error reading active job index ${indexKey}:`, error);
        return;
    }
    if (jobIds.includes(jobId)) return;
    jobIds.push(jobId);
    await writeActiveJobIds(storage, indexKey, jobIds);
}

export async function removeActiveJobId(storage, indexKey, jobId) {
    if (!storage || !indexKey || typeof jobId !== 'string' || !jobId) return;
    let jobIds;
    try {
        jobIds = await loadActiveJobIds(storage, indexKey);
    } catch (error) {
        console.error(`Error reading active job index ${indexKey}:`, error);
        return;
    }
    if (!jobIds.includes(jobId)) return;
    await writeActiveJobIds(storage, indexKey, jobIds.filter(id => id !== jobId));
}
