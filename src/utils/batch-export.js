import { createOperation } from "./operation.js";
import { normalizeMatchId, rowGet } from "./video-utils.js";
import { ID_COLUMN_ALIASES } from "./types.js";
import {
  findTextOpForRegion,
  getGlobalTextStyleFromState,
  mergeTextStyles,
  pickTextStyle,
  textOpMatchesRegion,
} from "./text-style.js";

const rowIndexCache = new WeakMap();
const matchCache = new WeakMap();

export function autoExcelMapping(headers, templateRegions) {
  const idColumn =
    headers.find((h) => ID_COLUMN_ALIASES.includes(h.toLowerCase().trim())) || headers[0] || null;
  const columns = {};
  for (const tr of templateRegions) {
    const labelKey = tr.label.toLowerCase().trim();
    const match = headers.find((h) => h.toLowerCase().trim() === labelKey);
    if (match) columns[tr.id] = match;
  }
  return { idColumn, columns };
}

function rowIndexFor(rows, idColumn) {
  if (!rows || typeof rows !== "object") return { byId: new Map(), duplicates: new Set() };
  const key = idColumn ?? null;
  let byColumn = rowIndexCache.get(rows);
  if (byColumn?.has(key)) return byColumn.get(key);
  const byId = new Map();
  const duplicates = new Set();
  if (key) {
    for (let index = 0; index < rows.length; index++) {
      const raw = rowGet(rows[index], key);
      if (raw == null || raw === "") continue;
      const id = normalizeMatchId(raw);
      if (byId.has(id)) duplicates.add(id);
      else byId.set(id, index);
    }
  }
  const result = { byId, duplicates };
  if (!byColumn) {
    byColumn = new Map();
    rowIndexCache.set(rows, byColumn);
  }
  byColumn.set(key, result);
  return result;
}

function computeMatch(queue, rows, idColumn) {
  const { byId, duplicates } = rowIndexFor(rows, idColumn);
  const status = {};
  const report = { matched: 0, unmatched: 0, duplicate: 0, total: queue.length };
  if (!idColumn || !rows.length) {
    report.unmatched = queue.length;
    return {
      byId,
      duplicates,
      status,
      report,
      rowIndexByFilename: Object.fromEntries([...byId].filter(([id]) => id)),
    };
  }
  for (let index = 0; index < queue.length; index++) {
    const id = normalizeMatchId(queue[index]?.filename);
    const kind = !byId.has(id) ? "unmatched" : duplicates.has(id) ? "duplicate" : "matched";
    status[index] = kind;
    report[kind]++;
  }
  return {
    byId,
    duplicates,
    status,
    report,
    rowIndexByFilename: Object.fromEntries([...byId].filter(([id]) => id)),
  };
}

/**
 * Batch Export ↔ Excel link: match status, row index and report for the
 * current queue, rows and ID column, memoized by immutable references.
 */
export function deriveBatchLink(state) {
  const queue = state?.queue || [];
  const rows = state?.excelRows || [];
  const idColumn = state?.excelMapping?.idColumn ?? null;
  const queueKey = queue && typeof queue === "object" ? queue : null;
  const rowsKey = rows && typeof rows === "object" ? rows : null;
  if (queueKey && rowsKey) {
    let byRows = matchCache.get(queueKey);
    let byColumn = byRows?.get(rowsKey);
    if (byColumn?.has(idColumn)) return byColumn.get(idColumn);
    const result = computeMatch(queue, rows, idColumn);
    if (!byRows) {
      byRows = new WeakMap();
      matchCache.set(queueKey, byRows);
    }
    if (!byColumn) {
      byColumn = new Map();
      byRows.set(rowsKey, byColumn);
    }
    byColumn.set(idColumn, result);
    return result;
  }
  return computeMatch(queue, rows, idColumn);
}

function textOpsEqual(previous, next) {
  if (previous.length !== next.length) return false;
  return next.every((op, index) => {
    const old = previous[index];
    if (!old || old.mode !== op.mode) return false;
    if (op.mode !== "text") return old === op || old.id === op.id;
    return ["text", "batchRegionId", "fontSize", "fontColor", "fontFamily", "fontWeight"].every(
      (key) => (old[key] ?? null) === (op[key] ?? null),
    );
  });
}

export function removeLinkedTemplateText(operations, templateRegions) {
  return operations.filter(
    (op) =>
      op.mode !== "text" ||
      op.batchRegionId == null ||
      !templateRegions.some((tr) => textOpMatchesRegion(op, tr.region, tr.id)),
  );
}

function applyExcelText(state, link, preserveManual) {
  if (!state.excelMapping.idColumn || !state.excelRows.length) return state.queue;
  const globalStyle = getGlobalTextStyleFromState(state);
  let changed = false;
  const queue = state.queue.map((item, index) => {
    let operations = item.operations;
    if (link.status[index] === "matched") {
      const row = state.excelRows[link.byId.get(normalizeMatchId(item.filename))];
      const linked = preserveManual
        ? item.operations.filter((op) => op.mode !== "text" || op.batchRegionId != null)
        : item.operations;
      const preserved = preserveManual
        ? removeLinkedTemplateText(item.operations, state.templateRegions)
        : item.operations.filter(
            (op) =>
              op.mode !== "text" ||
              !state.templateRegions.some(
                (tr) => tr.region && textOpMatchesRegion(op, tr.region, tr.id),
              ),
          );
      const text = state.templateRegions.map((tr) => {
        const { op } = findTextOpForRegion(linked, tr.region, tr.id);
        const column = state.excelMapping.columns?.[tr.id];
        const value = column ? rowGet(row, column) : undefined;
        return createOperation({
          mode: "text",
          batchRegionId: tr.id,
          region: { ...(op?.region || tr.region) },
          text: value != null ? String(value) : "",
          ...pickTextStyle(op || mergeTextStyles(globalStyle, tr.style)),
        });
      });
      operations = [...preserved, ...text];
    }
    if (
      item.status === "idle" &&
      item.progress === 0 &&
      !item.error &&
      textOpsEqual(item.operations, operations)
    )
      return item;
    changed = true;
    return { ...item, operations, status: "idle", progress: 0, error: null };
  });
  return changed ? queue : state.queue;
}

export function reconcileBatchExport(
  state,
  changes = {},
  { applyExcel = false, preserveManual = false } = {},
) {
  const next = { ...state, ...changes };
  const queue = next.queue || [];
  const rows = next.excelRows || [];
  const mapping = next.excelMapping || { idColumn: null, columns: {} };
  const link = deriveBatchLink({ ...next, queue, excelRows: rows, excelMapping: mapping });
  return {
    patch: {
      ...changes,
      queue: applyExcel
        ? applyExcelText(
            {
              ...next,
              queue,
              excelRows: rows,
              excelMapping: mapping,
              templateRegions: next.templateRegions || [],
            },
            link,
            preserveManual,
          )
        : queue,
      excelRowIndexByFilename: link.rowIndexByFilename,
      excelMatchStatus: link.status,
    },
    report: link.report,
  };
}

export function batchExcelRowIndex(state, videoIdx) {
  const { queue, excelMapping, excelRows } = state;
  if (
    !excelMapping?.idColumn ||
    !Number.isInteger(videoIdx) ||
    videoIdx < 0 ||
    videoIdx >= queue.length
  )
    return -1;
  const id = normalizeMatchId(queue[videoIdx].filename);
  if (id !== "") {
    const link = deriveBatchLink(state);
    return Object.hasOwn(link.rowIndexByFilename, id) ? link.rowIndexByFilename[id] : -1;
  }
  return excelRows.findIndex((row) => {
    const value = rowGet(row, excelMapping.idColumn);
    return value != null && normalizeMatchId(value) === id;
  });
}

function updateRows(state, rows, idChanged) {
  const idColumn = state.excelMapping.idColumn;
  const current = rowIndexCache.get(state.excelRows)?.get(idColumn);
  if (!idChanged && current) {
    rowIndexCache.set(rows, new Map([[idColumn, current]]));
    return { excelRows: rows };
  }
  return reconcileBatchExport(state, { excelRows: rows }).patch;
}

export function syncBatchTextToExcel(state, videoIdx, regionId, text, changes = {}) {
  const next = { ...state, ...changes };
  const column = next.excelMapping?.columns?.[regionId];
  if (!column) return changes;
  const rowIdx = batchExcelRowIndex(next, videoIdx);
  if (rowIdx < 0) return changes;
  const current = rowGet(next.excelRows[rowIdx], column);
  if (String(current ?? "") === String(text ?? "")) return changes;
  const rows = next.excelRows.map((row, index) =>
    index === rowIdx ? { ...row, [column]: text } : row,
  );
  return { ...changes, ...updateRows(next, rows, column === next.excelMapping.idColumn) };
}

export function syncBatchOperationsToExcel(state) {
  const { queue, templateRegions, excelMapping, excelRows } = state;
  if (!excelMapping?.idColumn || !excelRows.length || !templateRegions.length) return {};
  const link = deriveBatchLink(state);
  const rows = excelRows.map((row) => ({ ...row }));
  let changed = false;
  let idChanged = false;
  for (const item of queue) {
    const id = normalizeMatchId(item.filename);
    if (!Object.hasOwn(link.rowIndexByFilename, id)) continue;
    const rowIdx = link.rowIndexByFilename[id];
    for (const tr of templateRegions) {
      const column = excelMapping.columns?.[tr.id];
      if (!column) continue;
      const { op } = findTextOpForRegion(item.operations, tr.region, tr.id);
      const text = op?.text ?? "";
      if (String(rows[rowIdx][column] ?? "") === text) continue;
      rows[rowIdx][column] = text;
      changed = true;
      if (column === excelMapping.idColumn) idChanged = true;
    }
  }
  return changed ? updateRows(state, rows, idChanged) : {};
}
