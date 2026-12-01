"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import {
  buildClientProfitability,
  buildMonthlySummary,
  buildMonthlyWorkSummary,
  buildOutsourcePaymentSummary,
  calculateAutoWorkCount,
  FREE_MANUAL_ALLOWANCE,
  findPreviousReport,
  formatCurrency,
  formatMinutes,
  formatNumber,
  formatPercent,
  getCurrentMonth,
  monthFromDate,
  resolveMonthlyOutsourceUnitPrice,
  unitLabel,
  unitPriceLabelFor,
  unitQuantityFor
} from "@/lib/calculations";
import {
  downloadClientBillingCsv,
  downloadMonthlyCsv,
  downloadMonthlyWorkReportCsv,
  downloadMonthlyWorkSummaryCsv,
  downloadOutsourcePaymentDetailCsv,
  downloadOutsourcePaymentSummaryCsv,
  downloadSortingDailyReportCsv
} from "@/lib/csv";
import {
  downloadBackupJson,
  downloadClientSummaryBackupCsv,
  downloadMonthlyWorkReportsBackupCsv,
  downloadOutsourceDetailsBackupCsv,
  downloadSortingReportsBackupCsv,
  readRecentLocalBackups,
  saveRecentLocalBackup,
  type BackupKind,
  type RecentLocalBackup
} from "@/lib/backup";
import {
  createSampleData,
  CLOSED_MONTH_MESSAGE,
  closeMonth,
  deleteClient,
  deleteClientPermanently,
  deleteMonthlyWorkReport,
  deleteReport,
  deleteWorker,
  deleteWorkerPermanently,
  deleteWorkType,
  deleteWorkTypePermanently,
  fetchData,
  hasValidClosingBackup,
  issueWorkerShareLink,
  isMonthClosed,
  latestClosingBackup,
  recordFullBackup,
  reopenMonth,
  toggleWorkerShareLink,
  updatePaymentStatementSettings,
  updateSortingUnitPrice,
  updateUnitPrice,
  updateWorkerOutsourcePrice,
  upsertWorkTypeWithPrice,
  upsertClient,
  upsertMonthlyWorkReport,
  upsertReport,
  upsertWorker,
  upsertWorkerWorkTypeOutsourcePrice,
  deleteWorkerWorkTypeOutsourcePrice,
  isBillingSchemaReady,
  upsertClientWorkTypeBillingPrice,
  deleteClientWorkTypeBillingPrice
} from "@/lib/storage";
import {
  ALLOWED_TIME_UNIT_MINUTES,
  billingSourceLabel,
  billingUnitLabel,
  roundsUpBillingUnit,
  effectiveBillingPrice,
  findClientBillingPrice,
  planMonthlyBilling,
  resolveBillingPrice,
  standardBillingUnitQuantity,
  type ResolvedBillingPrice
} from "@/lib/billing";
import {
  calculateSortingCountState,
  emptySortingCountState,
  normalizeCountInput,
  parseCountInput,
  sortingCountStateFromValues,
  valuesFromCountInputs,
  type SortingCountKey,
  type SortingCountState
} from "@/lib/sorting-count";
import { calculateMonthlyWorkAmount } from "@/lib/calculations";
import { SupabaseConnectionProblemPanel } from "@/components/SupabaseConnectionProblemPanel";
import { fiscalStartMonth, fiscalYearFromDate, fiscalYearOptions, normalizeClosingMonth } from "@/lib/fiscal-year";
import type {
  AppData,
  AuditLog,
  BackupRecord,
  Client,
  DailyReport,
  MonthlyWorkReport,
  MonthlyWorkReportInput,
  MonthlyClosing,
  PaymentStatementSettings,
  ReportInput,
  SortingUnitPrice,
  UnitPrice,
  Worker,
  WorkerOutsourcePrice,
  WorkerOutsourceSummaryRow,
  WorkerWorkTypeOutsourcePrice,
  WorkType
} from "@/lib/types";

type MainTab = "input" | "summary" | "closing" | "outsource" | "more";
type MoreTab = "home" | "list" | "billing" | "backup" | "settings";
type WorkKind = "sorting" | string;
type SettingsTab = "clients" | "clientPrices" | "workers" | "workTypes" | "prices" | "paymentStatement";

type BackupPreview = {
  fileName: string;
  backupCreatedAt: string;
  backupSchemaVersion: string;
  backupType: string;
  sortingReports: number;
  monthlyWorkReports: number;
  clients: number;
  workers: number;
  workTypes: number;
  unitPrices: number;
  workerOutsourcePrices: number;
  workerShareLinks: number;
  hasPaymentStatementSettings: boolean;
};

function nextMasterCode(prefix: string, codes: string[]) {
  const used = new Set(codes.map((code) => code.trim()).filter(Boolean));
  let index = 1;
  while (true) {
    const code = `${prefix}${String(index).padStart(3, "0")}`;
    if (!used.has(code)) return code;
    index += 1;
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "処理に失敗しました。";
}

type ConfirmKind = "sorting" | "monthly" | null;

function amountByUnit(quantity: number, unitQuantity: number, amount: number) {
  return Math.round((quantity / unitQuantity) * amount);
}

function outsourceByUnit(quantity: number, unitQuantity: number, outsourceAmount: number) {
  return Math.round((quantity / unitQuantity) * outsourceAmount);
}

function displayMemo(memo: string) {
  return memo.trim() || "なし";
}

function sortingBillableForReport(reports: DailyReport[], target: DailyReport) {
  let result = { manualFreeApplied: 0, manualBillable: target.manualCount, smartBillable: target.smartImportCount, smartFreeApplied: 0 };
  const sortedReports = reports
    .filter((report) => report.clientId === target.clientId)
    .slice()
    .sort((a, b) => `${a.workDate}-${a.createdAt}-${a.id}`.localeCompare(`${b.workDate}-${b.createdAt}-${b.id}`));
  const allocationByReport = new Map<string, typeof result>();
  let remainingFree = FREE_MANUAL_ALLOWANCE;

  sortedReports.forEach((report) => {
    const manualFreeApplied = Math.min(remainingFree, report.manualCount);
    allocationByReport.set(report.id, {
      manualFreeApplied,
      manualBillable: Math.max(report.manualCount - manualFreeApplied, 0),
      smartBillable: report.smartImportCount,
      smartFreeApplied: 0
    });
    remainingFree = Math.max(remainingFree - manualFreeApplied, 0);
  });

  sortedReports.forEach((report) => {
    const current = allocationByReport.get(report.id);
    if (!current) return;
    const smartFreeApplied = Math.min(remainingFree, report.smartImportCount);
    allocationByReport.set(report.id, {
      ...current,
      smartBillable: Math.max(report.smartImportCount - smartFreeApplied, 0),
      smartFreeApplied
    });
    remainingFree = Math.max(remainingFree - smartFreeApplied, 0);
  });

  result = allocationByReport.get(target.id) ?? result;
  return result;
}

const emptySettings: PaymentStatementSettings = {
  title: "支払明細書",
  issuerName: "",
  issuerAddress: "",
  issuerPhone: "",
  issuerEmail: "",
  registrationNumber: "",
  paymentDueText: "翌月末払い",
  bankFeeText: "振込手数料は受取人負担とします。",
  notes: "",
  footerText: "ご確認ありがとうございます。",
  updatedAt: ""
};

const emptyData: AppData = {
  workers: [],
  clients: [],
  reports: [],
  workTypes: [],
  unitPrices: [],
  sortingUnitPrices: [],
  workerOutsourcePrices: [],
  workerWorkTypeOutsourcePrices: [],
    clientWorkTypeBillingPrices: [],
  workerShareLinks: [],
  paymentStatementSettings: emptySettings,
  monthlyWorkReports: [],
  monthlyClosings: [],
  backupRecords: [],
  auditLogs: []
};

function todayDate() {
  return new Date().toISOString().slice(0, 10);
}

function clientClosingMonth(data: AppData, clientId: string) {
  return normalizeClosingMonth(data.clients.find((client) => client.id === clientId)?.closingMonth);
}

function blankSorting(data: AppData): ReportInput {
  const workDate = todayDate();
  const clientId = data.clients.find((client) => client.active)?.id ?? "";
  return {
    workDate,
    workerId: data.workers.find((worker) => worker.active)?.id ?? "",
    clientId,
    manualCount: 0,
    smartImportCount: 0,
    totalSortingCount: 0,
    memo: "",
    fiscalYear: fiscalYearFromDate(workDate, clientClosingMonth(data, clientId))
  };
}

function blankMonthly(data: AppData, kind: WorkKind): MonthlyWorkReportInput {
  const workTypeId = kind !== "sorting" ? kind : data.workTypes.find((workType) => workType.active)?.id ?? "";
  return {
    workDate: todayDate(),
    workerId: data.workers.find((worker) => worker.active)?.id ?? "",
    workTypeId,
    clientId: data.clients.find((client) => client.active)?.id ?? "",
    documentCount: 0,
    workMinutes: 0,
    memo: ""
  };
}

function latestByUpdatedAt<T extends { updatedAt: string }>(items: T[]) {
  return items.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

function safeText(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] ?? char));
}

function fileSafeName(value: string) {
  return value.replace(/[\\/:*?"<>|\s]+/g, "_");
}

export default function Home() {
  const [data, setData] = useState<AppData>(emptyData);
  const [mainTab, setMainTab] = useState<MainTab>("input");
  const [moreTab, setMoreTab] = useState<MoreTab>("home");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("clients");
  const [month, setMonth] = useState(getCurrentMonth());
  const [mode, setMode] = useState<"supabase" | "local">("local");
  const [workKind, setWorkKind] = useState<WorkKind>("sorting");
  const [editingSorting, setEditingSorting] = useState<DailyReport | null>(null);
  const [editingMonthly, setEditingMonthly] = useState<MonthlyWorkReport | null>(null);
  const [sortingForm, setSortingForm] = useState<ReportInput>(blankSorting(emptyData));
  const [sortingCountState, setSortingCountState] = useState<SortingCountState>(emptySortingCountState());
  const [monthlyForm, setMonthlyForm] = useState<MonthlyWorkReportInput>(blankMonthly(emptyData, "sorting"));
  const [workerForm, setWorkerForm] = useState<Partial<Worker> & Pick<Worker, "name">>({ name: "", code: "", active: true });
  const [clientForm, setClientForm] = useState<Partial<Client> & Pick<Client, "name">>({ name: "", code: "" });
  const [priceForms, setPriceForms] = useState<Record<string, UnitPrice>>({});
  const [sortingPriceForms, setSortingPriceForms] = useState<Record<string, SortingUnitPrice>>({});
  const [outsourcePriceForms, setOutsourcePriceForms] = useState<Record<string, WorkerOutsourcePrice>>({});
  const [paymentSettingsForm, setPaymentSettingsForm] = useState<PaymentStatementSettings>(emptySettings);
  const [selectedOutsourceWorkerId, setSelectedOutsourceWorkerId] = useState("");
  const [recentLocalBackups, setRecentLocalBackups] = useState<RecentLocalBackup[]>([]);
  const [backupPreview, setBackupPreview] = useState<BackupPreview | null>(null);
  const [message, setMessage] = useState("");
  const [connectionWarning, setConnectionWarning] = useState("");
  const [confirmKind, setConfirmKind] = useState<ConfirmKind>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ kind: "sorting" | "monthly"; id: string } | null>(null);
  const [closingNote, setClosingNote] = useState("");
  const [reopenReason, setReopenReason] = useState("");
  const [reopenConfirmText, setReopenConfirmText] = useState("");
  // 今回限りの売上単価（管理画面のみ）。空欄なら顧問先別単価→標準単価を自動適用。
  const [overridePriceText, setOverridePriceText] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [billingReady, setBillingReady] = useState(false);

  useEffect(() => {
    fetchData().then((result) => {
      setData(result.data);
      setMode(result.mode);
      setConnectionWarning(result.error ?? "");
      setBillingReady(result.mode === "local" || isBillingSchemaReady());
      setSortingForm(blankSorting(result.data));
      setSortingCountState(emptySortingCountState());
      const firstWorkType = result.data.workTypes.find((workType) => workType.active)?.id ?? "sorting";
      setMonthlyForm(blankMonthly(result.data, firstWorkType));
      setPriceForms(Object.fromEntries(result.data.unitPrices.map((price) => [price.workTypeId, price])));
      setSortingPriceForms(Object.fromEntries(result.data.sortingUnitPrices.map((price) => [price.id, price])));
      setOutsourcePriceForms(Object.fromEntries(result.data.workerOutsourcePrices.map((price) => [price.workerId, price])));
      setPaymentSettingsForm(result.data.paymentStatementSettings);
      setRecentLocalBackups(readRecentLocalBackups());
      setWorkerForm({ name: "", code: nextMasterCode("W", result.data.workers.map((worker) => worker.code)), active: true });
    });
  }, []);

  const workers = useMemo(() => new Map(data.workers.map((worker) => [worker.id, worker.name])), [data.workers]);
  const clients = useMemo(() => new Map(data.clients.map((client) => [client.id, client.name])), [data.clients]);
  const workTypes = useMemo(() => new Map(data.workTypes.map((workType) => [workType.id, workType])), [data.workTypes]);
  const selectedWorkType = useMemo(() => data.workTypes.find((workType) => workType.id === monthlyForm.workTypeId), [data.workTypes, monthlyForm.workTypeId]);
  const sortingSummary = useMemo(() => buildMonthlySummary(data, month), [data, month]);
  const monthlySummary = useMemo(() => buildMonthlyWorkSummary(data, month), [data, month]);
  const outsourceSummary = useMemo(() => buildOutsourcePaymentSummary(data, month), [data, month]);
  const clientProfitability = useMemo(() => buildClientProfitability(data, month), [data, month]);
  const monthlySortingReports = useMemo(() => data.reports.filter((report) => report.workMonth === month), [data.reports, month]);
  const currentClosing = useMemo(() => data.monthlyClosings.find((closing) => closing.targetMonth === month), [data.monthlyClosings, month]);
  const targetMonthClosed = Boolean(currentClosing?.isClosed);
  const closingBackup = useMemo(() => latestClosingBackup(data, month), [data, month]);
  const closingBackupValid = useMemo(() => hasValidClosingBackup(data, month), [data, month]);

  const allWork = useMemo(
    () =>
      [
        ...data.reports.map((report) => ({ id: report.id, date: report.workDate, kind: "仕訳作業", client: clients.get(report.clientId) ?? "未設定", worker: workers.get(report.workerId) ?? "未設定", memo: report.memo })),
        ...data.monthlyWorkReports.map((report) => ({ id: report.id, date: report.workDate, kind: workTypes.get(report.workTypeId)?.name ?? "未設定", client: clients.get(report.clientId) ?? "未設定", worker: workers.get(report.workerId) ?? "未設定", memo: report.memo }))
      ].sort((a, b) => b.date.localeCompare(a.date)),
    [clients, data.monthlyWorkReports, data.reports, workers, workTypes]
  );

  const profitability = useMemo(() => {
    const revenue = clientProfitability.reduce((sum, row) => sum + row.totalRevenue, 0);
    const outsourceCost = clientProfitability.reduce((sum, row) => sum + row.totalOutsourceCost, 0);
    const grossProfit = revenue - outsourceCost;
    return { revenue, outsourceCost, grossProfit, grossProfitRate: revenue ? (grossProfit / revenue) * 100 : 0 };
  }, [clientProfitability]);

  const previousSorting = useMemo(() => {
    if (!sortingForm.clientId || !sortingForm.workDate) return undefined;
    return findPreviousReport(data.reports, {
      id: editingSorting?.id ?? "",
      clientId: sortingForm.clientId,
      workDate: sortingForm.workDate,
      createdAt: editingSorting?.createdAt ?? new Date().toISOString(),
      fiscalYear: sortingForm.fiscalYear
    });
  }, [data.reports, editingSorting, sortingForm.clientId, sortingForm.workDate, sortingForm.fiscalYear]);
  const previousTotalSortingCount = previousSorting?.totalSortingCount;
  const sortingClosingMonth = clientClosingMonth(data, sortingForm.clientId);
  const sortingFiscalStartMonth = fiscalStartMonth(sortingClosingMonth);
  const sortingAutoFiscalYear = fiscalYearFromDate(sortingForm.workDate, sortingClosingMonth);
  const sortingFiscalYearChoices = fiscalYearOptions(sortingAutoFiscalYear, sortingForm.fiscalYear);

  function changeSortingWorkDate(value: string) {
    setSortingForm({ ...sortingForm, workDate: value, fiscalYear: fiscalYearFromDate(value, sortingClosingMonth) });
  }

  function changeSortingClient(value: string) {
    setSortingForm({ ...sortingForm, clientId: value, fiscalYear: fiscalYearFromDate(sortingForm.workDate, clientClosingMonth(data, value)) });
  }

  useEffect(() => {
    if (workKind !== "sorting") return;
    const recalculated = calculateSortingCountState(sortingCountState, previousTotalSortingCount);
    if (JSON.stringify(recalculated) === JSON.stringify(sortingCountState)) return;
    setSortingCountState(recalculated);
    setSortingForm((current) => ({ ...current, ...valuesFromCountInputs(recalculated.inputs) }));
  }, [previousTotalSortingCount, workKind]);

  function notify(text: string) {
    setMessage(text);
    window.setTimeout(() => setMessage(""), 2600);
  }

  function exportCsv(action: () => void) {
    action();
    notify("CSVを出力しました。");
  }

  function exportBackup(kind: BackupKind) {
    downloadBackupJson(kind, data);
    notify("バックアップJSONを出力しました。");
  }

  async function exportClosingBackup() {
    const fileName = downloadBackupJson("all", data);
    const next = await recordFullBackup(month, fileName, data);
    setData(next);
    notify("月次確定前バックアップを出力しました。");
  }

  function exportBackupCsv(action: () => void) {
    action();
    notify("CSVバックアップを出力しました。");
  }

  function refreshRecentBackups(nextData: AppData, savedWork?: DailyReport | MonthlyWorkReport) {
    setRecentLocalBackups(saveRecentLocalBackup(nextData, savedWork));
  }

  async function previewBackupFile(file?: File) {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const workLogs = (parsed.work_logs ?? {}) as Record<string, unknown>;
      const sortingReports = (parsed.sorting_reports ?? workLogs.sorting_reports ?? []) as unknown[];
      const monthlyWorkReports = (parsed.monthly_work_reports ?? workLogs.monthly_work_reports ?? []) as unknown[];
      setBackupPreview({
        fileName: file.name,
        backupCreatedAt: String(parsed.backup_created_at ?? ""),
        backupSchemaVersion: String(parsed.backup_schema_version ?? ""),
        backupType: String(parsed.backup_type ?? ""),
        sortingReports: Array.isArray(sortingReports) ? sortingReports.length : 0,
        monthlyWorkReports: Array.isArray(monthlyWorkReports) ? monthlyWorkReports.length : 0,
        clients: Array.isArray(parsed.clients) ? parsed.clients.length : 0,
        workers: Array.isArray(parsed.workers) ? parsed.workers.length : 0,
        workTypes: Array.isArray(parsed.work_types) ? parsed.work_types.length : 0,
        unitPrices: Array.isArray(parsed.unit_prices) ? parsed.unit_prices.length : 0,
        workerOutsourcePrices: Array.isArray(parsed.worker_outsource_prices) ? parsed.worker_outsource_prices.length : 0,
        workerShareLinks: Array.isArray(parsed.worker_share_links) ? parsed.worker_share_links.length : 0,
        hasPaymentStatementSettings: Boolean(parsed.payment_statement_settings)
      });
      notify("バックアップ内容を確認しました。");
    } catch {
      setBackupPreview(null);
      notify("バックアップJSONを読み込めませんでした。");
    }
  }

  function switchWorkKind(kind: WorkKind) {
    setWorkKind(kind);
    if (kind === "sorting") {
      setEditingSorting(null);
      setEditingMonthly(null);
      setSortingForm(blankSorting(data));
      setSortingCountState(emptySortingCountState());
      return;
    }
    if (editingMonthly) {
      if (kind !== monthlyForm.workTypeId) {
        setMonthlyForm({ ...monthlyForm, workTypeId: kind, documentCount: 0, workMinutes: 0 });
      }
      return;
    }
    setMonthlyForm(blankMonthly(data, kind));
    setOverridePriceText("");
    setOverrideReason("");
  }

  function updateSortingCount(field: SortingCountKey, rawValue: string) {
    const normalized = normalizeCountInput(rawValue);
    const calculatedState = calculateSortingCountState({
      ...sortingCountState,
      inputs: { ...sortingCountState.inputs, [field]: normalized },
      manual: { ...sortingCountState.manual, [field]: normalized !== "" }
    }, previousTotalSortingCount);
    setSortingCountState(calculatedState);
    setSortingForm({ ...sortingForm, ...valuesFromCountInputs(calculatedState.inputs) });
  }

  function validateSortingCounts() {
    const total = parseCountInput(sortingCountState.inputs.totalSortingCount);
    const manual = parseCountInput(sortingCountState.inputs.manualCount);
    const smart = parseCountInput(sortingCountState.inputs.smartImportCount);
    const previous = previousTotalSortingCount ?? 0;
    if (total === null || manual === null || smart === null) return "総仕訳数、手入力件数、スマート取込件数を入力してください。";
    if (total - previous < 0) return "同じ対象年度内で今回総仕訳数が前回総仕訳数を下回っています。対象年度または総仕訳数を確認してください。";
    if (total - previous !== manual + smart) return "今回作業件数と、手入力件数＋スマート取込件数が一致していません。";
    return "";
  }

  function sortingPreviewRows() {
    const worker = data.workers.find((item) => item.id === sortingForm.workerId);
    const client = data.clients.find((item) => item.id === sortingForm.clientId);
    const previous = previousTotalSortingCount ?? 0;
    const workCount = sortingForm.totalSortingCount - previous;
    const report: DailyReport = {
      id: editingSorting?.id ?? "__preview__",
      workDate: sortingForm.workDate,
      workMonth: monthFromDate(sortingForm.workDate),
      workerId: sortingForm.workerId,
      clientId: sortingForm.clientId,
      manualCount: sortingForm.manualCount,
      smartImportCount: sortingForm.smartImportCount,
      totalSortingCount: sortingForm.totalSortingCount,
      memo: sortingForm.memo,
      source: sortingForm.source ?? "admin",
      sourceWorkerId: sortingForm.sourceWorkerId ?? "",
      fiscalYear: sortingForm.fiscalYear,
      fiscalYearLabel: `${sortingForm.fiscalYear}年度`,
      clientClosingMonth: sortingClosingMonth,
      clientFiscalStartMonth: sortingFiscalStartMonth,
      previousTotalJournalCount: previous,
      currentTotalJournalCount: sortingForm.totalSortingCount,
      createdAt: editingSorting?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const nextData = { ...data, reports: [...data.reports.filter((item) => item.id !== report.id), report] };
    const allocation = sortingBillableForReport(nextData.reports.filter((item) => item.workMonth === report.workMonth), report);
    const manualPrice = data.sortingUnitPrices.find((price) => price.id === "manual") ?? { amount: 60 };
    const smartPrice = data.sortingUnitPrices.find((price) => price.id === "smart") ?? { amount: 40 };
    const workerOutsource = data.workerOutsourcePrices.find((price) => price.workerId === report.workerId) ?? { manualUnitPrice: 40, smartUnitPrice: 20 };
    const revenue = allocation.manualBillable * manualPrice.amount + allocation.smartBillable * smartPrice.amount;
    const outsourceCost = report.manualCount * workerOutsource.manualUnitPrice + report.smartImportCount * workerOutsource.smartUnitPrice;
    return [
      ["作業日", sortingForm.workDate],
      ["顧問先", client?.name ?? "未設定"],
      ["担当者", worker ? `${worker.code} ${worker.name}` : "未設定"],
      ["作業種別", "仕訳作業"],
      ["対象年度", `${sortingForm.fiscalYear}年度`],
      ["決算月", `${sortingClosingMonth}月`],
      ["前回総仕訳数", `${formatNumber(previous)}件${previousSorting ? "" : "（初回）"}`],
      ["今回総仕訳数", `${formatNumber(sortingForm.totalSortingCount)}件`],
      ["今回作業件数", `${formatNumber(workCount)}件`],
      ["手入力件数", `${formatNumber(sortingForm.manualCount)}件`],
      ["手入力控除件数", `${formatNumber(allocation.manualFreeApplied)}件`],
      ["手入力請求対象件数", `${formatNumber(allocation.manualBillable)}件`],
      ["スマート取込件数", `${formatNumber(sortingForm.smartImportCount)}件`],
      ["スマート取込請求対象件数", `${formatNumber(allocation.smartBillable)}件`],
      ["無料枠", `${formatNumber(FREE_MANUAL_ALLOWANCE)}件`],
      ["スマート取込控除件数", `${formatNumber(allocation.smartFreeApplied)}件`],
      ["売上金額", formatCurrency(revenue)],
      ["外注費", formatCurrency(outsourceCost)],
      ["粗利", formatCurrency(revenue - outsourceCost)],
      ["メモ", displayMemo(sortingForm.memo)]
    ];
  }

  // 今回限りの単価の入力値。undefined=指定なし、null=解除、数値=指定。
  function monthlyOverrideValue(): number | null | undefined {
    const text = overridePriceText.trim();
    if (text !== "") return Number(text);
    if (editingMonthly?.billedPriceSource === "override") return null;
    return undefined;
  }

  // 保存時と同じ関数（planMonthlyBilling）で、適用される売上単価を求める。
  function plannedMonthlyBilling(report: Pick<MonthlyWorkReport, "clientId" | "workTypeId">, existing: MonthlyWorkReport | undefined) {
    if (!billingReady) return { billedUnitPrice: existing?.billedUnitPrice ?? null, billedUnitQuantity: existing?.billedUnitQuantity ?? null, billedPriceSource: existing?.billedPriceSource ?? null, billingOverrideReason: existing?.billingOverrideReason ?? "" };
    try {
      return planMonthlyBilling({ clientId: report.clientId, workTypeId: report.workTypeId, overrideUnitPrice: monthlyOverrideValue(), overrideReason }, existing, data);
    } catch {
      return { billedUnitPrice: null, billedUnitQuantity: null, billedPriceSource: null, billingOverrideReason: "" };
    }
  }

  function billingPriceText(workType: WorkType | undefined, billing: ResolvedBillingPrice | null) {
    if (!workType || !billing) return "未設定";
    const roundUpNote = workType.unit === "time" && roundsUpBillingUnit(billing.unitQuantity) ? "・端数切り上げ" : "";
    return `${billingUnitLabel(workType.unit, billing.unitQuantity)}${formatNumber(billing.unitPrice)}円（${billingSourceLabel(billing.source)}${roundUpNote}）`;
  }

  function monthlyPreviewRows() {
    const worker = data.workers.find((item) => item.id === monthlyForm.workerId);
    const client = data.clients.find((item) => item.id === monthlyForm.clientId);
    const workType = data.workTypes.find((item) => item.id === monthlyForm.workTypeId);
    const price = data.unitPrices.find((item) => item.workTypeId === monthlyForm.workTypeId) ?? { amount: 0, outsourceAmount: 0 };
    const quantity = workType?.unit === "time" ? monthlyForm.workMinutes : monthlyForm.documentCount;
    const unitQuantity = workType ? unitQuantityFor(workType) : 1;
    const resolvedOutsource = resolveMonthlyOutsourceUnitPrice(data, monthlyForm.workerId, monthlyForm.workTypeId, price.outsourceAmount);
    const planned = { ...monthlyForm, documentCount: workType?.unit === "count" ? monthlyForm.documentCount : 0, workMinutes: workType?.unit === "time" ? monthlyForm.workMinutes : 0, ...plannedMonthlyBilling(monthlyForm, undefined) };
    const billing = effectiveBillingPrice(planned, data);
    const revenue = calculateMonthlyWorkAmount(planned, data);
    const outsourceCost = outsourceByUnit(quantity, unitQuantity, resolvedOutsource.unitPrice);
    const rows: string[][] = [
      ["作業日", monthlyForm.workDate],
      ["顧問先", client?.name ?? "未設定"],
      ["担当者", worker ? `${worker.code} ${worker.name}` : "未設定"],
      ["作業種別", workType?.name ?? "未設定"],
      ["作業種別コード", workType?.code ?? "未設定"],
      ["作業種別名", workType?.name ?? "未設定"],
      ["単位", workType ? unitLabel(workType) : "未設定"],
      [workType?.unit === "time" ? "作業時間" : "数量", workType?.unit === "time" ? `${formatNumber(monthlyForm.workMinutes)}分` : `${formatNumber(monthlyForm.documentCount)}件`],
      ["売上単価", billingPriceText(workType, billing)],
      ["外注単価", `${workType ? unitPriceLabelFor(workType) : "1件あたり"}${formatNumber(resolvedOutsource.unitPrice)}円`],
      ["単価種別", resolvedOutsource.source === "worker" ? "担当者別単価" : "作業種別デフォルト単価"],
      ["売上金額", formatCurrency(revenue)],
      ["外注費", formatCurrency(outsourceCost)],
      ["粗利", formatCurrency(revenue - outsourceCost)],
      ["メモ", displayMemo(monthlyForm.memo)]
    ];
    if (planned.billedPriceSource === "override" && planned.billingOverrideReason) rows.splice(9, 0, ["今回限りの理由", planned.billingOverrideReason]);
    if (client?.billingScopeMemo) rows.push(["包括契約メモ（確認用）", client.billingScopeMemo]);
    return rows;
  }

  function sortingCompareFields(report: DailyReport) {
    const worker = data.workers.find((item) => item.id === report.workerId);
    const client = data.clients.find((item) => item.id === report.clientId);
    const nextData = { ...data, reports: [...data.reports.filter((item) => item.id !== report.id), report] };
    const allocation = sortingBillableForReport(nextData.reports.filter((item) => item.workMonth === report.workMonth), report);
    const manualPrice = data.sortingUnitPrices.find((price) => price.id === "manual") ?? { amount: 60 };
    const smartPrice = data.sortingUnitPrices.find((price) => price.id === "smart") ?? { amount: 40 };
    const workerOutsource = data.workerOutsourcePrices.find((price) => price.workerId === report.workerId) ?? { manualUnitPrice: 40, smartUnitPrice: 20 };
    const revenue = allocation.manualBillable * manualPrice.amount + allocation.smartBillable * smartPrice.amount;
    const outsourceCost = report.manualCount * workerOutsource.manualUnitPrice + report.smartImportCount * workerOutsource.smartUnitPrice;
    return {
      作業日: report.workDate,
      顧問先: client?.name ?? "未設定",
      担当者: worker ? `${worker.code} ${worker.name}` : "未設定",
      作業種別: "仕訳作業",
      数量: `${formatNumber(report.totalSortingCount)}件`,
      売上金額: formatCurrency(revenue),
      外注費: formatCurrency(outsourceCost),
      粗利: formatCurrency(revenue - outsourceCost),
      メモ: displayMemo(report.memo)
    };
  }

  function monthlyCompareFields(report: MonthlyWorkReport) {
    const worker = data.workers.find((item) => item.id === report.workerId);
    const client = data.clients.find((item) => item.id === report.clientId);
    const workType = data.workTypes.find((item) => item.id === report.workTypeId);
    const price = data.unitPrices.find((item) => item.workTypeId === report.workTypeId) ?? { amount: 0, outsourceAmount: 0 };
    const quantity = workType?.unit === "time" ? report.workMinutes : report.documentCount;
    const unitQuantity = workType ? unitQuantityFor(workType) : 1;
    const resolvedOutsource = resolveMonthlyOutsourceUnitPrice(data, report.workerId, report.workTypeId, price.outsourceAmount);
    const revenue = calculateMonthlyWorkAmount(report, data);
    const outsourceCost = outsourceByUnit(quantity, unitQuantity, resolvedOutsource.unitPrice);
    return {
      作業日: report.workDate,
      顧問先: client?.name ?? "未設定",
      担当者: worker ? `${worker.code} ${worker.name}` : "未設定",
      作業種別: workType?.name ?? "未設定",
      数量: workType?.unit === "time" ? `${formatNumber(report.workMinutes)}分` : `${formatNumber(report.documentCount)}件`,
      売上単価: billingPriceText(workType, effectiveBillingPrice(report, data)),
      売上金額: formatCurrency(revenue),
      外注費: formatCurrency(outsourceCost),
      粗利: formatCurrency(revenue - outsourceCost),
      メモ: displayMemo(report.memo)
    };
  }

  function buildBeforeAfterRows(before: Record<string, string>, after: Record<string, string>) {
    return Object.keys(after).map((label) => ({ label, before: before[label] ?? "-", after: after[label] }));
  }

  function sortingBeforeAfterRows() {
    if (!editingSorting) return undefined;
    const previous = previousTotalSortingCount ?? 0;
    const after: DailyReport = {
      ...editingSorting,
      workDate: sortingForm.workDate,
      workMonth: monthFromDate(sortingForm.workDate),
      workerId: sortingForm.workerId,
      clientId: sortingForm.clientId,
      manualCount: sortingForm.manualCount,
      smartImportCount: sortingForm.smartImportCount,
      totalSortingCount: sortingForm.totalSortingCount,
      memo: sortingForm.memo,
      fiscalYear: sortingForm.fiscalYear,
      previousTotalJournalCount: previous,
      currentTotalJournalCount: sortingForm.totalSortingCount
    };
    return buildBeforeAfterRows(sortingCompareFields(editingSorting), sortingCompareFields(after));
  }

  function monthlyBeforeAfterRows() {
    if (!editingMonthly) return undefined;
    const workType = data.workTypes.find((item) => item.id === monthlyForm.workTypeId);
    const after: MonthlyWorkReport = {
      ...editingMonthly,
      workDate: monthlyForm.workDate,
      workMonth: monthFromDate(monthlyForm.workDate),
      workerId: monthlyForm.workerId,
      clientId: monthlyForm.clientId,
      workTypeId: monthlyForm.workTypeId,
      documentCount: workType?.unit === "count" ? monthlyForm.documentCount : 0,
      workMinutes: workType?.unit === "time" ? monthlyForm.workMinutes : 0,
      memo: monthlyForm.memo
    };
    Object.assign(after, plannedMonthlyBilling(after, editingMonthly));
    return buildBeforeAfterRows(monthlyCompareFields(editingMonthly), monthlyCompareFields(after));
  }

  async function submitSorting(event: FormEvent) {
    event.preventDefault();
    if (isMonthClosed(data, monthFromDate(sortingForm.workDate))) return notify(CLOSED_MONTH_MESSAGE);
    if (!sortingForm.workerId || !sortingForm.clientId) return notify("担当者と顧問先を選択してください。");
    const countError = validateSortingCounts();
    if (countError) return notify(countError);
    setConfirmKind("sorting");
  }

  async function confirmSaveSorting() {
    try {
      const next = await upsertReport({ ...sortingForm, id: editingSorting?.id }, data);
      setData(next);
      refreshRecentBackups(next, editingSorting ? next.reports.find((report) => report.id === editingSorting.id) : latestByUpdatedAt(next.reports));
      setEditingSorting(null);
      setSortingForm(blankSorting(next));
      setSortingCountState(emptySortingCountState());
      setConfirmKind(null);
      notify("仕訳作業を保存しました。");
    } catch (error) {
      setConfirmKind(null);
      notify(errorMessage(error));
    }
  }

  async function submitMonthly(event: FormEvent) {
    event.preventDefault();
    if (isMonthClosed(data, monthFromDate(monthlyForm.workDate))) return notify(CLOSED_MONTH_MESSAGE);
    if (!monthlyForm.workerId || !monthlyForm.clientId) return notify("担当者と顧問先を選択してください。");
    const kind = monthlyForm.workTypeId;
    const workType = data.workTypes.find((item) => item.id === kind);
    if (!workType) return notify("作業種別を選択してください。");
    if (workType.unit === "count" && monthlyForm.documentCount <= 0) return notify("数量を入力してください。");
    if (workType.unit === "time" && monthlyForm.workMinutes <= 0) return notify("作業時間（分）を入力してください。");
    if (billingReady) {
      const override = monthlyOverrideValue();
      if (typeof override === "number" && (!Number.isInteger(override) || override < 0)) return notify("今回限りの単価は0円以上の整数で入力してください（自動で決める場合は空欄）。");
      try {
        planMonthlyBilling({ clientId: monthlyForm.clientId, workTypeId: kind, overrideUnitPrice: override, overrideReason }, editingMonthly ?? undefined, data);
      } catch (error) {
        return notify(errorMessage(error));
      }
    }
    setConfirmKind("monthly");
  }

  async function confirmSaveMonthly() {
    const kind = monthlyForm.workTypeId;
    const workType = data.workTypes.find((item) => item.id === kind);
    if (!workType) return notify("作業種別を選択してください。");
    try {
      const next = await upsertMonthlyWorkReport(
        {
          ...monthlyForm,
          workTypeId: kind,
          documentCount: workType.unit === "count" ? monthlyForm.documentCount : 0,
          workMinutes: workType.unit === "time" ? monthlyForm.workMinutes : 0,
          id: editingMonthly?.id,
          billingOverrideUnitPrice: billingReady ? monthlyOverrideValue() : undefined,
          billingOverrideReason: overrideReason
        },
        data
      );
      setOverridePriceText("");
      setOverrideReason("");
      setData(next);
      refreshRecentBackups(next, editingMonthly ? next.monthlyWorkReports.find((report) => report.id === editingMonthly.id) : latestByUpdatedAt(next.monthlyWorkReports));
      setEditingMonthly(null);
      setMonthlyForm(blankMonthly(next, kind));
      setConfirmKind(null);
      notify("作業を保存しました。");
    } catch (error) {
      setConfirmKind(null);
      notify(errorMessage(error));
    }
  }

  function editSorting(report: DailyReport) {
    if (isMonthClosed(data, report.workMonth)) return notify(CLOSED_MONTH_MESSAGE);
    setWorkKind("sorting");
    setEditingSorting(report);
    setSortingForm({ workDate: report.workDate, workerId: report.workerId, clientId: report.clientId, manualCount: report.manualCount, smartImportCount: report.smartImportCount, totalSortingCount: report.totalSortingCount, memo: report.memo, fiscalYear: report.fiscalYear });
    setSortingCountState(sortingCountStateFromValues(report));
    setMainTab("input");
  }

  function editMonthly(report: MonthlyWorkReport) {
    if (isMonthClosed(data, report.workMonth)) return notify(CLOSED_MONTH_MESSAGE);
    setWorkKind(report.workTypeId);
    setEditingMonthly(report);
    setMonthlyForm({ workDate: report.workDate, workerId: report.workerId, workTypeId: report.workTypeId, clientId: report.clientId, documentCount: report.documentCount, workMinutes: report.workMinutes, memo: report.memo });
    setOverridePriceText(report.billedPriceSource === "override" && typeof report.billedUnitPrice === "number" ? String(report.billedUnitPrice) : "");
    setOverrideReason(report.billedPriceSource === "override" ? report.billingOverrideReason ?? "" : "");
    setMainTab("input");
  }

  function removeSortingReport(id: string) {
    const report = data.reports.find((item) => item.id === id);
    if (report && isMonthClosed(data, report.workMonth)) return notify(CLOSED_MONTH_MESSAGE);
    setDeleteTarget({ kind: "sorting", id });
  }

  function removeMonthlyReport(id: string) {
    const report = data.monthlyWorkReports.find((item) => item.id === id);
    if (report && isMonthClosed(data, report.workMonth)) return notify(CLOSED_MONTH_MESSAGE);
    setDeleteTarget({ kind: "monthly", id });
  }

  async function confirmDeleteTarget() {
    if (!deleteTarget) return;
    try {
      if (deleteTarget.kind === "sorting") {
        setData(await deleteReport(deleteTarget.id, data));
        notify("仕訳作業を削除しました。");
      } else {
        setData(await deleteMonthlyWorkReport(deleteTarget.id, data));
        notify("作業を削除しました。");
      }
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      setDeleteTarget(null);
    }
  }

  function deleteTargetRows() {
    if (!deleteTarget) return [];
    if (deleteTarget.kind === "sorting") {
      const report = data.reports.find((item) => item.id === deleteTarget.id);
      if (!report) return [];
      const fields = sortingCompareFields(report);
      return Object.entries(fields).map(([label, value]) => [label, value]);
    }
    const report = data.monthlyWorkReports.find((item) => item.id === deleteTarget.id);
    if (!report) return [];
    const fields = monthlyCompareFields(report);
    return Object.entries(fields).map(([label, value]) => [label, value]);
  }

  async function executeMonthlyClosing() {
    try {
      const next = await closeMonth(
        month,
        data,
        {
          salesTotal: profitability.revenue,
          outsourceTotal: profitability.outsourceCost,
          grossProfit: profitability.grossProfit,
          reportCount: sortingSummary.reports.length + monthlySummary.reports.length
        },
        closingNote
      );
      setData(next);
      setClosingNote("");
      notify("月次確定しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function executeMonthlyReopen() {
    if (!reopenReason.trim()) return notify("解除理由を入力してください。");
    if (reopenConfirmText.trim() !== "確定解除") return notify("確認文言に「確定解除」と入力してください。");
    try {
      const next = await reopenMonth(month, reopenReason.trim(), data);
      setData(next);
      setReopenReason("");
      setReopenConfirmText("");
      notify("月次確定を解除しました。");
    } catch (error) {
      notify(`確定解除に失敗しました。${errorMessage(error)} Supabaseの更新権限またはmonthly_closingsテーブルを確認してください。`);
    }
  }

  async function submitWorker(event: FormEvent) {
    event.preventDefault();
    if (!workerForm.code?.trim()) return notify("担当者コードを入力してください。");
    if (!workerForm.name.trim()) return notify("担当者名を入力してください。");
    try {
      const next = await upsertWorker(workerForm, data);
      setData(next);
      setOutsourcePriceForms(Object.fromEntries(next.workerOutsourcePrices.map((price) => [price.workerId, price])));
      setWorkerForm({ name: "", code: nextMasterCode("W", next.workers.map((worker) => worker.code)), active: true });
      notify("担当者を保存しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function issueShareLink(workerId: string) {
    const next = await issueWorkerShareLink(workerId, data);
    setData(next);
    notify("共有リンクを発行しました。");
  }

  async function toggleShareLink(workerId: string, active: boolean) {
    const next = await toggleWorkerShareLink(workerId, active, data);
    setData(next);
    notify(active ? "共有リンクを有効にしました。" : "共有リンクを無効にしました。");
  }

  async function copyShareLink(token: string) {
    const url = `${window.location.origin}/worker/${token}`;
    await navigator.clipboard.writeText(url);
    notify("共有リンクをコピーしました。");
  }

  async function submitClient(event: FormEvent) {
    event.preventDefault();
    if (!clientForm.code?.trim()) return notify("顧問先コードを入力してください。");
    if (!clientForm.name.trim()) return notify("顧問先名を入力してください。");
    try {
      const next = await upsertClient(clientForm, data);
      setData(next);
      setClientForm({ name: "", code: "" });
      notify("顧問先を保存しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function deactivateClient(id: string) {
    const next = await deleteClient(id, data);
    setData(next);
    notify("顧問先を無効化しました。");
  }

  async function removeClientPermanently(id: string) {
    try {
      const next = await deleteClientPermanently(id, data);
      setData(next);
      notify("顧問先を削除しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function deactivateWorker(id: string) {
    const next = await deleteWorker(id, data);
    setData(next);
    notify("担当者を無効化しました。");
  }

  async function removeWorkerPermanently(id: string) {
    try {
      const next = await deleteWorkerPermanently(id, data);
      setData(next);
      setOutsourcePriceForms(Object.fromEntries(next.workerOutsourcePrices.map((price) => [price.workerId, price])));
      notify("担当者を削除しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function deactivateWorkType(id: string) {
    const next = await deleteWorkType(id, data);
    setData(next);
    notify("作業種別を無効化しました。");
  }

  async function removeWorkTypePermanently(id: string) {
    try {
      const next = await deleteWorkTypePermanently(id, data);
      setData(next);
      setPriceForms(Object.fromEntries(next.unitPrices.map((item) => [item.workTypeId, item])));
      notify("作業種別を削除しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function submitPrice(event: FormEvent, price: UnitPrice) {
    event.preventDefault();
    const next = await updateUnitPrice(price, data);
    setData(next);
    setPriceForms(Object.fromEntries(next.unitPrices.map((item) => [item.workTypeId, item])));
    notify("単価を保存しました。");
  }

  async function submitSortingPrice(event: FormEvent, price: SortingUnitPrice) {
    event.preventDefault();
    const next = await updateSortingUnitPrice(price, data);
    setData(next);
    setSortingPriceForms(Object.fromEntries(next.sortingUnitPrices.map((item) => [item.id, item])));
    notify("単価を保存しました。");
  }

  async function submitOutsourcePrice(event: FormEvent, price: WorkerOutsourcePrice) {
    event.preventDefault();
    const next = await updateWorkerOutsourcePrice(price, data);
    setData(next);
    setOutsourcePriceForms(Object.fromEntries(next.workerOutsourcePrices.map((item) => [item.workerId, item])));
    notify("外注単価を保存しました。");
  }

  async function submitWorkerWorkTypeOutsourcePrice(input: Partial<WorkerWorkTypeOutsourcePrice> & Pick<WorkerWorkTypeOutsourcePrice, "workerId" | "workTypeId" | "outsourceUnitPrice">) {
    try {
      const next = await upsertWorkerWorkTypeOutsourcePrice(input, data);
      setData(next);
      notify("担当者別の外注単価を保存しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function removeWorkerWorkTypeOutsourcePrice(id: string) {
    const next = await deleteWorkerWorkTypeOutsourcePrice(id, data);
    setData(next);
    notify("担当者別の外注単価を削除しました。");
  }

  async function submitWorkType(workType: Partial<WorkType> & Pick<WorkType, "name" | "unit">, price: Partial<UnitPrice>) {
    try {
      const next = await upsertWorkTypeWithPrice(workType, price, data);
      setData(next);
      setPriceForms(Object.fromEntries(next.unitPrices.map((item) => [item.workTypeId, item])));
      notify("作業種別を保存しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function submitPaymentSettings(event: FormEvent) {
    event.preventDefault();
    const next = await updatePaymentStatementSettings(paymentSettingsForm, data);
    setData(next);
    setPaymentSettingsForm(next.paymentStatementSettings);
    notify("支払明細書設定を保存しました。");
  }

  async function createSamples() {
    if (!window.confirm("サンプルデータを作成します。既存データは削除せず、不足しているサンプルだけ追加します。よろしいですか？")) return;
    const next = await createSampleData(data);
    setData(next);
    setSortingForm(blankSorting(next));
    setMonthlyForm(blankMonthly(next, workKind));
    setPriceForms(Object.fromEntries(next.unitPrices.map((price) => [price.workTypeId, price])));
    setSortingPriceForms(Object.fromEntries(next.sortingUnitPrices.map((price) => [price.id, price])));
    setOutsourcePriceForms(Object.fromEntries(next.workerOutsourcePrices.map((price) => [price.workerId, price])));
    notify("サンプルデータを作成しました。");
  }

  function printPaymentStatement(workerRow: WorkerOutsourceSummaryRow) {
    const settings = data.paymentStatementSettings;
    const issueDate = new Date().toLocaleDateString("ja-JP");
    const filename = `payment_statement_${fileSafeName(workerRow.workerName)}_${month}.pdf`;
    const detailRows = workerRow.details
      .map(
        (detail) => `
          <tr>
            <td>${safeText(detail.workDate)}</td>
            <td>${safeText(detail.clientName)}</td>
            <td>${safeText(detail.workKind)}</td>
            <td class="right">${safeText(detail.quantityLabel)}</td>
            <td class="right">${formatCurrency(detail.unitPrice)}</td>
            <td class="right">${formatCurrency(detail.amount)}</td>
            <td>${safeText(detail.memo)}</td>
          </tr>`
      )
      .join("");
    const html = `
      <!doctype html>
      <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <title>${filename}</title>
        <style>
          @page { size: A4 portrait; margin: 16mm; }
          body { font-family: "Yu Gothic", "Meiryo", sans-serif; color: #172033; line-height: 1.5; }
          h1 { text-align: center; font-size: 24px; margin: 0 0 18px; }
          .header { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 18px; font-size: 12px; }
          .box { border: 1px solid #cfd7e3; padding: 10px; border-radius: 4px; }
          table { width: 100%; border-collapse: collapse; font-size: 11px; }
          th { background: #f1f5f9; }
          th, td { border: 1px solid #cfd7e3; padding: 6px; vertical-align: top; }
          .right { text-align: right; }
          .summary { margin-top: 16px; width: 55%; margin-left: auto; }
          .footer { margin-top: 18px; font-size: 11px; color: #475569; }
          @media print { button { display: none; } }
        </style>
      </head>
      <body>
        <button onclick="window.print()">PDF縺ｨ縺励※菫晏ｭ・/ 蜊ｰ蛻ｷ</button>
        <h1>${safeText(settings.title || "謾ｯ謇墓・邏ｰ譖ｸ")}</h1>
        <div class="header">
          <div class="box">
            <div><strong>蟇ｾ雎｡譛・</strong> ${safeText(month)}</div>
            <div><strong>逋ｺ陦梧律:</strong> ${safeText(issueDate)}</div>
            <div><strong>謾ｯ謇募・蜷・</strong> ${safeText(workerRow.workerName)}</div>
            <div><strong>謾ｯ謇穂ｺ亥ｮ壽律:</strong> ${safeText(settings.paymentDueText)}</div>
          </div>
          <div class="box">
            <div><strong>逋ｺ陦瑚・錐:</strong> ${safeText(settings.issuerName)}</div>
            <div><strong>菴乗園:</strong> ${safeText(settings.issuerAddress)}</div>
            <div><strong>髮ｻ隧ｱ:</strong> ${safeText(settings.issuerPhone)}</div>
            <div><strong>繝｡繝ｼ繝ｫ:</strong> ${safeText(settings.issuerEmail)}</div>
            <div><strong>逋ｻ骭ｲ逡ｪ蜿ｷ遲・</strong> ${safeText(settings.registrationNumber)}</div>
          </div>
        </div>
        <table>
          <thead>
            <tr><th>菴懈･ｭ譌･</th><th>鬘ｧ蝠丞・</th><th>菴懈･ｭ蛹ｺ蛻・/th><th>謨ｰ驥・/th><th>蜊倅ｾ｡</th><th>驥鷹｡・/th><th>繝｡繝｢</th></tr>
          </thead>
          <tbody>${detailRows || `<tr><td colspan="7">譏守ｴｰ縺ｯ縺ゅｊ縺ｾ縺帙ｓ縲・/td></tr>`}</tbody>
        </table>
        <table class="summary">
          <tbody>
            <tr><th>謇句・蜉帛､匁ｳｨ雋ｻ</th><td class="right">${formatCurrency(workerRow.manualAmount)}</td></tr>
            <tr><th>繧ｹ繝槭・繝亥叙霎ｼ螟匁ｳｨ雋ｻ</th><td class="right">${formatCurrency(workerRow.smartImportAmount)}</td></tr>
            <tr><th>謠仙・譖ｸ鬘槫､匁ｳｨ雋ｻ</th><td class="right">${formatCurrency(workerRow.submittedDocumentsAmount)}</td></tr>
            <tr><th>縺昴・莉紋ｺ句漁讌ｭ蜍吝､匁ｳｨ雋ｻ</th><td class="right">${formatCurrency(workerRow.officeWorkAmount)}</td></tr>
            <tr><th>謾ｯ謇募粋險・/th><td class="right"><strong>${formatCurrency(workerRow.totalAmount)}</strong></td></tr>
          </tbody>
        </table>
        <div class="footer">
          <p><strong>謖ｯ霎ｼ謇区焚譁・</strong> ${safeText(settings.bankFeeText)}</p>
          <p><strong>蛯呵・</strong> ${safeText(settings.notes)}</p>
          <p>${safeText(settings.footerText)}</p>
        </div>
        <script>window.onload = () => setTimeout(() => window.print(), 300);</script>
      </body>
      </html>`;
    const win = window.open("", "_blank");
    if (!win) {
      notify("ポップアップがブロックされました。ブラウザ設定を確認してください。");
      return;
    }
    win.document.open();
    win.document.write(html);
    win.document.close();
    notify("支払明細PDFを出力しました。");
  }

  return (
    <main className="min-h-screen bg-surface">
      <header className="border-b border-line bg-white">
        <div className="mx-auto max-w-7xl px-4 py-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <p className="text-sm font-semibold text-brand">日報管理</p>
              <h1 className="text-2xl font-bold text-ink">仕訳作業・月次作業</h1>
            </div>
            <span className="w-fit rounded-full border border-line bg-slate-50 px-3 py-1 text-sm font-semibold text-slate-600">保存先: {mode === "supabase" ? "Supabase" : "ローカル"}</span>
          </div>
          <nav className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
            <MainButton active={mainTab === "input"} onClick={() => setMainTab("input")} label="作業入力" />
            <MainButton active={mainTab === "summary"} onClick={() => setMainTab("summary")} label="月次集計" />
            <MainButton active={mainTab === "closing"} onClick={() => setMainTab("closing")} label="月次確定" />
            <MainButton active={mainTab === "outsource"} onClick={() => setMainTab("outsource")} label="外注費支払" />
            <MainButton active={mainTab === "more"} onClick={() => setMainTab("more")} label="その他" />
          </nav>
        </div>
      </header>

      <div className="mx-auto max-w-7xl px-4 py-6">
        {message ? <div className="mb-4 rounded-md border border-blue-200 bg-blue-50 px-4 py-3 text-sm font-semibold text-blue-800">{message}</div> : null}
        {connectionWarning ? <div className="mb-4"><SupabaseConnectionProblemPanel detail={connectionWarning} /></div> : null}
        {!connectionWarning && mode === "supabase" && !billingReady ? <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">顧問先別単価の機能は、データベースの更新（1回だけ）を行うと使えるようになります。それまでは従来どおりの単価で動作します。</div> : null}

        {!connectionWarning && mainTab === "input" ? (
          <section className="panel p-5">
            <h2 className="text-xl font-bold">作業入力</h2>
            <div className="mt-4 grid gap-2 sm:grid-cols-3">
              <ChoiceButton active={workKind === "sorting"} onClick={() => switchWorkKind("sorting")} label="仕訳作業" />
              {data.workTypes.filter((workType) => workType.active).map((workType) => (
                <ChoiceButton key={workType.id} active={workKind === workType.id} onClick={() => switchWorkKind(workType.id)} label={workType.name} />
              ))}
            </div>
            {isMonthClosed(data, monthFromDate(workKind === "sorting" ? sortingForm.workDate : monthlyForm.workDate)) ? <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">{CLOSED_MONTH_MESSAGE}</div> : null}
            {workKind === "sorting" ? (
              <form className="mt-5 grid gap-4 lg:grid-cols-2" onSubmit={submitSorting}>
                <DateField value={sortingForm.workDate} onChange={changeSortingWorkDate} />
                <SelectField label="担当者" value={sortingForm.workerId} onChange={(value) => setSortingForm({ ...sortingForm, workerId: value })} options={data.workers.filter((item) => item.active).map((item) => ({ value: item.id, label: `${item.code} ${item.name}` }))} />
                <SelectField label="顧問先" value={sortingForm.clientId} onChange={changeSortingClient} options={data.clients.filter((item) => item.active).map((item) => ({ value: item.id, label: item.name }))} />
                <FiscalYearField value={sortingForm.fiscalYear} onChange={(value) => setSortingForm({ ...sortingForm, fiscalYear: value })} options={sortingFiscalYearChoices} />
                <Info label="決算月" value={`${sortingClosingMonth}月`} />
                <Info label="期首月" value={`${sortingFiscalStartMonth}月`} />
                <SortingCountField label="総仕訳数" value={sortingCountState.inputs.totalSortingCount} onChange={(value) => updateSortingCount("totalSortingCount", value)} auto={sortingCountState.autoField === "totalSortingCount"} help={<SortingCountSummary previousTotal={previousTotalSortingCount} currentTotal={sortingForm.totalSortingCount} />} />
                <SortingCountField label="手入力件数" value={sortingCountState.inputs.manualCount} onChange={(value) => updateSortingCount("manualCount", value)} auto={sortingCountState.autoField === "manualCount"} />
                <SortingCountField label="スマート取込件数" value={sortingCountState.inputs.smartImportCount} onChange={(value) => updateSortingCount("smartImportCount", value)} auto={sortingCountState.autoField === "smartImportCount"} />
                {sortingCountState.warning ? <div className="lg:col-span-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">{sortingCountState.warning}</div> : null}
                <MemoField value={sortingForm.memo} onChange={(value) => setSortingForm({ ...sortingForm, memo: value })} />
                <SubmitRow label={editingSorting ? "仕訳作業を更新" : "仕訳作業を保存"} />
              </form>
            ) : (
              <form className="mt-5 grid gap-4 lg:grid-cols-2" onSubmit={submitMonthly}>
                <DateField value={monthlyForm.workDate} onChange={(value) => setMonthlyForm({ ...monthlyForm, workDate: value })} />
                <SelectField label="担当者" value={monthlyForm.workerId} onChange={(value) => setMonthlyForm({ ...monthlyForm, workerId: value })} options={data.workers.filter((item) => item.active).map((item) => ({ value: item.id, label: `${item.code} ${item.name}` }))} />
                <SelectField label="顧問先" value={monthlyForm.clientId} onChange={(value) => setMonthlyForm({ ...monthlyForm, clientId: value })} options={data.clients.filter((item) => item.active).map((item) => ({ value: item.id, label: item.name }))} />
                {selectedWorkType?.unit === "time" ? <NumberField label="作業時間（分）" value={monthlyForm.workMinutes} onChange={(value) => setMonthlyForm({ ...monthlyForm, workMinutes: value })} /> : <NumberField label="数量" value={monthlyForm.documentCount} onChange={(value) => setMonthlyForm({ ...monthlyForm, documentCount: value })} />}
                <MemoField value={monthlyForm.memo} onChange={(value) => setMonthlyForm({ ...monthlyForm, memo: value })} />
                {billingReady ? <MonthlyBillingFields data={data} form={monthlyForm} editing={editingMonthly} plan={plannedMonthlyBilling(monthlyForm, editingMonthly ?? undefined)} overridePriceText={overridePriceText} setOverridePriceText={setOverridePriceText} overrideReason={overrideReason} setOverrideReason={setOverrideReason} /> : null}
                <SubmitRow label={editingMonthly ? "作業を更新" : "作業を保存"} />
              </form>
            )}
          </section>
        ) : null}

        {!connectionWarning && mainTab === "summary" ? (
          <section className="space-y-6">
            <MonthHeader title="月次集計" description="仕訳作業と月次作業の集計を確認します。" month={month} setMonth={setMonth} action={<div className="flex flex-wrap gap-2"><button className="button-secondary" onClick={() => exportCsv(() => downloadMonthlyCsv(month, sortingSummary.rows, sortingSummary.clientRows))}>仕訳月次集計CSV出力</button><button className="button-primary" onClick={() => exportCsv(() => downloadMonthlyWorkSummaryCsv(month, monthlySummary.rows))}>月次作業集計CSV出力</button></div>} />
            <SummaryCards sortingSummary={sortingSummary} monthlySummary={monthlySummary} />
            <ClientTotalTable rows={clientProfitability} />
            <SortingSummaryTable rows={sortingSummary.clientRows} />
            <MonthlySummaryTable rows={monthlySummary.rows} />
          </section>
        ) : null}

        {!connectionWarning && mainTab === "closing" ? (
          <MonthlyClosingPanel
            month={month}
            setMonth={setMonth}
            reportCount={sortingSummary.reports.length + monthlySummary.reports.length}
            revenue={profitability.revenue}
            outsourceCost={profitability.outsourceCost}
            grossProfit={profitability.grossProfit}
            closing={currentClosing}
            backup={closingBackup}
            backupValid={closingBackupValid}
            exportBackup={exportClosingBackup}
            closeMonth={executeMonthlyClosing}
            reopenMonth={executeMonthlyReopen}
            note={closingNote}
            setNote={setClosingNote}
            reopenReason={reopenReason}
            setReopenReason={setReopenReason}
            reopenConfirmText={reopenConfirmText}
            setReopenConfirmText={setReopenConfirmText}
            auditLogs={data.auditLogs}
          />
        ) : null}

        {!connectionWarning && mainTab === "outsource" ? (
          <section className="space-y-6">
            <MonthHeader title="外注費支払" description="対象月の担当者別支払額と明細を確認します。" month={month} setMonth={setMonth} action={<div className="flex flex-wrap gap-2"><button className="button-secondary" onClick={() => exportCsv(() => downloadOutsourcePaymentSummaryCsv(month, outsourceSummary.rows))}>外注費支払一覧CSV出力</button><button className="button-secondary" onClick={() => exportCsv(() => downloadOutsourcePaymentDetailCsv(month, outsourceSummary.rows))}>外注費支払明細CSV出力</button></div>} />
            <OutsourcePaymentTable rows={outsourceSummary.rows} selectedWorkerId={selectedOutsourceWorkerId} setSelectedWorkerId={setSelectedOutsourceWorkerId} onPrint={printPaymentStatement} />
          </section>
        ) : null}

        {!connectionWarning && mainTab === "more" ? (
          <section className="space-y-6">
            <div className="panel p-4">
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
                <ChoiceButton active={moreTab === "home"} onClick={() => setMoreTab("home")} label="ホーム" />
                <ChoiceButton active={moreTab === "list"} onClick={() => setMoreTab("list")} label="作業一覧" />
                <ChoiceButton active={moreTab === "billing"} onClick={() => setMoreTab("billing")} label="顧問先別請求・採算" />
                <ChoiceButton active={moreTab === "backup"} onClick={() => setMoreTab("backup")} label="バックアップ管理" />
                <ChoiceButton active={moreTab === "settings"} onClick={() => setMoreTab("settings")} label="設定" />
              </div>
            </div>
            {moreTab === "home" ? <HomePanel month={month} setMonth={setMonth} profitability={profitability} sortingSummary={sortingSummary} monthlySummary={monthlySummary} rows={allWork.slice(0, 8)} /> : null}
            {moreTab === "list" ? <WorkListPanel month={month} setMonth={setMonth} data={data} workers={workers} clients={clients} workTypes={workTypes} monthlySortingReports={monthlySortingReports} monthlySummary={monthlySummary} editSorting={editSorting} editMonthly={editMonthly} removeSorting={removeSortingReport} removeMonthly={removeMonthlyReport} exportCsv={exportCsv} /> : null}
            {moreTab === "billing" ? <BillingPanel month={month} setMonth={setMonth} rows={clientProfitability} exportCsv={() => exportCsv(() => downloadClientBillingCsv(month, clientProfitability))} /> : null}
            {moreTab === "backup" ? (
              <BackupSettingsPanel
                data={data}
                month={month}
                recentLocalBackups={recentLocalBackups}
                backupPreview={backupPreview}
                exportBackup={exportBackup}
                exportBackupCsv={exportBackupCsv}
                previewBackupFile={previewBackupFile}
              />
            ) : null}
            {moreTab === "settings" ? (
              <SettingsPanel
                settingsTab={settingsTab}
                billingReady={billingReady}
                setData={setData}
                notify={notify}
                setSettingsTab={setSettingsTab}
                data={data}
                clientForm={clientForm}
                setClientForm={setClientForm}
                submitClient={submitClient}
                deactivateClient={deactivateClient}
                deleteClient={removeClientPermanently}
                workerForm={workerForm}
                setWorkerForm={setWorkerForm}
                submitWorker={submitWorker}
                deactivateWorker={deactivateWorker}
                deleteWorker={removeWorkerPermanently}
                issueShareLink={issueShareLink}
                toggleShareLink={toggleShareLink}
                copyShareLink={copyShareLink}
                priceForms={priceForms}
                sortingPriceForms={sortingPriceForms}
                outsourcePriceForms={outsourcePriceForms}
                setPriceForms={setPriceForms}
                setSortingPriceForms={setSortingPriceForms}
                setOutsourcePriceForms={setOutsourcePriceForms}
                submitPrice={submitPrice}
                submitSortingPrice={submitSortingPrice}
                submitOutsourcePrice={submitOutsourcePrice}
                submitWorkerWorkTypeOutsourcePrice={submitWorkerWorkTypeOutsourcePrice}
                removeWorkerWorkTypeOutsourcePrice={removeWorkerWorkTypeOutsourcePrice}
                submitWorkType={submitWorkType}
                deactivateWorkType={deactivateWorkType}
                deleteWorkType={removeWorkTypePermanently}
                paymentSettingsForm={paymentSettingsForm}
                setPaymentSettingsForm={setPaymentSettingsForm}
                submitPaymentSettings={submitPaymentSettings}
                month={month}
                recentLocalBackups={recentLocalBackups}
                backupPreview={backupPreview}
                exportBackup={exportBackup}
                exportBackupCsv={exportBackupCsv}
                previewBackupFile={previewBackupFile}
              />
            ) : null}
          </section>
        ) : null}
      </div>
      {!connectionWarning && confirmKind ? (
        <ConfirmModal
          title={(confirmKind === "sorting" ? editingSorting : editingMonthly) ? "修正内容の確認" : "入力内容の確認"}
          description={(confirmKind === "sorting" ? editingSorting : editingMonthly) ? "修正前・修正後の内容を確認し、問題なければ更新してください。" : "内容を確認し、問題なければ保存してください。"}
          confirmLabel={(confirmKind === "sorting" ? editingSorting : editingMonthly) ? "この内容で更新" : "この内容で保存"}
          rows={confirmKind === "sorting" ? (editingSorting ? undefined : sortingPreviewRows()) : editingMonthly ? undefined : monthlyPreviewRows()}
          beforeAfterRows={confirmKind === "sorting" ? sortingBeforeAfterRows() : monthlyBeforeAfterRows()}
          onCancel={() => setConfirmKind(null)}
          onConfirm={confirmKind === "sorting" ? confirmSaveSorting : confirmSaveMonthly}
        />
      ) : null}
      {!connectionWarning && deleteTarget ? (
        <ConfirmModal
          title="削除の確認"
          description="この作業日報を削除します。よろしいですか？"
          cancelLabel="キャンセル"
          confirmLabel="削除する"
          rows={deleteTargetRows()}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={confirmDeleteTarget}
        />
      ) : null}
    </main>
  );
}

function MainButton({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return <button className={`rounded-md px-3 py-3 text-sm font-bold transition ${active ? "bg-ink text-white" : "border border-line bg-white text-slate-700 hover:bg-slate-50"}`} onClick={onClick}>{label}</button>;
}

function ChoiceButton({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return <button type="button" className={`rounded-md px-4 py-2 text-sm font-semibold ${active ? "bg-ink text-white" : "border border-line bg-white text-slate-700 hover:bg-slate-50"}`} onClick={onClick}>{label}</button>;
}

function Stat({ label, value, tone = "default" }: { label: string; value: string; tone?: "default" | "brand" | "accent" }) {
  const toneClass = tone === "brand" ? "text-brand" : tone === "accent" ? "text-accent" : "text-ink";
  return <div className="panel p-5"><div className="text-sm font-semibold text-slate-500">{label}</div><div className={`mt-2 text-3xl font-bold ${toneClass}`}>{value}</div></div>;
}

function Field({ label, children, className = "" }: { label: string; children: React.ReactNode; className?: string }) {
  return <label className={className}><span className="label mb-1 block">{label}</span>{children}</label>;
}

function DateField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <Field label="作業日"><input className="field" type="date" required value={value} onChange={(event) => onChange(event.target.value)} /><span className="mt-1 block text-xs text-slate-500">作業月: {monthFromDate(value)}</span></Field>;
}

function NumberField({ label, value, onChange, help }: { label: string; value: number; onChange: (value: number) => void; help?: string }) {
  return <Field label={label}><input className="field" type="number" min="0" value={value} onChange={(event) => onChange(Number(event.target.value))} />{help ? <span className="mt-1 block text-xs text-slate-500">{help}</span> : null}</Field>;
}

function SortingCountField({ label, value, onChange, auto, help }: { label: string; value: string; onChange: (value: string) => void; auto: boolean; help?: React.ReactNode }) {
  return (
    <Field label={label}>
      <input className={`field ${auto ? "border-blue-300 bg-blue-50" : ""}`} type="number" min="0" value={value} onChange={(event) => onChange(event.target.value)} />
      {auto && value !== "" ? <span className="mt-1 block text-xs font-semibold text-blue-700">{formatNumber(Number(value))}件（自動計算）</span> : null}
      {help ? <span className="mt-1 block text-xs text-slate-500">{help}</span> : null}
    </Field>
  );
}

function SortingCountSummary({ previousTotal, currentTotal }: { previousTotal?: number; currentTotal: number }) {
  if (previousTotal === undefined) {
    return <>前回総仕訳数：0件（初回） ／ 今回作業件数：{formatNumber(currentTotal)}件</>;
  }
  const workCount = currentTotal - previousTotal;
  return <>前回総仕訳数：{formatNumber(previousTotal)}件 ／ 今回作業件数：{formatNumber(workCount)}件</>;
}

function TextField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <Field label={label}><input className="field" value={value} onChange={(event) => onChange(event.target.value)} /></Field>;
}

function SelectField({ label, value, onChange, options }: { label: string; value: string; onChange: (value: string) => void; options: { value: string; label: string }[] }) {
  return <Field label={label}><select className="field" required value={value} onChange={(event) => onChange(event.target.value)}><option value="">選択してください</option>{options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></Field>;
}

function FiscalYearField({ value, onChange, options }: { value: number; onChange: (value: number) => void; options: { value: number; label: string }[] }) {
  return <Field label="対象年度"><select className="field" value={value} onChange={(event) => onChange(Number(event.target.value))}>{options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></Field>;
}

function MemoField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <Field label="メモ" className="lg:col-span-2"><textarea className="field min-h-28" value={value} onChange={(event) => onChange(event.target.value)} /></Field>;
}

function SubmitRow({ label }: { label: string }) {
  return <div className="lg:col-span-2"><button className="button-primary" type="submit">{label}</button></div>;
}

function ConfirmModal({
  title = "入力内容の確認",
  description = "内容を確認し、問題なければ保存してください。",
  rows,
  beforeAfterRows,
  cancelLabel = "修正する",
  confirmLabel = "この内容で保存",
  onCancel,
  onConfirm
}: {
  title?: string;
  description?: string;
  rows?: string[][];
  beforeAfterRows?: { label: string; before: string; after: string }[];
  cancelLabel?: string;
  confirmLabel?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4 py-6">
      <section className="max-h-[90vh] w-full max-w-2xl overflow-hidden rounded-lg bg-white shadow-soft">
        <div className="border-b border-line px-5 py-4">
          <h2 className="text-xl font-bold">{title}</h2>
          <p className="mt-1 text-sm text-slate-500">{description}</p>
        </div>
        <div className="max-h-[62vh] overflow-y-auto p-5">
          {beforeAfterRows ? (
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-line">
                  <th className="w-32 bg-slate-50 px-3 py-2 text-left font-bold text-slate-600">項目</th>
                  <th className="bg-slate-50 px-3 py-2 text-left font-bold text-slate-600">修正前</th>
                  <th className="bg-slate-50 px-3 py-2 text-left font-bold text-slate-600">修正後</th>
                </tr>
              </thead>
              <tbody>
                {beforeAfterRows.map((row) => (
                  <tr key={row.label} className="border-b border-line last:border-b-0">
                    <th className="bg-slate-50 px-3 py-3 text-left font-bold text-slate-600">{row.label}</th>
                    <td className="px-3 py-3 text-slate-500">{row.before}</td>
                    <td className={`px-3 py-3 font-semibold ${row.before !== row.after ? "text-rose-600" : "text-ink"}`}>{row.after}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="w-full border-collapse text-sm">
              <tbody>
                {(rows ?? []).map(([label, value]) => (
                  <tr key={label} className="border-b border-line last:border-b-0">
                    <th className="w-40 bg-slate-50 px-3 py-3 text-left font-bold text-slate-600">{label}</th>
                    <td className="px-3 py-3 font-semibold text-ink">{value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="flex flex-col-reverse gap-2 border-t border-line px-5 py-4 sm:flex-row sm:justify-end">
          <button className="button-secondary" type="button" onClick={onCancel}>{cancelLabel}</button>
          <button className="button-primary" type="button" onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </section>
    </div>
  );
}

function MonthHeader({ title, description, month, setMonth, action }: { title: string; description: string; month: string; setMonth: (month: string) => void; action?: React.ReactNode }) {
  return <div className="panel p-5"><div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between"><div><h2 className="text-xl font-bold">{title}</h2><p className="text-sm text-slate-500">{description}</p></div><div className="flex flex-col gap-2 sm:flex-row sm:items-end"><Field label="対象月"><input className="field" type="month" value={month} onChange={(event) => setMonth(event.target.value)} /></Field>{action}</div></div></div>;
}

function PanelTitle({ title, description }: { title: string; description?: string }) {
  return <div className="border-b border-line px-5 py-4"><h2 className="text-xl font-bold">{title}</h2>{description ? <p className="text-sm text-slate-500">{description}</p> : null}</div>;
}

function Info({ label, value }: { label: string; value: string }) {
  return <div className="rounded-md border border-line bg-slate-50 px-3 py-2"><div className="text-xs font-semibold text-slate-500">{label}</div><div className="mt-1 font-bold">{value}</div></div>;
}

function reportSourceLabel(source: "admin" | "worker_link", sourceWorkerId: string, workers: Map<string, string>) {
  if (source === "worker_link") return `外注者リンク入力（${workers.get(sourceWorkerId) ?? "担当者不明"}）`;
  return "管理者入力";
}

function Empty({ text }: { text: string }) {
  return <div className="panel p-6 text-sm text-slate-500">{text}</div>;
}

function MonthlyClosingPanel({
  month,
  setMonth,
  reportCount,
  revenue,
  outsourceCost,
  grossProfit,
  closing,
  backup,
  backupValid,
  exportBackup,
  closeMonth,
  reopenMonth,
  note,
  setNote,
  reopenReason,
  setReopenReason,
  reopenConfirmText,
  setReopenConfirmText,
  auditLogs
}: {
  month: string;
  setMonth: (month: string) => void;
  reportCount: number;
  revenue: number;
  outsourceCost: number;
  grossProfit: number;
  closing?: MonthlyClosing;
  backup?: BackupRecord;
  backupValid: boolean;
  exportBackup: () => void;
  closeMonth: () => void;
  reopenMonth: () => void;
  note: string;
  setNote: (value: string) => void;
  reopenReason: string;
  setReopenReason: (value: string) => void;
  reopenConfirmText: string;
  setReopenConfirmText: (value: string) => void;
  auditLogs: AuditLog[];
}) {
  const isClosed = Boolean(closing?.isClosed);
  const monthLogs = auditLogs.filter((log) => log.targetMonth === month).slice(0, 20);
  return (
    <section className="space-y-6">
      <MonthHeader title="月次確定" description="請求・外注費支払が終わった月の作業データをロックします。" month={month} setMonth={setMonth} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="作業件数" value={`${formatNumber(reportCount)}件`} />
        <Stat label="売上合計" value={formatCurrency(revenue)} tone="brand" />
        <Stat label="外注費合計" value={formatCurrency(outsourceCost)} />
        <Stat label="粗利" value={formatCurrency(grossProfit)} tone="accent" />
      </div>
      <section className="panel p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <h2 className="text-xl font-bold">バックアップ状況</h2>
            <p className="mt-1 text-sm text-slate-500">月次確定前に全データJSONバックアップが必要です。</p>
          </div>
          <button className="button-primary" type="button" onClick={exportBackup}>全データをバックアップ</button>
        </div>
        <div className="mt-4 grid gap-3 md:grid-cols-3">
          <Info label="バックアップ状態" value={backupValid ? "実行済み" : "未実行"} />
          <Info label="最終バックアップ日時" value={backup ? new Date(backup.backupDatetime).toLocaleString("ja-JP") : "なし"} />
          <Info label="ファイル名" value={backup?.fileName ?? "なし"} />
        </div>
        {!backupValid ? <p className="mt-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">月次確定前に全データJSONバックアップが必要です。先にバックアップを実行してください。</p> : null}
      </section>
      <section className="panel p-5">
        <h2 className="text-xl font-bold">確定操作</h2>
        <div className="mt-4 grid gap-3 md:grid-cols-3">
          <Info label="対象月" value={month} />
          <Info label="確定状態" value={isClosed ? "確定済み" : "未確定"} />
          <Info label="確定日時" value={closing?.closedAt ? new Date(closing.closedAt).toLocaleString("ja-JP") : "なし"} />
        </div>
        {!isClosed ? (
          <div className="mt-4 space-y-3">
            <MemoField value={note} onChange={setNote} />
            <button className="button-primary" type="button" disabled={!backupValid} onClick={closeMonth}>月次確定する</button>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <p className="rounded-md border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold text-slate-700">この月は月次確定済みです。追加・編集・削除はできません。</p>
            <TextField label="解除理由" value={reopenReason} onChange={setReopenReason} />
            <TextField label="確認文言（確定解除）" value={reopenConfirmText} onChange={setReopenConfirmText} />
            <button className="button-danger" type="button" onClick={reopenMonth}>月次確定を解除</button>
          </div>
        )}
      </section>
      <section className="panel overflow-hidden">
        <PanelTitle title="確定履歴・操作履歴" description="月次確定、確定解除、バックアップ、ブロック操作を表示します。" />
        {!monthLogs.length ? <Empty text="この月の履歴はありません。" /> : <div className="overflow-x-auto"><table className="w-full min-w-[760px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">日時</th><th className="px-4 py-3">操作</th><th className="px-4 py-3">内容</th><th className="px-4 py-3">実行者</th></tr></thead><tbody>{monthLogs.map((log) => <tr key={log.id}><td className="table-cell font-semibold">{new Date(log.createdAt).toLocaleString("ja-JP")}</td><td className="table-cell">{log.actionType}</td><td className="table-cell">{log.message}</td><td className="table-cell">{log.createdBy}</td></tr>)}</tbody></table></div>}
      </section>
    </section>
  );
}

// The remaining presentation helpers are compact table components.
function HomePanel({ month, setMonth, profitability, sortingSummary, monthlySummary, rows }: { month: string; setMonth: (month: string) => void; profitability: { revenue: number; outsourceCost: number; grossProfit: number; grossProfitRate: number }; sortingSummary: ReturnType<typeof buildMonthlySummary>; monthlySummary: ReturnType<typeof buildMonthlyWorkSummary>; rows: { id: string; date: string; kind: string; client: string; worker: string; memo: string }[] }) {
  return <section className="space-y-6"><MonthHeader title="ホーム" description="当月の概要を表示します。" month={month} setMonth={setMonth} /><div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4"><Stat label="当月売上" value={formatCurrency(profitability.revenue)} tone="brand" /><Stat label="当月外注費" value={formatCurrency(profitability.outsourceCost)} /><Stat label="当月粗利" value={formatCurrency(profitability.grossProfit)} tone="accent" /><Stat label="当月粗利率" value={formatPercent(profitability.grossProfitRate)} tone="brand" /><Stat label="仕訳日報件数" value={`${formatNumber(sortingSummary.reports.length)}件`} /><Stat label="月次作業日報件数" value={`${formatNumber(monthlySummary.reports.length)}件`} /></div><section className="panel overflow-hidden"><PanelTitle title="最近の作業" /><SimpleWorkTable rows={rows} /></section></section>;
}

function SimpleWorkTable({ rows }: { rows: { id: string; date: string; kind: string; client: string; worker: string; memo: string }[] }) {
  if (!rows.length) return <Empty text="最近の作業はありません。" />;
  return <div className="overflow-x-auto"><table className="w-full min-w-[720px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">作業日</th><th className="px-4 py-3">区分</th><th className="px-4 py-3">顧問先</th><th className="px-4 py-3">担当者</th><th className="px-4 py-3">メモ</th></tr></thead><tbody>{rows.map((row) => <tr key={`${row.kind}-${row.id}`}><td className="table-cell font-semibold">{row.date}</td><td className="table-cell">{row.kind}</td><td className="table-cell">{row.client}</td><td className="table-cell">{row.worker}</td><td className="table-cell">{row.memo}</td></tr>)}</tbody></table></div>;
}
function WorkListPanel(props: { month: string; setMonth: (month: string) => void; data: AppData; workers: Map<string, string>; clients: Map<string, string>; workTypes: Map<string, WorkType>; monthlySortingReports: DailyReport[]; monthlySummary: ReturnType<typeof buildMonthlyWorkSummary>; editSorting: (report: DailyReport) => void; editMonthly: (report: MonthlyWorkReport) => void; removeSorting: (id: string) => void; removeMonthly: (id: string) => void; exportCsv: (action: () => void) => void }) {
  return <section className="space-y-6"><MonthHeader title="作業一覧" description="仕訳作業と月次作業を確認できます。" month={props.month} setMonth={props.setMonth} action={<div className="flex flex-wrap gap-2"><button className="button-secondary" onClick={() => props.exportCsv(() => downloadSortingDailyReportCsv(props.month, props.monthlySortingReports, props.data))}>仕訳日報CSV出力</button><button className="button-secondary" onClick={() => props.exportCsv(() => downloadMonthlyWorkReportCsv(props.month, props.monthlySummary.reports, props.data))}>月次作業日報CSV出力</button></div>} /><section className="panel overflow-hidden"><PanelTitle title="仕訳作業" description={`全${formatNumber(props.data.reports.length)}件（新しい順）。表の中をスクロールすると続きが表示されます。`} /><ReportTable reports={props.data.reports} data={props.data} workers={props.workers} clients={props.clients} onEdit={props.editSorting} onDelete={props.removeSorting} /></section><section className="panel overflow-hidden"><PanelTitle title="月次作業" description={`全${formatNumber(props.data.monthlyWorkReports.length)}件（新しい順）。表の中をスクロールすると続きが表示されます。`} /><MonthlyWorkTable reports={props.data.monthlyWorkReports} data={props.data} workers={props.workers} clients={props.clients} workTypes={props.workTypes} onEdit={props.editMonthly} onDelete={props.removeMonthly} /></section></section>;
}

function ReportTable({ reports, data, workers, clients, onEdit, onDelete }: { reports: DailyReport[]; data: AppData; workers: Map<string, string>; clients: Map<string, string>; onEdit: (report: DailyReport) => void; onDelete: (id: string) => void }) {
  if (!reports.length) return <Empty text="仕訳作業はありません。" />;
  return <div className="table-scroll"><table className="w-full min-w-[1180px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">作業日</th><th className="px-4 py-3">対象年度</th><th className="px-4 py-3">担当者</th><th className="px-4 py-3">顧問先</th><th className="px-4 py-3 text-right">手入力</th><th className="px-4 py-3 text-right">スマート取込</th><th className="px-4 py-3 text-right">総仕訳数</th><th className="px-4 py-3 text-right">作業件数</th><th className="px-4 py-3">登録元</th><th className="px-4 py-3 text-right">操作</th></tr></thead><tbody>{reports.map((report) => { const closed = isMonthClosed(data, report.workMonth); return <tr key={report.id}><td className="table-cell font-semibold">{report.workDate}{closed ? <span className="ml-2 rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">確定済み</span> : null}</td><td className="table-cell">{report.fiscalYearLabel}</td><td className="table-cell">{workers.get(report.workerId) ?? "未設定"}</td><td className="table-cell">{clients.get(report.clientId) ?? "未設定"}</td><td className="table-cell text-right">{formatNumber(report.manualCount)}</td><td className="table-cell text-right">{formatNumber(report.smartImportCount)}</td><td className="table-cell text-right">{formatNumber(report.totalSortingCount)}</td><td className="table-cell text-right">{formatNumber(calculateAutoWorkCount(data.reports, report))}</td><td className="table-cell">{reportSourceLabel(report.source, report.sourceWorkerId, workers)}</td><td className="table-cell text-right"><button className="button-secondary mr-2 disabled:opacity-50" disabled={closed} onClick={() => onEdit(report)}>編集</button><button className="button-danger disabled:opacity-50" disabled={closed} onClick={() => onDelete(report.id)}>削除</button></td></tr>; })}</tbody></table></div>;
}

function MonthlyWorkTable({ reports, data, workers, clients, workTypes, onEdit, onDelete }: { reports: MonthlyWorkReport[]; data: AppData; workers: Map<string, string>; clients: Map<string, string>; workTypes: Map<string, WorkType>; onEdit: (report: MonthlyWorkReport) => void; onDelete: (id: string) => void }) {
  if (!reports.length) return <Empty text="月次作業はありません。" />;
  return <div className="table-scroll"><table className="w-full min-w-[1020px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">作業日</th><th className="px-4 py-3">担当者</th><th className="px-4 py-3">顧問先</th><th className="px-4 py-3">作業区分</th><th className="px-4 py-3 text-right">数量</th><th className="px-4 py-3">登録元</th><th className="px-4 py-3 text-right">操作</th></tr></thead><tbody>{reports.map((report) => { const workType = workTypes.get(report.workTypeId); const closed = isMonthClosed(data, report.workMonth); return <tr key={report.id}><td className="table-cell font-semibold">{report.workDate}{closed ? <span className="ml-2 rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">確定済み</span> : null}</td><td className="table-cell">{workers.get(report.workerId) ?? "未設定"}</td><td className="table-cell">{clients.get(report.clientId) ?? "未設定"}</td><td className="table-cell">{workType?.name ?? "未設定"}</td><td className="table-cell text-right">{workType?.unit === "time" ? formatMinutes(report.workMinutes) : `${formatNumber(report.documentCount)}件`}</td><td className="table-cell">{reportSourceLabel(report.source, report.sourceWorkerId, workers)}</td><td className="table-cell text-right"><button className="button-secondary mr-2 disabled:opacity-50" disabled={closed} onClick={() => onEdit(report)}>編集</button><button className="button-danger disabled:opacity-50" disabled={closed} onClick={() => onDelete(report.id)}>削除</button></td></tr>; })}</tbody></table></div>;
}
function SummaryCards({ sortingSummary, monthlySummary }: { sortingSummary: ReturnType<typeof buildMonthlySummary>; monthlySummary: ReturnType<typeof buildMonthlyWorkSummary> }) {
  const sortingRevenue = sortingSummary.clientRows.reduce((sum, row) => sum + row.sortingRevenue, 0);
  const sortingCost = sortingSummary.clientRows.reduce((sum, row) => sum + row.sortingOutsourceCost, 0);
  return <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4"><Stat label="仕訳売上" value={formatCurrency(sortingRevenue)} /><Stat label="仕訳外注費" value={formatCurrency(sortingCost)} /><Stat label="月次作業売上" value={formatCurrency(monthlySummary.totals.revenue)} /><Stat label="月次作業外注費" value={formatCurrency(monthlySummary.totals.outsourceCost)} /></div>;
}

// 顧問先ごとに仕訳作業と月次作業を合算した一覧（顧問先別請求・採算と同じ集計値）。
function ClientTotalTable({ rows }: { rows: ReturnType<typeof buildClientProfitability> }) {
  if (!rows.length) return <Empty text="顧問先別の集計がありません。" />;
  const total = rows.reduce(
    (sum, row) => ({
      sortingRevenue: sum.sortingRevenue + row.sortingRevenue,
      monthlyWorkRevenue: sum.monthlyWorkRevenue + row.monthlyWorkRevenue,
      totalRevenue: sum.totalRevenue + row.totalRevenue,
      totalOutsourceCost: sum.totalOutsourceCost + row.totalOutsourceCost,
      grossProfit: sum.grossProfit + row.grossProfit
    }),
    { sortingRevenue: 0, monthlyWorkRevenue: 0, totalRevenue: 0, totalOutsourceCost: 0, grossProfit: 0 }
  );
  const lines = [
    ...rows.map((row) => ({ ...row, key: row.clientId, label: row.clientName })),
    { ...total, key: "total", label: "合計", grossProfitRate: total.totalRevenue ? (total.grossProfit / total.totalRevenue) * 100 : 0 }
  ];
  return (
    <section className="panel overflow-hidden">
      <PanelTitle title="顧問先別集計" description="仕訳作業と月次作業を顧問先ごとに合計します。" />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[880px] border-collapse">
          <thead className="table-head"><tr><th className="px-4 py-3">顧問先</th><th className="px-4 py-3 text-right">仕訳売上</th><th className="px-4 py-3 text-right">月次作業売上</th><th className="px-4 py-3 text-right">売上合計</th><th className="px-4 py-3 text-right">外注費</th><th className="px-4 py-3 text-right">粗利</th><th className="px-4 py-3 text-right">粗利率</th></tr></thead>
          <tbody>
            {lines.map((row) => (
              <tr key={row.key} className={row.key === "total" ? "bg-slate-50 font-bold" : ""}>
                <td className="table-cell font-semibold">{row.label}</td>
                <td className="table-cell text-right">{formatCurrency(row.sortingRevenue)}</td>
                <td className="table-cell text-right">{formatCurrency(row.monthlyWorkRevenue)}</td>
                <td className="table-cell text-right font-bold">{formatCurrency(row.totalRevenue)}</td>
                <td className="table-cell text-right">{formatCurrency(row.totalOutsourceCost)}</td>
                <td className="table-cell text-right font-bold text-brand">{formatCurrency(row.grossProfit)}</td>
                <td className="table-cell text-right">{formatPercent(row.grossProfitRate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SortingSummaryTable({ rows }: { rows: ReturnType<typeof buildMonthlySummary>["clientRows"] }) {
  if (!rows.length) return <Empty text="仕訳集計がありません。" />;
  return <section className="panel overflow-hidden"><PanelTitle title="仕訳日報集計" /><div className="overflow-x-auto"><table className="w-full min-w-[1220px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">顧問先</th><th className="px-4 py-3">対象年度</th><th className="px-4 py-3 text-right">手入力実件数</th><th className="px-4 py-3 text-right">手入力控除</th><th className="px-4 py-3 text-right">手入力請求対象</th><th className="px-4 py-3 text-right">スマート取込</th><th className="px-4 py-3 text-right">スマート取込控除</th><th className="px-4 py-3 text-right">スマート取込請求対象</th><th className="px-4 py-3 text-right">売上</th><th className="px-4 py-3 text-right">外注費</th><th className="px-4 py-3 text-right">粗利</th></tr></thead><tbody>{rows.map((row) => <tr key={row.clientId}><td className="table-cell font-semibold">{row.clientName}</td><td className="table-cell">{row.fiscalYearLabels}</td><td className="table-cell text-right">{formatNumber(row.manualCount)}</td><td className="table-cell text-right">{formatNumber(row.manualFreeAppliedCount)}</td><td className="table-cell text-right">{formatNumber(row.manualBillableCount)}</td><td className="table-cell text-right">{formatNumber(row.smartImportCount)}</td><td className="table-cell text-right">{formatNumber(row.smartFreeAppliedCount)}</td><td className="table-cell text-right">{formatNumber(row.smartBillableCount)}</td><td className="table-cell text-right">{formatCurrency(row.sortingRevenue)}</td><td className="table-cell text-right">{formatCurrency(row.sortingOutsourceCost)}</td><td className="table-cell text-right font-bold text-brand">{formatCurrency(row.sortingRevenue - row.sortingOutsourceCost)}</td></tr>)}</tbody></table></div></section>;
}

function MonthlySummaryTable({ rows }: { rows: ReturnType<typeof buildMonthlyWorkSummary>["rows"] }) {
  if (!rows.length) return <Empty text="月次作業集計がありません。" />;
  return <section className="panel overflow-hidden"><PanelTitle title="月次作業集計" /><div className="overflow-x-auto"><table className="w-full min-w-[880px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">顧問先</th><th className="px-4 py-3">作業区分</th><th className="px-4 py-3 text-right">数量</th><th className="px-4 py-3 text-right">売上単価</th><th className="px-4 py-3 text-right">売上</th><th className="px-4 py-3 text-right">外注費</th><th className="px-4 py-3 text-right">粗利</th></tr></thead><tbody>{rows.map((row) => <tr key={row.key}><td className="table-cell font-semibold">{row.clientName}</td><td className="table-cell">{row.workTypeName}</td><td className="table-cell text-right">{row.unit === "count" ? `${formatNumber(row.documentCount)}件` : formatMinutes(row.workMinutes)}</td><td className="table-cell text-right">{row.unitLabel}{formatNumber(row.revenueUnitPrice)}円<span className="block text-xs text-slate-500">{billingSourceLabel(row.priceSource)}</span></td><td className="table-cell text-right">{formatCurrency(row.revenue)}</td><td className="table-cell text-right">{formatCurrency(row.outsourceCost)}</td><td className="table-cell text-right font-bold text-brand">{formatCurrency(row.grossProfit)}</td></tr>)}</tbody></table></div></section>;
}

function BillingPanel({ month, setMonth, rows, exportCsv }: { month: string; setMonth: (month: string) => void; rows: ReturnType<typeof buildClientProfitability>; exportCsv: () => void }) {
  return <section className="space-y-6"><MonthHeader title="顧問先別請求・採算" description="売上、外注費、粗利、粗利率を顧問先別に確認します。" month={month} setMonth={setMonth} action={<button className="button-primary" onClick={exportCsv}>顧問先別請求・採算CSV出力</button>} /><BillingTable rows={rows} /></section>;
}

function BillingTable({ rows }: { rows: ReturnType<typeof buildClientProfitability> }) {
  if (!rows.length) return <Empty text="請求・採算データがありません。" />;
  return <div className="space-y-4">{rows.map((row) => <section key={row.clientId} className="panel overflow-hidden"><PanelTitle title={row.clientName} description={`粗利: ${formatCurrency(row.grossProfit)} / 粗利率: ${formatPercent(row.grossProfitRate)}`} /><div className="overflow-x-auto"><table className="w-full min-w-[960px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">顧問先</th><th className="px-4 py-3 text-right">仕訳日報売上</th><th className="px-4 py-3 text-right">月次作業売上</th><th className="px-4 py-3 text-right">売上合計</th><th className="px-4 py-3 text-right">外注費合計</th><th className="px-4 py-3 text-right">粗利</th><th className="px-4 py-3 text-right">粗利率</th></tr></thead><tbody><tr><td className="table-cell font-semibold">{row.clientName}</td><td className="table-cell text-right">{formatCurrency(row.sortingRevenue)}</td><td className="table-cell text-right">{formatCurrency(row.monthlyWorkRevenue)}</td><td className="table-cell text-right font-bold text-brand">{formatCurrency(row.totalRevenue)}</td><td className="table-cell text-right">{formatCurrency(row.totalOutsourceCost)}</td><td className="table-cell text-right font-bold text-brand">{formatCurrency(row.grossProfit)}</td><td className="table-cell text-right">{formatPercent(row.grossProfitRate)}</td></tr></tbody></table></div><div className="border-t border-line p-5"><h3 className="font-bold">仕訳作業外注費内訳</h3><div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4"><Info label="手入力外注費" value={formatCurrency(row.manualOutsourceCost)} /><Info label="スマート取込外注費" value={formatCurrency(row.smartOutsourceCost)} /></div></div><div className="border-t border-line p-5"><h3 className="font-bold">作業種別別内訳（月次作業）</h3>{row.workTypeBreakdown.length ? <div className="mt-3 overflow-x-auto"><table className="w-full min-w-[680px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">作業種別</th><th className="px-4 py-3 text-right">数量</th><th className="px-4 py-3 text-right">売上</th><th className="px-4 py-3 text-right">外注費</th><th className="px-4 py-3 text-right">粗利</th></tr></thead><tbody>{row.workTypeBreakdown.map((item) => <tr key={item.key}><td className="table-cell font-semibold">{item.workTypeName}<span className="block text-xs font-normal text-slate-500">{item.unitLabel}{formatNumber(item.revenueUnitPrice)}円・{billingSourceLabel(item.priceSource)}</span></td><td className="table-cell text-right">{item.unit === "count" ? `${formatNumber(item.documentCount)}件` : formatMinutes(item.workMinutes)}</td><td className="table-cell text-right">{formatCurrency(item.revenue)}</td><td className="table-cell text-right">{formatCurrency(item.outsourceCost)}</td><td className="table-cell text-right font-bold text-brand">{formatCurrency(item.grossProfit)}</td></tr>)}</tbody></table></div> : <p className="mt-2 text-sm text-slate-500">この月の月次作業はありません。</p>}</div>{row.sortingDetail ? <SortingDetail row={row.sortingDetail} /> : null}</section>)}</div>;
}

function SortingDetail({ row }: { row: ReturnType<typeof buildMonthlySummary>["clientRows"][number] }) {
  return <div className="border-t border-line p-5"><h3 className="font-bold">仕訳日報内訳</h3><div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4"><Info label="対象年度" value={row.fiscalYearLabels || "なし"} /><Info label="手入力実件数" value={`${formatNumber(row.manualCount)}件`} /><Info label="手入力請求対象件数" value={`${formatNumber(row.manualBillableCount)}件`} /><Info label="無料枠" value={`${formatNumber(FREE_MANUAL_ALLOWANCE)}件`} /><Info label="手入力控除件数" value={`${formatNumber(row.manualFreeAppliedCount)}件`} /><Info label="手入力売上単価" value={`1件あたり${formatNumber(row.manualRevenueUnitPrice)}円`} /><Info label="手入力売上" value={formatCurrency(row.manualRevenue)} /><Info label="手入力外注単価" value={`1件あたり${formatNumber(row.manualCostUnitPrice)}円`} /><Info label="手入力外注費" value={formatCurrency(row.manualCost)} /><Info label="スマート取込件数" value={`${formatNumber(row.smartImportCount)}件`} /><Info label="スマート取込控除件数" value={`${formatNumber(row.smartFreeAppliedCount)}件`} /><Info label="スマート取込請求対象件数" value={`${formatNumber(row.smartBillableCount)}件`} /><Info label="スマート取込売上単価" value={`1件あたり${formatNumber(row.smartRevenueUnitPrice)}円`} /><Info label="スマート取込売上" value={formatCurrency(row.smartRevenue)} /><Info label="スマート取込外注単価" value={`1件あたり${formatNumber(row.smartCostUnitPrice)}円`} /><Info label="スマート取込外注費" value={formatCurrency(row.smartCost)} /></div></div>;
}

function OutsourcePaymentTable({ rows, selectedWorkerId, setSelectedWorkerId, onPrint }: { rows: WorkerOutsourceSummaryRow[]; selectedWorkerId: string; setSelectedWorkerId: (id: string) => void; onPrint: (row: WorkerOutsourceSummaryRow) => void }) {
  if (!rows.length) return <Empty text="外注費支払データがありません。" />;
  const selected = rows.find((row) => row.workerId === selectedWorkerId) ?? rows[0];
  return <div className="space-y-4"><section className="panel overflow-hidden"><PanelTitle title="担当者別支払一覧" description="担当者行をクリックすると明細を表示します。" /><div className="overflow-x-auto"><table className="w-full min-w-[1120px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">担当者</th><th className="px-4 py-3 text-right">手入力件数</th><th className="px-4 py-3 text-right">手入力外注費</th><th className="px-4 py-3 text-right">スマート取込件数</th><th className="px-4 py-3 text-right">スマート取込外注費</th><th className="px-4 py-3 text-right">件数作業数量</th><th className="px-4 py-3 text-right">件数作業外注費</th><th className="px-4 py-3 text-right">時間作業時間</th><th className="px-4 py-3 text-right">時間作業外注費</th><th className="px-4 py-3 text-right">支払合計</th></tr></thead><tbody>{rows.map((row) => <tr key={row.workerId} className={`cursor-pointer hover:bg-slate-50 ${selected.workerId === row.workerId ? "bg-blue-50" : ""}`} onClick={() => setSelectedWorkerId(row.workerId)}><td className="table-cell font-semibold">{row.workerName}</td><td className="table-cell text-right">{formatNumber(row.manualCount)}</td><td className="table-cell text-right">{formatCurrency(row.manualAmount)}</td><td className="table-cell text-right">{formatNumber(row.smartImportCount)}</td><td className="table-cell text-right">{formatCurrency(row.smartImportAmount)}</td><td className="table-cell text-right">{formatNumber(row.submittedDocumentsCount)}</td><td className="table-cell text-right">{formatCurrency(row.submittedDocumentsAmount)}</td><td className="table-cell text-right">{formatMinutes(row.officeWorkMinutes)}</td><td className="table-cell text-right">{formatCurrency(row.officeWorkAmount)}</td><td className="table-cell text-right font-bold text-brand">{formatCurrency(row.totalAmount)}</td></tr>)}</tbody></table></div></section><section className="panel overflow-hidden"><PanelTitle title={`${selected.workerName}さんの明細`} description="PDF出力はブラウザの印刷画面でPDFとして保存できます。" /><div className="border-b border-line px-5 py-4"><button className="button-primary" onClick={() => onPrint(selected)}>支払明細PDF出力</button></div><div className="overflow-x-auto"><table className="w-full min-w-[1020px] border-collapse"><thead className="table-head"><tr><th className="px-4 py-3">作業日</th><th className="px-4 py-3">顧問先</th><th className="px-4 py-3">作業区分</th><th className="px-4 py-3 text-right">数量</th><th className="px-4 py-3 text-right">単価</th><th className="px-4 py-3">単価種別</th><th className="px-4 py-3 text-right">外注費</th><th className="px-4 py-3">メモ</th></tr></thead><tbody>{selected.details.map((detail) => <tr key={detail.id}><td className="table-cell font-semibold">{detail.workDate}</td><td className="table-cell">{detail.clientName}</td><td className="table-cell">{detail.workKind}</td><td className="table-cell text-right">{detail.quantityLabel}</td><td className="table-cell text-right">{formatCurrency(detail.unitPrice)}</td><td className="table-cell">{detail.priceSource ? (detail.priceSource === "worker" ? "担当者別単価" : "作業種別デフォルト単価") : "-"}</td><td className="table-cell text-right font-bold text-brand">{formatCurrency(detail.amount)}</td><td className="table-cell">{detail.memo}</td></tr>)}</tbody></table></div></section></div>;
}

function SettingsPanel(props: {
  settingsTab: SettingsTab;
  billingReady: boolean;
  setData: (data: AppData) => void;
  notify: (message: string) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  data: AppData;
  clientForm: Partial<Client> & Pick<Client, "name">;
  setClientForm: (form: Partial<Client> & Pick<Client, "name">) => void;
  submitClient: (event: FormEvent) => void;
  deactivateClient: (id: string) => void;
  deleteClient: (id: string) => void;
  workerForm: Partial<Worker> & Pick<Worker, "name">;
  setWorkerForm: (form: Partial<Worker> & Pick<Worker, "name">) => void;
  submitWorker: (event: FormEvent) => void;
  deactivateWorker: (id: string) => void;
  deleteWorker: (id: string) => void;
  issueShareLink: (workerId: string) => void;
  toggleShareLink: (workerId: string, active: boolean) => void;
  copyShareLink: (token: string) => void;
  priceForms: Record<string, UnitPrice>;
  sortingPriceForms: Record<string, SortingUnitPrice>;
  outsourcePriceForms: Record<string, WorkerOutsourcePrice>;
  setPriceForms: (forms: Record<string, UnitPrice>) => void;
  setSortingPriceForms: (forms: Record<string, SortingUnitPrice>) => void;
  setOutsourcePriceForms: (forms: Record<string, WorkerOutsourcePrice>) => void;
  submitPrice: (event: FormEvent, price: UnitPrice) => void;
  submitSortingPrice: (event: FormEvent, price: SortingUnitPrice) => void;
  submitOutsourcePrice: (event: FormEvent, price: WorkerOutsourcePrice) => void;
  submitWorkerWorkTypeOutsourcePrice: (input: Partial<WorkerWorkTypeOutsourcePrice> & Pick<WorkerWorkTypeOutsourcePrice, "workerId" | "workTypeId" | "outsourceUnitPrice">) => void;
  removeWorkerWorkTypeOutsourcePrice: (id: string) => void;
  submitWorkType: (workType: Partial<WorkType> & Pick<WorkType, "name" | "unit">, price: Partial<UnitPrice>) => void;
  deactivateWorkType: (id: string) => void;
  deleteWorkType: (id: string) => void;
  paymentSettingsForm: PaymentStatementSettings;
  setPaymentSettingsForm: (form: PaymentStatementSettings) => void;
  submitPaymentSettings: (event: FormEvent) => void;
  month: string;
  recentLocalBackups: RecentLocalBackup[];
  backupPreview: BackupPreview | null;
  exportBackup: (kind: BackupKind) => void;
  exportBackupCsv: (action: () => void) => void;
  previewBackupFile: (file?: File) => void;
}) {
  return (
    <section className="space-y-6">
      <div className="panel p-4">
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <ChoiceButton active={props.settingsTab === "clients"} onClick={() => props.setSettingsTab("clients")} label="顧問先設定" />
          <ChoiceButton active={props.settingsTab === "clientPrices"} onClick={() => props.setSettingsTab("clientPrices")} label="顧問先別単価" />
          <ChoiceButton active={props.settingsTab === "workers"} onClick={() => props.setSettingsTab("workers")} label="担当者設定" />
          <ChoiceButton active={props.settingsTab === "workTypes"} onClick={() => props.setSettingsTab("workTypes")} label="作業種別設定" />
          <ChoiceButton active={props.settingsTab === "prices"} onClick={() => props.setSettingsTab("prices")} label="単価設定" />
          <ChoiceButton active={props.settingsTab === "paymentStatement"} onClick={() => props.setSettingsTab("paymentStatement")} label="支払明細書設定" />
        </div>
      </div>
      {props.settingsTab === "clients" ? <ClientSettings data={props.data} form={props.clientForm} setForm={props.setClientForm} submit={props.submitClient} deactivate={props.deactivateClient} deleteItem={props.deleteClient} /> : null}
      {props.settingsTab === "clientPrices" ? <ClientBillingPriceSettings data={props.data} ready={props.billingReady} onChange={props.setData} notify={props.notify} /> : null}
      {props.settingsTab === "workers" ? <WorkerSettings data={props.data} form={props.workerForm} setForm={props.setWorkerForm} submit={props.submitWorker} deactivate={props.deactivateWorker} deleteItem={props.deleteWorker} issueShareLink={props.issueShareLink} toggleShareLink={props.toggleShareLink} copyShareLink={props.copyShareLink} /> : null}
      {props.settingsTab === "workTypes" ? <WorkTypeSettings data={props.data} submit={props.submitWorkType} deactivate={props.deactivateWorkType} deleteItem={props.deleteWorkType} /> : null}
      {props.settingsTab === "prices" ? <PriceSettings data={props.data} priceForms={props.priceForms} sortingPriceForms={props.sortingPriceForms} outsourcePriceForms={props.outsourcePriceForms} setPriceForms={props.setPriceForms} setSortingPriceForms={props.setSortingPriceForms} setOutsourcePriceForms={props.setOutsourcePriceForms} submitPrice={props.submitPrice} submitSortingPrice={props.submitSortingPrice} submitOutsourcePrice={props.submitOutsourcePrice} submitWorkerWorkTypeOutsourcePrice={props.submitWorkerWorkTypeOutsourcePrice} removeWorkerWorkTypeOutsourcePrice={props.removeWorkerWorkTypeOutsourcePrice} /> : null}
      {props.settingsTab === "paymentStatement" ? <PaymentStatementSettingsPanel form={props.paymentSettingsForm} setForm={props.setPaymentSettingsForm} submit={props.submitPaymentSettings} /> : null}
    </section>
  );
}

function BackupSettingsPanel({
  data,
  month,
  recentLocalBackups,
  backupPreview,
  exportBackup,
  exportBackupCsv,
  previewBackupFile
}: {
  data: AppData;
  month: string;
  recentLocalBackups: RecentLocalBackup[];
  backupPreview: BackupPreview | null;
  exportBackup: (kind: BackupKind) => void;
  exportBackupCsv: (action: () => void) => void;
  previewBackupFile: (file?: File) => void;
}) {
  return (
    <section className="space-y-6">
      <section className="panel overflow-hidden">
        <PanelTitle title="バックアップ管理" description="デプロイ前や設定変更前に、現在のデータをJSONまたはCSVで保存できます。復元は自動実行しません。" />
        <div className="space-y-5 p-5">
          <div>
            <h3 className="font-bold">JSONバックアップ</h3>
            <p className="mt-1 text-sm text-slate-500">作業履歴、担当者、顧問先、単価、共有リンク、支払明細書設定を用途別に保存します。</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button className="button-primary" type="button" onClick={() => exportBackup("all")}>全データをバックアップ</button>
              <button className="button-secondary" type="button" onClick={() => exportBackup("work_logs")}>作業履歴だけバックアップ</button>
              <button className="button-secondary" type="button" onClick={() => exportBackup("settings")}>設定だけバックアップ</button>
            </div>
          </div>
          <div>
            <h3 className="font-bold">CSVバックアップ（対象月: {month}）</h3>
            <p className="mt-1 text-sm text-slate-500">Excelで確認しやすいBOM付きUTF-8 CSVを出力します。</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button className="button-secondary" type="button" onClick={() => exportBackupCsv(() => downloadSortingReportsBackupCsv(data, month))}>仕訳日報CSVバックアップ</button>
              <button className="button-secondary" type="button" onClick={() => exportBackupCsv(() => downloadMonthlyWorkReportsBackupCsv(data, month))}>月次作業日報CSVバックアップ</button>
              <button className="button-secondary" type="button" onClick={() => exportBackupCsv(() => downloadOutsourceDetailsBackupCsv(data, month))}>外注費支払明細CSVバックアップ</button>
              <button className="button-secondary" type="button" onClick={() => exportBackupCsv(() => downloadClientSummaryBackupCsv(data, month))}>顧問先別集計CSVバックアップ</button>
            </div>
          </div>
        </div>
      </section>

      <section className="panel overflow-hidden">
        <PanelTitle title="バックアップ内容確認" description="バックアップJSONを選択して、中身の件数だけ確認できます。ここでは復元や上書きは行いません。" />
        <div className="space-y-4 p-5">
          <input className="field" type="file" accept="application/json,.json" onChange={(event) => previewBackupFile(event.target.files?.[0])} />
          {backupPreview ? (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
              <Info label="ファイル名" value={backupPreview.fileName} />
              <Info label="作成日時" value={backupPreview.backupCreatedAt || "未設定"} />
              <Info label="種別" value={backupPreview.backupType || "未設定"} />
              <Info label="スキーマ" value={backupPreview.backupSchemaVersion || "未設定"} />
              <Info label="仕訳日報" value={`${formatNumber(backupPreview.sortingReports)}件`} />
              <Info label="月次作業日報" value={`${formatNumber(backupPreview.monthlyWorkReports)}件`} />
              <Info label="顧問先" value={`${formatNumber(backupPreview.clients)}件`} />
              <Info label="担当者" value={`${formatNumber(backupPreview.workers)}件`} />
              <Info label="作業種別" value={`${formatNumber(backupPreview.workTypes)}件`} />
              <Info label="単価設定" value={`${formatNumber(backupPreview.unitPrices)}件`} />
              <Info label="担当者別外注単価" value={`${formatNumber(backupPreview.workerOutsourcePrices)}件`} />
              <Info label="共有リンク" value={`${formatNumber(backupPreview.workerShareLinks)}件`} />
              <Info label="支払明細書設定" value={backupPreview.hasPaymentStatementSettings ? "あり" : "なし"} />
            </div>
          ) : (
            <p className="text-sm text-slate-500">まだバックアップJSONは選択されていません。</p>
          )}
        </div>
      </section>

      <section className="panel overflow-hidden">
        <PanelTitle title="ブラウザ内の直近バックアップ" description="作業入力を保存したタイミングで、このブラウザのlocalStorageに直近5世代まで控えを残します。" />
        <div className="p-5">
          {recentLocalBackups.length ? (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {recentLocalBackups.map((backup, index) => (
                <Info
                  key={`${backup.backup_created_at}-${index}`}
                  label={`${index + 1}世代前`}
                  value={`${new Date(backup.backup_created_at).toLocaleString("ja-JP")} / 担当者${formatNumber(backup.workers.length)}件 / 顧問先${formatNumber(backup.clients.length)}件`}
                />
              ))}
            </div>
          ) : (
            <p className="text-sm text-slate-500">このブラウザ内の直近バックアップはまだありません。作業入力を保存すると自動で作成されます。</p>
          )}
        </div>
      </section>
    </section>
  );
}

const MONTH_OPTIONS = Array.from({ length: 12 }, (_, index) => index + 1);

function ClientSettings({ data, form, setForm, submit, deactivate, deleteItem }: { data: AppData; form: Partial<Client> & Pick<Client, "name">; setForm: (form: Partial<Client> & Pick<Client, "name">) => void; submit: (event: FormEvent) => void; deactivate: (id: string) => void; deleteItem: (id: string) => void }) {
  const editing = Boolean(form.id);
  const closingMonth = normalizeClosingMonth(form.closingMonth);
  return (
    <section className="panel overflow-hidden">
      <PanelTitle title="顧問先設定" description="顧問先コードと顧問先名、決算月を編集できます。使用済みの顧問先は削除できないため、無効化してください。" />
      <div className="border-b border-line p-5">
        <div className="mb-3 text-sm font-bold text-slate-700">{editing ? `編集中: ${form.code} ${form.name}` : "新規追加"}</div>
        <form className="grid gap-3 md:grid-cols-[160px_1fr_120px_120px_120px_120px]" onSubmit={submit}>
          <input className="field" required placeholder="顧問先コード" value={form.code ?? ""} onChange={(event) => setForm({ ...form, code: event.target.value })} />
          <input className="field" required placeholder="顧問先名" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
          <select className="field" value={closingMonth} onChange={(event) => setForm({ ...form, closingMonth: Number(event.target.value) })}>
            {MONTH_OPTIONS.map((monthValue) => <option key={monthValue} value={monthValue}>{monthValue}月決算</option>)}
          </select>
          <div className="rounded-md border border-line bg-slate-50 px-3 py-2 text-sm font-semibold text-slate-600">期首月: {fiscalStartMonth(closingMonth)}月</div>
          <button className="button-primary" type="submit">保存</button>
          <button className="button-secondary" type="button" onClick={() => setForm({ name: "", code: "", active: true, closingMonth: 3 })}>キャンセル</button>
        </form>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[860px] border-collapse">
          <thead className="table-head"><tr><th className="px-4 py-3">コード</th><th className="px-4 py-3">顧問先名</th><th className="px-4 py-3">決算月</th><th className="px-4 py-3">期首月</th><th className="px-4 py-3">状態</th><th className="px-4 py-3 text-right">操作</th></tr></thead>
          <tbody>{data.clients.map((client) => <tr key={client.id} className={form.id === client.id ? "bg-blue-50" : ""}><td className="table-cell font-semibold">{client.code}</td><td className="table-cell font-semibold">{client.name}</td><td className="table-cell">{normalizeClosingMonth(client.closingMonth)}月</td><td className="table-cell">{fiscalStartMonth(client.closingMonth)}月</td><td className="table-cell">{client.active ? "有効" : "無効"}</td><td className="table-cell"><div className="flex justify-end gap-2"><button className="button-secondary" type="button" onClick={() => setForm(client)}>編集</button>{client.active ? <button className="button-secondary" type="button" onClick={() => deactivate(client.id)}>無効化</button> : null}<button className="button-danger" type="button" onClick={() => deleteItem(client.id)}>削除</button></div></td></tr>)}</tbody>
        </table>
      </div>
    </section>
  );
}

function WorkerSettings({
  data,
  form,
  setForm,
  submit,
  deactivate,
  deleteItem,
  issueShareLink,
  toggleShareLink,
  copyShareLink
}: {
  data: AppData;
  form: Partial<Worker> & Pick<Worker, "name">;
  setForm: (form: Partial<Worker> & Pick<Worker, "name">) => void;
  submit: (event: FormEvent) => void;
  deactivate: (id: string) => void;
  deleteItem: (id: string) => void;
  issueShareLink: (workerId: string) => void;
  toggleShareLink: (workerId: string, active: boolean) => void;
  copyShareLink: (token: string) => void;
}) {
  const editing = Boolean(form.id);
  return (
    <section className="panel overflow-hidden">
      <PanelTitle title="担当者設定" description="担当者コード、担当者名、状態を編集できます。共有リンクは担当者IDに紐づくため、名前を変更しても壊れません。" />
      <div className="border-b border-line p-5">
        <div className="mb-3 text-sm font-bold text-slate-700">{editing ? `編集中: ${form.code} ${form.name}` : "新規追加"}</div>
        <form className="grid gap-3 lg:grid-cols-[140px_1fr_140px_auto]" onSubmit={submit}>
          <input className="field" required placeholder="担当者コード" value={form.code ?? ""} onChange={(event) => setForm({ ...form, code: event.target.value })} />
          <input className="field" required placeholder="担当者名" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
          <select className="field" value={form.active === false ? "false" : "true"} onChange={(event) => setForm({ ...form, active: event.target.value === "true" })}>
            <option value="true">有効</option>
            <option value="false">無効</option>
          </select>
          <div className="flex gap-2">
            <button className="button-primary" type="submit">保存</button>
            <button className="button-secondary" type="button" onClick={() => setForm({ name: "", code: nextMasterCode("W", data.workers.map((worker) => worker.code)), active: true })}>キャンセル</button>
          </div>
        </form>
      </div>
      <div className="divide-y divide-line">
        {data.workers.map((worker) => {
          const link = data.workerShareLinks.find((item) => item.workerId === worker.id);
          const url = link ? `/worker/${link.token}` : "";
          return (
            <div key={worker.id} className={`grid gap-3 p-5 lg:grid-cols-[220px_1fr_auto] lg:items-center ${form.id === worker.id ? "bg-blue-50" : ""}`}>
              <div>
                <div className="font-bold">{worker.code} {worker.name}</div>
                <div className="text-xs text-slate-500">{worker.active ? "有効" : "無効"}</div>
              </div>
              <div>
                {link ? (
                  <>
                    <div className="break-all rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">{url}</div>
                    <div className={`mt-1 text-xs font-semibold ${link.active ? "text-blue-700" : "text-slate-500"}`}>共有リンク: {link.active ? "有効" : "無効"}</div>
                  </>
                ) : (
                  <div className="text-sm text-slate-500">共有リンクは未発行です。</div>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <button className="button-secondary" type="button" onClick={() => setForm(worker)}>編集</button>
                <button className="button-secondary" type="button" onClick={() => issueShareLink(worker.id)}>共有リンク発行</button>
                {link ? <button className="button-secondary" type="button" onClick={() => copyShareLink(link.token)}>コピー</button> : null}
                {link ? <button className={link.active ? "button-danger" : "button-secondary"} type="button" onClick={() => toggleShareLink(worker.id, !link.active)}>{link.active ? "無効化" : "有効化"}</button> : null}
                {worker.active ? <button className="button-secondary" type="button" onClick={() => deactivate(worker.id)}>無効化</button> : null}
                <button className="button-danger" type="button" onClick={() => deleteItem(worker.id)}>削除</button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
function WorkTypeSettings({ data, submit, deactivate, deleteItem }: { data: AppData; submit: (workType: Partial<WorkType> & Pick<WorkType, "name" | "unit">, price: Partial<UnitPrice>) => void; deactivate: (id: string) => void; deleteItem: (id: string) => void }) {
  const [form, setForm] = useState<Partial<WorkType> & Pick<WorkType, "name" | "unit">>({ code: nextMasterCode("T", data.workTypes.map((workType) => workType.code)), name: "", unit: "count", active: true });
  const [salesPrice, setSalesPrice] = useState(0);
  const [outsourcePrice, setOutsourcePrice] = useState(0);
  const unitQuantity = form.unit === "count" ? 1 : 10;
  const unitText = form.unit === "count" ? "1件あたり" : "10分あたり";
  // 売上単価だけは時間単価の単位（10分・30分など）を選べる。外注単価は従来どおり10分単位。
  const salesUnitText = billingUnitLabel(form.unit, standardBillingUnitQuantity(form));
  const editing = Boolean(form.id);

  useEffect(() => {
    if (!form.id && !form.name) setForm((current) => ({ ...current, code: nextMasterCode("T", data.workTypes.map((workType) => workType.code)) }));
  }, [data.workTypes, form.id, form.name]);

  function edit(workType: WorkType) {
    const price = data.unitPrices.find((item) => item.workTypeId === workType.id);
    setForm(workType);
    setSalesPrice(price?.amount ?? 0);
    setOutsourcePrice(price?.outsourceAmount ?? 0);
  }

  function reset() {
    setForm({ code: nextMasterCode("T", data.workTypes.map((workType) => workType.code)), name: "", unit: "count", active: true });
    setSalesPrice(0);
    setOutsourcePrice(0);
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!form.code?.trim()) return;
    if (!form.name.trim()) return;
    if (salesPrice < 0 || outsourcePrice < 0) return;
    submit(form, { amount: salesPrice, costAmount: 0, outsourceAmount: outsourcePrice, quantity: unitQuantity, unitLabel: unitText });
    reset();
  }

  return (
    <section className="panel overflow-hidden">
      <PanelTitle title="作業種別設定" description="作業種別の追加、編集、無効化、売上単価、外注単価を管理します。無効化しても過去履歴には表示されます。" />
      <div className="border-b border-line p-5">
        <div className="mb-3 text-sm font-bold text-slate-700">{editing ? `編集中: ${form.code} ${form.name}` : "新規追加"}</div>
        <form className="grid gap-3 lg:grid-cols-[140px_1fr_140px_140px_140px_auto]" onSubmit={onSubmit}>
          <input className="field" required placeholder="作業種別コード" value={form.code ?? ""} onChange={(event) => setForm({ ...form, code: event.target.value })} />
          <input className="field" required placeholder="作業種別名" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
          <select className="field" value={form.unit} onChange={(event) => setForm({ ...form, unit: event.target.value as WorkType["unit"] })}>
            <option value="count">件数</option>
            <option value="time">時間</option>
          </select>
          <input className="field" type="number" min={0} required placeholder={`売上単価（${salesUnitText}）`} title={`売上単価（${salesUnitText}）`} value={salesPrice} onChange={(event) => setSalesPrice(Number(event.target.value))} />
          <input className="field" type="number" min={0} required placeholder={`外注単価（${unitText}）`} value={outsourcePrice} onChange={(event) => setOutsourcePrice(Number(event.target.value))} />
          <div className="flex gap-2">
            <button className="button-primary" type="submit">保存</button>
            <button className="button-secondary" type="button" onClick={reset}>キャンセル</button>
          </div>
          <label className="flex items-center gap-2 text-sm font-semibold text-slate-600 lg:col-span-6">
            <input type="checkbox" checked={form.active !== false} onChange={(event) => setForm({ ...form, active: event.target.checked })} />
            有効な作業種別として作業入力に表示する
          </label>
          {form.unit === "time" ? (
            <label className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-600 lg:col-span-6">
              売上単価の単位
              <select className="field max-w-[160px]" value={standardBillingUnitQuantity(form)} onChange={(event) => setForm({ ...form, billingUnitMinutes: Number(event.target.value) === 10 ? null : Number(event.target.value) })}>
                {ALLOWED_TIME_UNIT_MINUTES.map((minutes) => <option key={minutes} value={minutes}>{billingUnitLabel("time", minutes)}</option>)}
              </select>
              <span className="text-xs font-normal text-slate-500">例：打合せ立ち会い 5,000円／30分。15分・30分・1時間の単価は、作業1件ごとに端数を切り上げます（1時間12分は3回分）。外注単価は従来どおり10分あたりです。保存済みの日報の金額は変わりません。</span>
            </label>
          ) : null}
        </form>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse">
          <thead className="table-head"><tr><th className="px-4 py-3">コード</th><th className="px-4 py-3">作業種別</th><th className="px-4 py-3">単位</th><th className="px-4 py-3 text-right">売上単価</th><th className="px-4 py-3 text-right">外注単価</th><th className="px-4 py-3">状態</th><th className="px-4 py-3 text-right">操作</th></tr></thead>
          <tbody>{data.workTypes.map((workType) => { const price = data.unitPrices.find((item) => item.workTypeId === workType.id); const label = workType.unit === "count" ? "1件あたり" : "10分あたり"; return <tr key={workType.id} className={form.id === workType.id ? "bg-blue-50" : ""}><td className="table-cell font-semibold">{workType.code}</td><td className="table-cell font-semibold">{workType.name}</td><td className="table-cell">{unitLabel(workType)}</td><td className="table-cell text-right">{billingUnitLabel(workType.unit, standardBillingUnitQuantity(workType))}{formatNumber(price?.amount ?? 0)}円</td><td className="table-cell text-right">{label}{formatNumber(price?.outsourceAmount ?? 0)}円</td><td className="table-cell">{workType.active ? "有効" : "無効"}</td><td className="table-cell"><div className="flex justify-end gap-2"><button className="button-secondary" type="button" onClick={() => edit(workType)}>編集</button>{workType.active ? <button className="button-secondary" type="button" onClick={() => deactivate(workType.id)}>無効化</button> : null}<button className="button-danger" type="button" onClick={() => deleteItem(workType.id)}>削除</button></div></td></tr>; })}</tbody>
        </table>
      </div>
    </section>
  );
}
function PaymentStatementSettingsPanel({ form, setForm, submit }: { form: PaymentStatementSettings; setForm: (form: PaymentStatementSettings) => void; submit: (event: FormEvent) => void }) {
  return <section className="panel p-5"><h2 className="text-xl font-bold">支払明細書設定</h2><form className="mt-5 grid gap-4 lg:grid-cols-2" onSubmit={submit}><TextField label="PDFタイトル" value={form.title} onChange={(value) => setForm({ ...form, title: value })} /><TextField label="発行者名" value={form.issuerName} onChange={(value) => setForm({ ...form, issuerName: value })} /><TextField label="発行者住所" value={form.issuerAddress} onChange={(value) => setForm({ ...form, issuerAddress: value })} /><TextField label="発行者電話番号" value={form.issuerPhone} onChange={(value) => setForm({ ...form, issuerPhone: value })} /><TextField label="発行者メールアドレス" value={form.issuerEmail} onChange={(value) => setForm({ ...form, issuerEmail: value })} /><TextField label="登録番号または任意番号" value={form.registrationNumber} onChange={(value) => setForm({ ...form, registrationNumber: value })} /><TextField label="支払予定日文言" value={form.paymentDueText} onChange={(value) => setForm({ ...form, paymentDueText: value })} /><TextField label="振込手数料に関する文言" value={form.bankFeeText} onChange={(value) => setForm({ ...form, bankFeeText: value })} /><Field label="備考" className="lg:col-span-2"><textarea className="field min-h-24" value={form.notes} onChange={(event) => setForm({ ...form, notes: event.target.value })} /></Field><Field label="フッター文言" className="lg:col-span-2"><textarea className="field min-h-20" value={form.footerText} onChange={(event) => setForm({ ...form, footerText: event.target.value })} /></Field><SubmitRow label="支払明細書設定を保存" /></form></section>;
}

function PriceSettings({
  data,
  sortingPriceForms,
  outsourcePriceForms,
  setSortingPriceForms,
  setOutsourcePriceForms,
  submitSortingPrice,
  submitOutsourcePrice,
  submitWorkerWorkTypeOutsourcePrice,
  removeWorkerWorkTypeOutsourcePrice
}: {
  data: AppData;
  priceForms: Record<string, UnitPrice>;
  sortingPriceForms: Record<string, SortingUnitPrice>;
  outsourcePriceForms: Record<string, WorkerOutsourcePrice>;
  setPriceForms: (forms: Record<string, UnitPrice>) => void;
  setSortingPriceForms: (forms: Record<string, SortingUnitPrice>) => void;
  setOutsourcePriceForms: (forms: Record<string, WorkerOutsourcePrice>) => void;
  submitPrice: (event: FormEvent, price: UnitPrice) => void;
  submitSortingPrice: (event: FormEvent, price: SortingUnitPrice) => void;
  submitOutsourcePrice: (event: FormEvent, price: WorkerOutsourcePrice) => void;
  submitWorkerWorkTypeOutsourcePrice: (input: Partial<WorkerWorkTypeOutsourcePrice> & Pick<WorkerWorkTypeOutsourcePrice, "workerId" | "workTypeId" | "outsourceUnitPrice">) => void;
  removeWorkerWorkTypeOutsourcePrice: (id: string) => void;
}) {
  return <section className="panel overflow-hidden"><PanelTitle title="単価設定" description="ここでは仕訳作業の単価を編集します。提出書類などの作業種別単価は、作業種別設定で編集してください。" /><div className="space-y-6 p-5"><div><h3 className="font-bold">仕訳作業の売上・外注単価</h3><div className="mt-3 grid gap-4 lg:grid-cols-2">{data.sortingUnitPrices.map((price) => { const form = sortingPriceForms[price.id]; if (!form) return null; return <form key={price.id} className="rounded-lg border border-line p-4" onSubmit={(event) => submitSortingPrice(event, form)}><h4 className="font-bold">{form.name}</h4><div className="mt-4 grid gap-3 sm:grid-cols-2"><NumberField label="売上単価（円/件）" value={form.amount} onChange={(value) => setSortingPriceForms({ ...sortingPriceForms, [form.id]: { ...form, amount: value } })} /><NumberField label="外注単価（円/件）" value={form.costAmount} onChange={(value) => setSortingPriceForms({ ...sortingPriceForms, [form.id]: { ...form, costAmount: value } })} /></div><button className="button-primary mt-4" type="submit">保存</button></form>; })}</div></div><div><h3 className="font-bold">担当者別の仕訳外注単価</h3><p className="mt-1 text-sm text-slate-500">担当者別に手入力・スマート取込の外注単価を調整できます。作業種別ごとの外注単価は作業種別設定で管理します。</p><div className="mt-3 grid gap-4 lg:grid-cols-2">{data.workers.map((worker) => { const form = outsourcePriceForms[worker.id]; if (!form) return null; return <form key={worker.id} className="rounded-lg border border-line p-4" onSubmit={(event) => submitOutsourcePrice(event, form)}><h4 className="font-bold">{worker.code} {worker.name}</h4><div className="mt-4 grid gap-3 sm:grid-cols-2"><NumberField label="手入力 外注単価（円/件）" value={form.manualUnitPrice} onChange={(value) => setOutsourcePriceForms({ ...outsourcePriceForms, [worker.id]: { ...form, manualUnitPrice: value } })} /><NumberField label="スマート取込 外注単価（円/件）" value={form.smartUnitPrice} onChange={(value) => setOutsourcePriceForms({ ...outsourcePriceForms, [worker.id]: { ...form, smartUnitPrice: value } })} /></div><button className="button-primary mt-4" type="submit">保存</button></form>; })}</div></div><WorkerWorkTypeOutsourcePriceSettings data={data} submit={submitWorkerWorkTypeOutsourcePrice} remove={removeWorkerWorkTypeOutsourcePrice} /></div></section>;
}

function WorkerWorkTypeOutsourcePriceSettings({
  data,
  submit,
  remove
}: {
  data: AppData;
  submit: (input: Partial<WorkerWorkTypeOutsourcePrice> & Pick<WorkerWorkTypeOutsourcePrice, "workerId" | "workTypeId" | "outsourceUnitPrice">) => void;
  remove: (id: string) => void;
}) {
  const [form, setForm] = useState<{ id?: string; workerId: string; workTypeId: string; outsourceUnitPrice: number; active: boolean }>({
    workerId: "",
    workTypeId: "",
    outsourceUnitPrice: 0,
    active: true
  });
  const editing = Boolean(form.id);
  const selectedWorkType = data.workTypes.find((item) => item.id === form.workTypeId);
  const unitLabelText = selectedWorkType ? unitPriceLabelFor(selectedWorkType) : "";
  const workerNames = new Map(data.workers.map((worker) => [worker.id, `${worker.code} ${worker.name}`]));
  const workTypeNames = new Map(data.workTypes.map((workType) => [workType.id, workType.name]));

  function reset() {
    setForm({ workerId: "", workTypeId: "", outsourceUnitPrice: 0, active: true });
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!form.workerId || !form.workTypeId) return;
    submit({ id: form.id, workerId: form.workerId, workTypeId: form.workTypeId, outsourceUnitPrice: form.outsourceUnitPrice, active: form.active });
    reset();
  }

  function edit(item: WorkerWorkTypeOutsourcePrice) {
    setForm({ id: item.id, workerId: item.workerId, workTypeId: item.workTypeId, outsourceUnitPrice: item.outsourceUnitPrice, active: item.active });
  }

  return (
    <div className="border-t border-line pt-6">
      <h3 className="font-bold">担当者別・作業種別別の外注単価（月次作業）</h3>
      <p className="mt-1 text-sm text-slate-500">提出書類・その他事務業務・給与計算など、仕訳作業以外の作業種別について、担当者ごとに外注単価を個別設定できます。未設定の場合は作業種別設定のデフォルト外注単価が使われます。</p>
      <form className="mt-3 grid gap-3 md:grid-cols-[1fr_1fr_160px_100px_auto]" onSubmit={onSubmit}>
        <select className="field" required value={form.workerId} onChange={(event) => setForm({ ...form, workerId: event.target.value })}>
          <option value="">担当者を選択</option>
          {data.workers.map((worker) => <option key={worker.id} value={worker.id}>{worker.code} {worker.name}</option>)}
        </select>
        <select className="field" required value={form.workTypeId} onChange={(event) => setForm({ ...form, workTypeId: event.target.value })}>
          <option value="">作業種別を選択</option>
          {data.workTypes.map((workType) => <option key={workType.id} value={workType.id}>{workType.name}</option>)}
        </select>
        <input className="field" type="number" min={0} required placeholder={`外注単価${unitLabelText ? `（${unitLabelText}）` : ""}`} value={form.outsourceUnitPrice} onChange={(event) => setForm({ ...form, outsourceUnitPrice: Number(event.target.value) })} />
        <label className="flex items-center gap-2 text-sm font-semibold text-slate-600">
          <input type="checkbox" checked={form.active} onChange={(event) => setForm({ ...form, active: event.target.checked })} />
          有効
        </label>
        <div className="flex gap-2">
          <button className="button-primary" type="submit">{editing ? "更新" : "追加"}</button>
          {editing ? <button className="button-secondary" type="button" onClick={reset}>キャンセル</button> : null}
        </div>
      </form>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[720px] border-collapse">
          <thead className="table-head"><tr><th className="px-4 py-3">担当者</th><th className="px-4 py-3">作業種別</th><th className="px-4 py-3 text-right">外注単価</th><th className="px-4 py-3">状態</th><th className="px-4 py-3 text-right">操作</th></tr></thead>
          <tbody>
            {data.workerWorkTypeOutsourcePrices.length === 0 ? (
              <tr><td className="table-cell text-slate-500" colSpan={5}>担当者別の外注単価はまだ設定されていません。</td></tr>
            ) : data.workerWorkTypeOutsourcePrices.map((item) => {
              const workType = data.workTypes.find((wt) => wt.id === item.workTypeId);
              const label = workType ? unitPriceLabelFor(workType) : "";
              return (
                <tr key={item.id} className={form.id === item.id ? "bg-blue-50" : ""}>
                  <td className="table-cell font-semibold">{workerNames.get(item.workerId) ?? "未設定"}</td>
                  <td className="table-cell">{workTypeNames.get(item.workTypeId) ?? "未設定"}</td>
                  <td className="table-cell text-right">{label}{formatNumber(item.outsourceUnitPrice)}円</td>
                  <td className="table-cell">{item.active ? "有効" : "無効"}</td>
                  <td className="table-cell text-right">
                    <div className="flex justify-end gap-2">
                      <button className="button-secondary" type="button" onClick={() => edit(item)}>編集</button>
                      <button className="button-danger" type="button" onClick={() => remove(item.id)}>削除</button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}





function MonthlyBillingFields({
  data,
  form,
  editing,
  plan,
  overridePriceText,
  setOverridePriceText,
  overrideReason,
  setOverrideReason
}: {
  data: AppData;
  form: MonthlyWorkReportInput;
  editing: MonthlyWorkReport | null;
  plan: Pick<MonthlyWorkReport, "billedUnitPrice" | "billedUnitQuantity" | "billedPriceSource">;
  overridePriceText: string;
  setOverridePriceText: (value: string) => void;
  overrideReason: string;
  setOverrideReason: (value: string) => void;
}) {
  const workType = data.workTypes.find((item) => item.id === form.workTypeId);
  const client = data.clients.find((item) => item.id === form.clientId);
  const billing = typeof plan.billedUnitPrice === "number" ? { unitPrice: plan.billedUnitPrice, unitQuantity: plan.billedUnitQuantity ?? 1, source: plan.billedPriceSource ?? "standard" } : workType ? effectiveBillingPrice({ workTypeId: workType.id }, data) : null;
  const base = resolveBillingPrice(data, form.clientId, form.workTypeId);
  const keepsLegacy = Boolean(editing) && typeof plan.billedUnitPrice !== "number" && Boolean(billing);
  return (
    <div className="lg:col-span-2 rounded-lg border border-line bg-slate-50 p-4">
      <div className="text-sm font-bold text-slate-700">売上単価（自動）</div>
      <div className="mt-1 text-lg font-bold text-brand">
        {workType && billing ? `${billingUnitLabel(workType.unit, billing.unitQuantity)}${formatNumber(billing.unitPrice)}円` : "単価が未設定です（作業種別設定または顧問先別単価を設定してください）"}
        {billing ? <span className="ml-2 text-sm font-semibold text-slate-600">{billingSourceLabel(billing.source)}</span> : null}
      </div>
      {keepsLegacy ? <p className="mt-1 text-xs text-slate-500">この日報は単価の記録が無い以前のデータのため、従来どおり標準単価で計算しています。</p> : null}
      {client?.billingScopeMemo ? <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">包括契約メモ：{client.billingScopeMemo}</p> : null}
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label>
          <span className="label mb-1 block">今回限りの単価（この日報だけ。空欄なら自動）</span>
          <input className="field" type="number" min="0" step="1" inputMode="numeric" placeholder={base ? `通常 ${formatNumber(base.unitPrice)}円` : "未設定"} value={overridePriceText} onChange={(event) => setOverridePriceText(event.target.value)} />
          {workType ? <span className="mt-1 block text-xs text-slate-500">単位は通常の単価と同じ（{billingUnitLabel(workType.unit, base?.unitQuantity ?? standardBillingUnitQuantity(workType))}）。顧問先別単価の設定は変わりません。</span> : null}
        </label>
        <label>
          <span className="label mb-1 block">今回限りにする理由（任意）</span>
          <input className="field" value={overrideReason} disabled={overridePriceText.trim() === ""} onChange={(event) => setOverrideReason(event.target.value)} />
        </label>
      </div>
    </div>
  );
}

function ClientBillingPriceSettings({ data, ready, onChange, notify }: { data: AppData; ready: boolean; onChange: (data: AppData) => void; notify: (message: string) => void }) {
  const clientsSorted = data.clients.slice().sort((a, b) => Number(b.active) - Number(a.active) || a.code.localeCompare(b.code, "ja"));
  const [clientId, setClientId] = useState(clientsSorted[0]?.id ?? "");
  const client = data.clients.find((item) => item.id === clientId);
  const [memo, setMemo] = useState(client?.billingScopeMemo ?? "");
  const [drafts, setDrafts] = useState<Record<string, { price: string; minutes: number }>>({});
  const workTypes = data.workTypes.filter((workType) => workType.active || data.clientWorkTypeBillingPrices.some((item) => item.clientId === clientId && item.workTypeId === workType.id));

  useEffect(() => {
    if (!clientId && clientsSorted[0]) setClientId(clientsSorted[0].id);
  }, [clientId, clientsSorted]);

  useEffect(() => {
    setMemo(data.clients.find((item) => item.id === clientId)?.billingScopeMemo ?? "");
    setDrafts({});
  }, [clientId, data.clients]);

  function draftFor(workType: WorkType) {
    const saved = findClientBillingPrice(data, clientId, workType.id);
    return drafts[workType.id] ?? { price: saved ? String(saved.unitPrice) : "", minutes: saved?.unitMinutes ?? standardBillingUnitQuantity(workType) };
  }

  async function save(workType: WorkType) {
    const draft = draftFor(workType);
    if (draft.price.trim() === "") return notify("顧問先別単価を入力してください（標準単価に戻す場合は「解除」）。");
    const unitPrice = Number(draft.price);
    if (!Number.isInteger(unitPrice) || unitPrice < 0) return notify("単価は0円以上の整数で入力してください。");
    try {
      const next = await upsertClientWorkTypeBillingPrice({ clientId, workTypeId: workType.id, unitPrice, unitMinutes: workType.unit === "time" ? draft.minutes : null }, data);
      onChange(next);
      setDrafts((current) => { const copy = { ...current }; delete copy[workType.id]; return copy; });
      notify(`${client?.name ?? ""}の「${workType.name}」の単価を保存しました。今後の入力から自動で使われます（保存済みの日報は変わりません）。`);
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function remove(workType: WorkType) {
    const saved = findClientBillingPrice(data, clientId, workType.id);
    if (!saved) return;
    try {
      const next = await deleteClientWorkTypeBillingPrice(saved.id, data);
      onChange(next);
      setDrafts((current) => { const copy = { ...current }; delete copy[workType.id]; return copy; });
      notify(`「${workType.name}」を標準単価に戻しました（保存済みの日報は変わりません）。`);
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  async function saveMemo(event: FormEvent) {
    event.preventDefault();
    if (!client) return;
    try {
      const next = await upsertClient({ ...client, billingScopeMemo: memo }, data);
      onChange(next);
      notify("包括契約メモを保存しました。");
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  if (!ready) {
    return <section className="panel p-5"><h2 className="text-xl font-bold">顧問先別単価</h2><p className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">この機能は、データベースの更新（1回だけ）を行うと使えるようになります。</p></section>;
  }

  return (
    <section className="panel overflow-hidden">
      <PanelTitle title="顧問先別単価" description="顧問先ごとの実際の請求単価を登録します。登録すると、作業入力で顧問先と作業種別を選ぶだけで自動的に使われます。空欄（未設定）なら作業種別の標準単価を使います。0円も登録できます。" />
      <div className="grid gap-4 border-b border-line p-5 lg:grid-cols-[320px_1fr]">
        <SelectField label="顧問先" value={clientId} onChange={setClientId} options={clientsSorted.map((item) => ({ value: item.id, label: `${item.code} ${item.name}${item.active ? "" : "（無効）"}` }))} />
        <form onSubmit={saveMemo}>
          <span className="label mb-1 block">包括契約メモ（任意・作業入力の確認画面に表示）</span>
          <div className="flex gap-2">
            <input className="field" placeholder="例：役員会議支援には出席・準備・通常の資料作成を含む" value={memo} onChange={(event) => setMemo(event.target.value)} />
            <button className="button-secondary" type="submit">保存</button>
          </div>
        </form>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[860px] border-collapse">
          <thead className="table-head"><tr><th className="px-4 py-3">作業種別</th><th className="px-4 py-3 text-right">標準単価</th><th className="px-4 py-3">この顧問先の単価</th><th className="px-4 py-3">単位</th><th className="px-4 py-3">状態</th><th className="px-4 py-3 text-right">操作</th></tr></thead>
          <tbody>
            {workTypes.map((workType) => {
              const standard = data.unitPrices.find((item) => item.workTypeId === workType.id);
              const saved = findClientBillingPrice(data, clientId, workType.id);
              const draft = draftFor(workType);
              return (
                <tr key={workType.id}>
                  <td className="table-cell font-semibold">{workType.code} {workType.name}</td>
                  <td className="table-cell text-right">{standard ? `${billingUnitLabel(workType.unit, standardBillingUnitQuantity(workType))}${formatNumber(standard.amount)}円` : "未設定"}</td>
                  <td className="table-cell"><input className="field max-w-[160px]" type="number" min="0" step="1" inputMode="numeric" placeholder="未設定" value={draft.price} onChange={(event) => setDrafts({ ...drafts, [workType.id]: { ...draft, price: event.target.value } })} /></td>
                  <td className="table-cell">
                    {workType.unit === "time" ? (
                      <select className="field max-w-[140px]" value={draft.minutes} onChange={(event) => setDrafts({ ...drafts, [workType.id]: { ...draft, minutes: Number(event.target.value) } })}>
                        {ALLOWED_TIME_UNIT_MINUTES.map((minutes) => <option key={minutes} value={minutes}>{billingUnitLabel("time", minutes)}</option>)}
                      </select>
                    ) : "1件あたり"}
                  </td>
                  <td className="table-cell text-sm">{saved ? <span className="font-semibold text-brand">顧問先別単価</span> : <span className="text-slate-500">標準単価を使用</span>}</td>
                  <td className="table-cell"><div className="flex justify-end gap-2"><button className="button-primary" type="button" onClick={() => save(workType)}>保存</button>{saved ? <button className="button-secondary" type="button" onClick={() => remove(workType)}>解除</button> : null}</div></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="border-t border-line px-5 py-3 text-xs text-slate-500">単価を変えても、すでに保存した作業日報の金額は変わりません（保存時の単価で記録されます）。特定の1件だけ単価を変える場合は、作業入力の「今回限りの単価」を使ってください。</p>
    </section>
  );
}
