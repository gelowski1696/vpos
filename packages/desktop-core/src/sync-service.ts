import type { OutboxItem, SyncPullResponse, SyncPushRequest } from '@vpos/shared-types';
import type {
  DesktopAppState,
  DesktopMasterDataRow,
  DesktopSalePayload,
  DesktopSalePersonnelCommission,
  DesktopSaleRecord,
  DesktopShiftRecord
} from './schema';
import { buildSaleOutboxPayload } from './sale-sync-payload';
import type { DesktopSubscriptionPolicyDecision } from './subscription-policy-service';
import {
  isInsufficientPettyCashBalanceFailure,
  planPettyCashBalanceRepairs
} from './petty-cash-sync-policy';
import {
  summarizeDesktopSyncRows,
  type DesktopSyncRunResult
} from './sync-summary';

type DesktopOutboxInput = Pick<
  OutboxItem,
  'id' | 'entity' | 'action' | 'payload' | 'idempotency_key' | 'created_at'
>;

export interface DesktopSyncRepository {
  listMasterData(entity?: string): Promise<DesktopMasterDataRow[]>;
  replaceMasterDataEntity(entity: string, rows: DesktopMasterDataRow[]): Promise<void>;
  upsertMasterDataRows(rows: DesktopMasterDataRow[]): Promise<void>;
  listOutboxItems(): Promise<OutboxItem[]>;
  enqueueOutboxItem(input: DesktopOutboxInput): Promise<unknown>;
  markOutboxStatus(id: string, status: OutboxItem['status'], lastError?: string | null): Promise<void>;
  incrementOutboxRetry(id: string, error: string): Promise<void>;
  updateOutboxPayload(id: string, payload: Record<string, unknown>): Promise<void>;
  listSales(): Promise<DesktopSaleRecord[]>;
  saveSale(sale: DesktopSaleRecord): Promise<unknown>;
}

export interface DesktopSyncAuthPort {
  authorizedFetch(
    state: DesktopAppState,
    input: string,
    init?: RequestInit
  ): Promise<{ response: Response; state: DesktopAppState }>;
}

export interface DesktopSyncSettingsPort {
  saveState(state: DesktopAppState): Promise<DesktopAppState>;
}

export interface DesktopSyncSubscriptionPolicyPort {
  applyRemotePayload(
    payload: Record<string, unknown>,
    updatedAt?: string,
    source?: string
  ): Promise<unknown>;
  isSubscriptionEndedError(error: unknown): boolean;
  evaluate(now?: Date): Promise<DesktopSubscriptionPolicyDecision>;
}

export interface DesktopSyncTransferPort {
  updateTransferSyncStatus(
    id: string,
    status: 'pending' | 'failed' | 'synced',
    lastError?: string | null
  ): Promise<unknown>;
}

export interface DesktopSyncShiftPort {
  updateShiftSyncStatus(
    id: string,
    status: 'pending' | 'failed' | 'synced',
    lastError?: string | null
  ): Promise<unknown>;
  updateShiftCashSyncStatus(
    id: string,
    status: 'pending' | 'failed' | 'synced',
    lastError?: string | null
  ): Promise<unknown>;
}

export interface DesktopSyncDeliveryPort {
  updateDeliverySyncStatus(
    id: string,
    status: 'pending' | 'failed' | 'synced',
    lastError?: string | null
  ): Promise<unknown>;
  updateDispatchSyncStatus(
    id: string,
    status: 'pending' | 'failed' | 'synced',
    lastError?: string | null
  ): Promise<unknown>;
}

export interface DesktopSyncPurchaseOrderPort {
  updatePurchaseOrderSyncStatus(
    id: string,
    status: 'pending' | 'failed' | 'synced',
    lastError?: string | null
  ): Promise<unknown>;
}

export interface DesktopSyncExpensePort {
  updateExpenseSyncStatus(
    id: string,
    status: 'pending' | 'failed' | 'synced',
    lastError?: string | null
  ): Promise<unknown>;
}

export type DesktopSyncPorts = {
  repository: DesktopSyncRepository;
  auth: DesktopSyncAuthPort;
  settings: DesktopSyncSettingsPort;
  subscriptionPolicy: DesktopSyncSubscriptionPolicyPort;
  transfer: DesktopSyncTransferPort;
  shift: DesktopSyncShiftPort;
  delivery: DesktopSyncDeliveryPort;
  purchaseOrder: DesktopSyncPurchaseOrderPort;
  expense: DesktopSyncExpensePort;
  readTimeoutMs?: () => number;
};

const DEFAULT_SYNC_TIMEOUT_MS = 300_000;

function asString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeServerCommissionRows(value: unknown): DesktopSalePersonnelCommission[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return null;
      }
      const row = entry as Record<string, unknown>;
      const productId = asString(row.product_id ?? row.productId);
      const productName = asString(row.product_name ?? row.productName) ?? productId;
      const personnelName = asString(row.personnel_name ?? row.personnelName);
      const commissionAmount = asNumber(row.commission_amount ?? row.commissionAmount);
      if (!productId || !productName || !personnelName || commissionAmount === null) {
        return null;
      }
      const saleType = asString(row.sale_type ?? row.saleType)?.toUpperCase() === 'DELIVERY' ? 'DELIVERY' : 'PICKUP';
      return {
        productId,
        productName,
        personnelId: asString(row.personnel_id ?? row.personnelId),
        personnelName,
        personnelRole: asString(row.personnel_role ?? row.personnelRole),
        saleType,
        quantity: asNumber(row.quantity ?? row.qty) ?? 0,
        commissionRate: asNumber(row.commission_rate ?? row.commissionRate) ?? 0,
        splitPercent: asNumber(row.split_percent ?? row.splitPercent) ?? 0,
        commissionAmount: round2(commissionAmount)
      } satisfies DesktopSalePersonnelCommission;
    })
    .filter((row): row is DesktopSalePersonnelCommission => Boolean(row));
}

function getDesktopEnv(): Record<string, string | undefined> | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
}

function readSyncTimeoutMs(): number {
  const raw = Number(getDesktopEnv()?.VPOS_DESKTOP_SYNC_TIMEOUT_MS ?? DEFAULT_SYNC_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_SYNC_TIMEOUT_MS;
}

async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<T>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

export function buildDesktopSyncPullUrl(baseUrl: string, deviceId: string, since?: string | null): string {
  const params = new URLSearchParams({ device_id: deviceId });
  if (since) {
    params.set('since', since);
  }
  return `${baseUrl.replace(/\/$/, '')}/sync/pull?${params.toString()}`;
}

export function buildDesktopSyncPushRequest(
  deviceId: string,
  pending: OutboxItem[],
  lastPullToken?: string | null
): SyncPushRequest {
  return {
    device_id: deviceId,
    last_pull_token: lastPullToken ?? null,
    outbox_items: pending.map((item) => ({
      id: item.id,
      entity: item.entity,
      action: item.action,
      payload:
        item.entity === 'sale' && item.action === 'create'
          ? buildSaleOutboxPayload(item.payload as DesktopSalePayload)
          : item.payload,
      idempotency_key: item.idempotency_key,
      created_at: item.created_at
    }))
  };
}

class HttpSyncTransport {
  constructor(
    private state: DesktopAppState,
    private readonly auth: DesktopSyncAuthPort
  ) {}

  async push(
    request: SyncPushRequest
  ): Promise<{ accepted: string[]; rejected: Array<{ id: string; reason: string }>; state: DesktopAppState }> {
    const { response, state } = await this.auth.authorizedFetch(
      this.state,
      `${this.state.setup.apiBaseUrl.replace(/\/$/, '')}/sync/push`,
      {
      method: 'POST',
      body: JSON.stringify(request)
    });
    if (!response.ok) {
      throw new Error(`Sync push failed (${response.status})`);
    }
    this.state = state;
    return {
      ...(await response.json() as { accepted: string[]; rejected: Array<{ id: string; reason: string }> }),
      state
    };
  }

  async pull(
    deviceId: string,
    since?: string | null
  ): Promise<{ response: SyncPullResponse; state: DesktopAppState }> {
    const { response, state } = await this.auth.authorizedFetch(
      this.state,
      buildDesktopSyncPullUrl(this.state.setup.apiBaseUrl, deviceId, since)
    );
    if (!response.ok) {
      throw new Error(`Sync pull failed (${response.status})`);
    }
    this.state = state;
    return {
      response: (await response.json()) as SyncPullResponse,
      state
    };
  }
}

export class DesktopSyncService {
  constructor(private readonly ports: DesktopSyncPorts) {}

  private async ensureMissingTransferShiftOutboxRows(): Promise<void> {
    const outboxRows = await this.ports.repository.listOutboxItems();
    const missingShiftIds = new Set(
      outboxRows
        .filter((row) => {
          if (row.entity !== 'transfer' || row.status !== 'failed') {
            return false;
          }
          const reason = row.last_error ?? '';
          return (
            /^Shift .+ (?:not found|is not OPEN)$/.test(reason) ||
            reason === 'Transfer requires an OPEN shift'
          );
        })
        .map((row) => asString(row.payload?.shift_id ?? row.payload?.shiftId))
        .filter((shiftId): shiftId is string => Boolean(shiftId))
    );
    if (missingShiftIds.size === 0) {
      return;
    }

    const shiftRows = await this.ports.repository.listMasterData('desktop_shift');
    for (const row of shiftRows) {
      let shift: DesktopShiftRecord;
      try {
        shift = JSON.parse(row.payload) as DesktopShiftRecord;
      } catch {
        continue;
      }
      if (!missingShiftIds.has(shift.id)) {
        continue;
      }

      const outboxId = `outbox-${shift.id}`;
      await this.ports.repository.enqueueOutboxItem({
        id: outboxId,
        entity: 'shift',
        action: 'open',
        payload: {
          id: shift.id,
          branch_id: shift.branchId,
          location_id: shift.locationId,
          user_id: shift.userId,
          opening_cash: shift.openingCash,
          opening_cash_denominations: shift.openingCashDenominations ?? null,
          opening_inventory_snapshot: shift.openingInventorySnapshot,
          status: 'open',
          opened_at: shift.openedAt
        },
        idempotency_key: `desktop-shift-open:${shift.id}:repair`,
        created_at: shift.openedAt
      });
      await this.ports.repository.markOutboxStatus(outboxId, 'pending' as OutboxItem['status']);
    }
  }

  private async ensureFailedPettyCashShiftEntryOutboxRows(): Promise<Set<string>> {
    const outboxRows = await this.ports.repository.listOutboxItems();
    const failedPettyCashRows = outboxRows.filter(isInsufficientPettyCashBalanceFailure);
    if (failedPettyCashRows.length === 0) {
      return new Set();
    }

    const [shiftCashRows, shiftRows, expenseRows] = await Promise.all([
      this.ports.repository.listMasterData('desktop_shift_cash'),
      this.ports.repository.listMasterData('desktop_shift'),
      this.ports.repository.listMasterData('desktop_expense')
    ]);
    const repairPlan = planPettyCashBalanceRepairs({
      failedRows: failedPettyCashRows,
      shiftCashRows,
      shiftRows,
      expenseRows
    });
    for (const entry of repairPlan.shiftCashEntriesToRequeue) {

      const outboxId = `outbox-${entry.id}`;
      await this.ports.repository.enqueueOutboxItem({
        id: outboxId,
        entity: 'shift_cash_entry',
        action: 'create',
        payload: {
          id: entry.id,
          shift_id: entry.shiftId,
          direction: entry.direction,
          amount: Number(entry.amount),
          notes: entry.notes ?? null,
          created_at: entry.createdAt
        },
        idempotency_key: `desktop-shift-cash:${entry.id}:repair`,
        created_at: entry.createdAt
      });
      await this.ports.repository.markOutboxStatus(outboxId, 'pending' as OutboxItem['status']);
    }

    return repairPlan.repairableOutboxIds;
  }

  private async ensureOfflineCustomerOutboxRows(): Promise<void> {
    const customerRows = await this.ports.repository.listMasterData('customer');
    if (customerRows.length === 0) {
      return;
    }

    const outboxRows = await this.ports.repository.listOutboxItems();
    const existingCustomerOutboxByLocalId = new Map<string, OutboxItem>();
    for (const row of outboxRows) {
      if (row.entity !== 'customer' || row.action !== 'create') {
        continue;
      }
      const outboxLocalId = row.id.replace(/^outbox-customer-/, '').trim();
      if (outboxLocalId) {
        existingCustomerOutboxByLocalId.set(outboxLocalId, row);
      }
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const localCustomerId =
        typeof payload.id === 'string'
          ? payload.id.trim()
          : typeof payload.customer_id === 'string'
            ? payload.customer_id.trim()
            : typeof payload.customerId === 'string'
              ? payload.customerId.trim()
              : '';
      if (localCustomerId) {
        existingCustomerOutboxByLocalId.set(localCustomerId, row);
      }
    }

    for (const row of customerRows) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (payload.is_local_only !== true) {
        continue;
      }
      const localCustomerId =
        typeof payload.id === 'string' && payload.id.trim()
          ? payload.id.trim()
          : row.recordId.trim();
      if (!localCustomerId) {
        continue;
      }
      const existingOutbox = existingCustomerOutboxByLocalId.get(localCustomerId);
      if (existingOutbox) {
        if (existingOutbox.status === 'synced') {
          await this.ports.repository.markOutboxStatus(
            existingOutbox.id,
            'pending' as OutboxItem['status']
          );
        }
        continue;
      }
      await this.ports.repository.enqueueOutboxItem({
        id: `outbox-customer-${localCustomerId}`,
        entity: 'customer',
        action: 'create',
        payload: {
          ...payload,
          id: localCustomerId,
          customer_id: localCustomerId,
          customerId: localCustomerId
        },
        idempotency_key: `idem-customer-${localCustomerId}`,
        created_at: row.updatedAt || new Date().toISOString()
      });
    }
  }

  private async applyPullChanges(changes: SyncPullResponse['changes']): Promise<void> {
    if (!Array.isArray(changes) || changes.length === 0) {
      return;
    }

    for (const change of changes) {
      if (change.entity === 'entitlement_policy') {
        await this.ports.subscriptionPolicy.applyRemotePayload(
          change.payload,
          change.updated_at,
          'sync_pull'
        );
      }
    }

    const saleRows = await this.ports.repository.listSales();
    const salesById = new Map(saleRows.map((sale) => [sale.id, sale] as const));

    for (const change of changes) {
      if (change.entity !== 'sale' || change.action !== 'create') {
        continue;
      }

      const payload = (change.payload ?? {}) as Record<string, unknown>;
      const saleId =
        typeof payload.id === 'string'
          ? payload.id
          : typeof payload.sale_id === 'string'
            ? payload.sale_id
            : null;
      if (!saleId) {
        continue;
      }

      const localSale = salesById.get(saleId);
      if (!localSale) {
        continue;
      }

      const serverSaleResult =
        payload.server_sale_result && typeof payload.server_sale_result === 'object'
          ? (payload.server_sale_result as Record<string, unknown>)
          : null;
      const serverReceiptNumber =
        serverSaleResult && typeof serverSaleResult.receipt_number === 'string'
          ? serverSaleResult.receipt_number.trim()
          : '';
      const serverCommissions = normalizeServerCommissionRows(serverSaleResult?.commissions);
      const hasServerCommissionResult =
        Boolean(serverSaleResult) &&
        (
          'commission_total' in (serverSaleResult as Record<string, unknown>) ||
          'commissionTotal' in (serverSaleResult as Record<string, unknown>) ||
          Array.isArray((serverSaleResult as Record<string, unknown>).commissions)
        );
      const serverCommissionTotal =
        asNumber(serverSaleResult?.commission_total) ??
        round2(serverCommissions.reduce((sum, row) => sum + row.commissionAmount, 0));

      const nextSale: DesktopSaleRecord = {
        ...localSale,
        payload: hasServerCommissionResult
          ? {
              ...localSale.payload,
              commissionSplitMode: 'EQUAL',
              commissionTotal: serverCommissionTotal,
              commissions: serverCommissions
            }
          : localSale.payload,
        syncStatus: 'synced',
        receiptNumber: serverReceiptNumber || localSale.receiptNumber,
        updatedAt: new Date().toISOString()
      };

      await this.ports.repository.saveSale(nextSale);
      salesById.set(saleId, nextSale);
    }

    for (const change of changes) {
      if (change.entity !== 'customer' || change.action !== 'create') {
        continue;
      }

      const payload = (change.payload ?? {}) as Record<string, unknown>;
      const localCustomerId =
        typeof payload.id === 'string'
          ? payload.id.trim()
          : typeof payload.customer_id === 'string'
            ? payload.customer_id.trim()
            : typeof payload.customerId === 'string'
              ? payload.customerId.trim()
              : '';
      const serverResult =
        payload.server_customer_result && typeof payload.server_customer_result === 'object'
          ? (payload.server_customer_result as Record<string, unknown>)
          : null;
      const serverCustomerId =
        serverResult && typeof serverResult.id === 'string'
          ? serverResult.id.trim()
          : serverResult && typeof serverResult.customer_id === 'string'
            ? serverResult.customer_id.trim()
            : '';

      if (!localCustomerId || !serverCustomerId || localCustomerId === serverCustomerId || !serverResult) {
        continue;
      }

      const localCustomerRows = await this.ports.repository.listMasterData('customer');
      const localCustomerRow = localCustomerRows.find((row) => row.recordId === localCustomerId) ?? null;

      const sales = await this.ports.repository.listSales();
      for (const sale of sales) {
        if ((sale.payload.customerId ?? '').trim() !== localCustomerId) {
          continue;
        }
        await this.ports.repository.saveSale({
          ...sale,
          payload: {
            ...sale.payload,
            customerId: serverCustomerId
          },
          updatedAt: new Date().toISOString()
        });
      }

      const outboxRows = await this.ports.repository.listOutboxItems();
      for (const row of outboxRows) {
        if (row.status === 'synced') {
          continue;
        }
        const rowCustomerId =
          typeof row.payload?.customer_id === 'string'
            ? row.payload.customer_id.trim()
            : typeof row.payload?.customerId === 'string'
              ? row.payload.customerId.trim()
              : '';
        if (rowCustomerId !== localCustomerId) {
          continue;
        }
        await this.ports.repository.updateOutboxPayload(row.id, {
          ...row.payload,
          customer_id: serverCustomerId,
          customerId: serverCustomerId
        });
      }

      const nextPayload = {
        ...serverResult,
        address:
          typeof serverResult.address === 'string'
            ? serverResult.address
            : (() => {
                if (!localCustomerRow) {
                  return null;
                }
                try {
                  const current = JSON.parse(localCustomerRow.payload) as Record<string, unknown>;
                  return typeof current.address === 'string' ? current.address : null;
                } catch {
                  return null;
                }
              })(),
        contactNumber:
          typeof serverResult.contactNumber === 'string'
            ? serverResult.contactNumber
            : (() => {
                if (!localCustomerRow) {
                  return null;
                }
                try {
                  const current = JSON.parse(localCustomerRow.payload) as Record<string, unknown>;
                  return typeof current.contactNumber === 'string' ? current.contactNumber : null;
                } catch {
                  return null;
                }
              })(),
        gas:
          typeof serverResult.gas === 'string'
            ? serverResult.gas
            : (() => {
                if (!localCustomerRow) {
                  return null;
                }
                try {
                  const current = JSON.parse(localCustomerRow.payload) as Record<string, unknown>;
                  return typeof current.gas === 'string' ? current.gas : null;
                } catch {
                  return null;
                }
              })(),
        province:
          typeof serverResult.province === 'string'
            ? serverResult.province
            : (() => {
                if (!localCustomerRow) {
                  return null;
                }
                try {
                  const current = JSON.parse(localCustomerRow.payload) as Record<string, unknown>;
                  return typeof current.province === 'string' ? current.province : null;
                } catch {
                  return null;
                }
              })(),
        city:
          typeof serverResult.city === 'string'
            ? serverResult.city
            : (() => {
                if (!localCustomerRow) {
                  return null;
                }
                try {
                  const current = JSON.parse(localCustomerRow.payload) as Record<string, unknown>;
                  return typeof current.city === 'string' ? current.city : null;
                } catch {
                  return null;
                }
              })(),
        is_local_only: false
      };
      await this.ports.repository.upsertMasterDataRows([
        {
          entity: 'customer',
          recordId: serverCustomerId,
          payload: JSON.stringify(nextPayload),
          updatedAt: change.updated_at || new Date().toISOString()
        }
      ]);
      await this.ports.repository.replaceMasterDataEntity(
        'customer',
        (await this.ports.repository.listMasterData('customer')).filter((row) => row.recordId !== localCustomerId)
      );
    }

    for (const change of changes) {
      if (change.entity !== 'lending' || change.action !== 'create') {
        continue;
      }

      const payload = (change.payload ?? {}) as Record<string, unknown>;
      const localLendingId =
        typeof payload.id === 'string'
          ? payload.id.trim()
          : typeof payload.lending_id === 'string'
            ? payload.lending_id.trim()
            : '';
      const serverResult =
        payload.server_lending_result && typeof payload.server_lending_result === 'object'
          ? (payload.server_lending_result as Record<string, unknown>)
          : null;
      const serverLendingId =
        serverResult && typeof serverResult.lending_id === 'string'
          ? serverResult.lending_id.trim()
          : '';

      if (!localLendingId || !serverLendingId || localLendingId === serverLendingId) {
        continue;
      }

      const outboxRows = await this.ports.repository.listOutboxItems();
      for (const row of outboxRows) {
        if (row.entity !== 'lending_return' || row.status === 'synced') {
          continue;
        }
        const rowLendingId =
          typeof row.payload?.lending_id === 'string'
            ? row.payload.lending_id.trim()
            : typeof row.payload?.lendingId === 'string'
              ? row.payload.lendingId.trim()
              : '';
        if (rowLendingId !== localLendingId) {
          continue;
        }
        await this.ports.repository.updateOutboxPayload(row.id, {
          ...row.payload,
          lending_id: serverLendingId,
          lendingId: serverLendingId
        });
      }

      const migrateEntity = async (entity: 'lending' | 'lending_detail'): Promise<void> => {
        const rows = await this.ports.repository.listMasterData(entity);
        const localRow = rows.find((row) => row.recordId === localLendingId) ?? null;
        if (!localRow) {
          return;
        }
        let nextPayload: Record<string, unknown>;
        try {
          nextPayload = JSON.parse(localRow.payload) as Record<string, unknown>;
        } catch {
          nextPayload = {};
        }
        nextPayload = {
          ...nextPayload,
          id: serverLendingId,
          lending_id: serverLendingId,
          lendingId: serverLendingId,
          status:
            (typeof serverResult?.status === 'string' && serverResult.status.trim()) ||
            (typeof nextPayload.status === 'string' && nextPayload.status.trim()) ||
            'OPEN'
        };
        await this.ports.repository.upsertMasterDataRows([
          {
            entity,
            recordId: serverLendingId,
            payload: JSON.stringify(nextPayload),
            updatedAt: change.updated_at || new Date().toISOString()
          }
        ]);
        await this.ports.repository.replaceMasterDataEntity(
          entity,
          (await this.ports.repository.listMasterData(entity)).filter((row) => row.recordId !== localLendingId)
        );
      };

      await migrateEntity('lending');
      await migrateEntity('lending_detail');
    }

    for (const change of changes) {
      if (change.entity !== 'inventory_balance') {
        continue;
      }
      const payload = (change.payload ?? {}) as Record<string, unknown>;
      const locationId = asString(payload.locationId) ?? asString(payload.location_id);
      const productId = asString(payload.productId) ?? asString(payload.product_id);
      const explicitRecordId = asString(payload.id);
      const recordId =
        explicitRecordId ?? (locationId && productId ? `${locationId}:${productId}` : null);
      if (!recordId || !locationId || !productId) {
        continue;
      }

      await this.ports.repository.upsertMasterDataRows([
        {
          entity: 'inventory_balance',
          recordId,
          payload: JSON.stringify({
            ...payload,
            id: recordId,
            locationId,
            productId
          }),
          updatedAt: change.updated_at || new Date().toISOString()
        }
      ]);
    }
  }

  private async updateLinkedSaleStatus(
    row: { entity: string; action: string; payload?: Record<string, unknown> | null; id: string },
    syncStatus: DesktopSaleRecord['syncStatus']
  ): Promise<void> {
    const saleId =
      row.entity === 'sale'
        ? typeof row.payload?.id === 'string'
          ? row.payload.id
          : row.id.replace(/^outbox-/, '')
        : typeof row.payload?.sale_id === 'string'
          ? row.payload.sale_id
          : typeof row.payload?.saleId === 'string'
            ? row.payload.saleId
            : null;

    if (!saleId) {
      return;
    }

    const rows = await this.ports.repository.listSales();
    const sale = rows.find((entry) => entry.id === saleId);
    if (!sale) {
      return;
    }

    const nextSale: DesktopSaleRecord = {
      ...sale,
      syncStatus,
      updatedAt: new Date().toISOString(),
      returns:
        row.entity === 'sale_return'
          ? (sale.returns ?? []).map((entry, index, list) =>
              index === list.length - 1 && entry.status === 'pending'
                ? { ...entry, status: syncStatus }
                : entry
            )
          : sale.returns
    };

    await this.ports.repository.saveSale(nextSale);
  }

  private async updateLinkedDesktopRecordStatus(
    row: { entity: string; action: string; payload?: Record<string, unknown> | null },
    syncStatus: 'pending' | 'failed' | 'synced',
    lastError?: string | null
  ): Promise<void> {
    if (row.entity === 'transfer') {
      const transferId =
        typeof row.payload?.id === 'string'
          ? row.payload.id
          : null;
      if (transferId) {
        await this.ports.transfer.updateTransferSyncStatus(transferId, syncStatus, lastError);
      }
      return;
    }

    if (row.entity === 'shift') {
      const shiftId = typeof row.payload?.id === 'string' ? row.payload.id : null;
      if (shiftId) {
        await this.ports.shift.updateShiftSyncStatus(shiftId, syncStatus, lastError);
      }
      return;
    }

    if (row.entity === 'shift_cash_entry') {
      const entryId = typeof row.payload?.id === 'string' ? row.payload.id : null;
      if (entryId) {
        await this.ports.shift.updateShiftCashSyncStatus(entryId, syncStatus, lastError);
      }
      return;
    }

    if (row.entity === 'delivery_order') {
      const orderId =
        typeof row.payload?.id === 'string'
          ? row.payload.id
          : null;
      if (orderId) {
        await this.ports.delivery.updateDeliverySyncStatus(orderId, syncStatus, lastError);
      }
      return;
    }

    if (
      row.entity === 'purchase_order' ||
      row.entity === 'purchase_order_submit' ||
      row.entity === 'purchase_order_receive' ||
      row.entity === 'purchase_order_pullout' ||
      row.entity === 'purchase_order_delivery' ||
      row.entity === 'purchase_order_complete' ||
      row.entity === 'purchase_order_cancel' ||
      row.entity === 'purchase_order_attachment'
    ) {
      const purchaseOrderId =
        typeof row.payload?.purchase_order_id === 'string'
          ? row.payload.purchase_order_id
          : typeof row.payload?.purchaseOrderId === 'string'
            ? row.payload.purchaseOrderId
            : typeof row.payload?.id === 'string'
              ? row.payload.id
              : null;
      if (purchaseOrderId) {
        await this.ports.purchaseOrder.updatePurchaseOrderSyncStatus(
          purchaseOrderId,
          syncStatus,
          lastError
        );
      }
      return;
    }

    if (row.entity === 'sale_dispatch_status') {
      const saleId = typeof row.payload?.sale_id === 'string' ? row.payload.sale_id : null;
      if (saleId) {
        await this.ports.delivery.updateDispatchSyncStatus(saleId, syncStatus, lastError);
      }
      return;
    }

    if (row.entity === 'petty_cash') {
      const expenseId = typeof row.payload?.id === 'string' ? row.payload.id : null;
      if (expenseId) {
        await this.ports.expense.updateExpenseSyncStatus(expenseId, syncStatus, lastError);
      }
    }
  }

  async runSync(
    state: DesktopAppState,
    deviceId: string
  ): Promise<DesktopSyncRunResult> {
    const syncedRows: OutboxItem[] = [];
    try {
      const timeoutMs = this.ports.readTimeoutMs?.() ?? readSyncTimeoutMs();
      return await withTimeout(async () => {
        const policyCheck = await this.refreshSubscriptionPolicy(state);
        const transport = new HttpSyncTransport(policyCheck.state, this.ports.auth);
        await this.ensureOfflineCustomerOutboxRows();
        await this.ensureMissingTransferShiftOutboxRows();
        const repairedPettyCashIds = await this.ensureFailedPettyCashShiftEntryOutboxRows();
        const rows = await this.ports.repository.listOutboxItems();
        const pending = rows
          .filter((row) => {
            if (row.status === 'pending') {
              return true;
            }
            if (row.status !== 'failed') {
              return false;
            }
            const isUnrepairedPettyCashBalanceFailure =
              isInsufficientPettyCashBalanceFailure(row) && !repairedPettyCashIds.has(row.id);
            return !isUnrepairedPettyCashBalanceFailure;
          })
          .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
        const quarantinedCount = rows.filter((row) =>
          isInsufficientPettyCashBalanceFailure(row) &&
          !repairedPettyCashIds.has(row.id)
        ).length;
        const lastPullToken = policyCheck.state.sync.lastPullToken ?? null;
        if (pending.length > 0 && !policyCheck.decision.canSyncPush) {
          if (policyCheck.decision.canSyncPull) {
            const pullResult = await transport.pull(deviceId, lastPullToken);
            await this.applyPullChanges(pullResult.response.changes);
            await this.ports.settings.saveState({
              ...pullResult.state,
              sync: {
                ...pullResult.state.sync,
                lastPullToken: pullResult.response.next_token
              }
            });
          }
          return {
            ok: false,
            message: `Sync push paused. ${policyCheck.decision.reason}`,
            timestamp: new Date().toISOString(),
            summary: summarizeDesktopSyncRows({
              syncedRows,
              unsyncedRows: rows.filter((row) => row.status === 'pending' || row.status === 'failed')
            })
          };
        }

        if (!policyCheck.decision.canSyncPull) {
          return {
            ok: false,
            message: `Sync paused. ${policyCheck.decision.reason}`,
            timestamp: new Date().toISOString(),
            summary: summarizeDesktopSyncRows({
              syncedRows,
              unsyncedRows: rows.filter((row) => row.status === 'pending' || row.status === 'failed')
            })
          };
        }

        let acceptedCount = 0;
        let rejectedCount = 0;
        const rejectedReasons: string[] = [];
        if (pending.length > 0) {
          const pushRequest = buildDesktopSyncPushRequest(deviceId, pending, lastPullToken);
          const pushResult = await transport.push(pushRequest);
          acceptedCount = pushResult.accepted.length;
          rejectedCount = pushResult.rejected.length;
          for (const acceptedId of pushResult.accepted) {
            await this.ports.repository.markOutboxStatus(acceptedId, 'synced' as OutboxItem['status']);
            const acceptedRow = pending.find((row) => row.id === acceptedId);
            if (acceptedRow) {
              syncedRows.push(acceptedRow);
              await this.updateLinkedDesktopRecordStatus(acceptedRow, 'synced');
            }
            if (
              acceptedRow &&
              (
                (acceptedRow.entity === 'sale' && acceptedRow.action === 'create') ||
                (acceptedRow.entity === 'sale_cancel' && acceptedRow.action === 'create') ||
                (acceptedRow.entity === 'sale_return' && acceptedRow.action === 'create')
              )
            ) {
              await this.updateLinkedSaleStatus(acceptedRow, 'synced');
            }
          }
          for (const rejected of pushResult.rejected) {
            if (rejected.reason.trim()) {
              rejectedReasons.push(rejected.reason.trim());
            }
            await this.ports.repository.incrementOutboxRetry(rejected.id, rejected.reason);
            const rejectedRow = pending.find((row) => row.id === rejected.id);
            if (rejectedRow) {
              await this.updateLinkedDesktopRecordStatus(rejectedRow, 'failed', rejected.reason);
            }
            if (
              rejectedRow &&
              (
                (rejectedRow.entity === 'sale' && rejectedRow.action === 'create') ||
                (rejectedRow.entity === 'sale_cancel' && rejectedRow.action === 'create') ||
                (rejectedRow.entity === 'sale_return' && rejectedRow.action === 'create')
              )
            ) {
              await this.updateLinkedSaleStatus(rejectedRow, 'failed');
            }
          }
        }
        const pullResult = await transport.pull(deviceId, lastPullToken);
        await this.applyPullChanges(pullResult.response.changes);
        await this.ports.settings.saveState({
          ...pullResult.state,
          sync: {
            ...pullResult.state.sync,
            lastPullToken: pullResult.response.next_token
          }
        });
        const needsReviewCount = quarantinedCount + rejectedCount;
        const remainingRows = await this.ports.repository.listOutboxItems();
        const quarantinedReasons = rows
          .filter((row) => isInsufficientPettyCashBalanceFailure(row) && !repairedPettyCashIds.has(row.id))
          .map((row) => row.last_error?.trim() ?? '')
          .filter(Boolean);
        const uniqueReviewReasons = [...new Set([...rejectedReasons, ...quarantinedReasons])];
        const reasonSummary = uniqueReviewReasons.length > 0
          ? ` ${uniqueReviewReasons.slice(0, 3).join(' | ')}`
          : '';
        return {
          ok: needsReviewCount === 0,
          message: needsReviewCount > 0
            ? `Sync needs attention. ${acceptedCount} ${acceptedCount === 1 ? 'item was' : 'items were'} synced; ${needsReviewCount} ${needsReviewCount === 1 ? 'item needs' : 'items need'} review.${reasonSummary} Correct the issue, then sync again.`
            : pending.length > 0
              ? `Sync finished. ${acceptedCount} queued desktop ${acceptedCount === 1 ? 'item was' : 'items were'} synced.`
              : 'Initial sync check finished successfully.',
          timestamp: new Date().toISOString(),
          summary: summarizeDesktopSyncRows({
            syncedRows,
            unsyncedRows: remainingRows.filter((row) => row.status === 'pending' || row.status === 'failed')
          })
        };
      }, timeoutMs, `Desktop sync timed out after ${timeoutMs}ms.`);
    } catch (error) {
      const remainingRows = await this.ports.repository.listOutboxItems().catch(() => []);
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'Unable to complete desktop sync.',
        timestamp: new Date().toISOString(),
        summary: summarizeDesktopSyncRows({
          syncedRows,
          unsyncedRows: remainingRows.filter((row) => row.status === 'pending' || row.status === 'failed')
        })
      };
    }
  }

  async previewOffline(): Promise<DesktopSyncRunResult> {
    return {
      ok: true,
      message: 'Desktop offline queue is ready. Full local outbox persistence is now available.',
      timestamp: new Date().toISOString(),
      summary: summarizeDesktopSyncRows({ syncedRows: [], unsyncedRows: [] })
    };
  }

  private async refreshSubscriptionPolicy(
    state: DesktopAppState
  ): Promise<{ state: DesktopAppState; decision: DesktopSubscriptionPolicyDecision }> {
    let nextState = state;
    try {
      const { response, state: refreshedState } = await this.ports.auth.authorizedFetch(
        state,
        `${state.setup.apiBaseUrl.replace(/\/$/, '')}/platform/entitlements/current`
      );
      nextState = refreshedState;
      if (response.ok) {
        const payload = (await response.json()) as Record<string, unknown>;
        await this.ports.subscriptionPolicy.applyRemotePayload(payload, undefined, 'sync_check');
      }
    } catch (error) {
      if (!this.ports.subscriptionPolicy.isSubscriptionEndedError(error)) {
        throw error;
      }
    }

    return {
      state: nextState,
      decision: await this.ports.subscriptionPolicy.evaluate()
    };
  }
}
