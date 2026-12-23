import { ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { SyncPullResponse, SyncPushRequest, SyncPushResult } from '@vpos/shared-types';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { SalesService, type SalePostResponse } from '../sales/sales.service';
import {
  CustomerPaymentsService,
  type CustomerPaymentRecord
} from '../customer-payments/customer-payments.service';
import { MasterDataService, type CreateCustomer, type CustomerRecord } from '../master-data/master-data.service';
import { LendingService, type LendingDetailRecord } from '../lending/lending.service';
import {
  LpgItemActionsService,
  type LpgItemServiceActionRecord
} from '../lpg-item-actions/lpg-item-actions.service';
import { TransfersService, type TransferRecord } from '../transfers/transfers.service';
import {
  PurchaseOrdersService,
  type PurchaseOrderPulloutReason,
  type PurchaseOrderRecord
} from '../purchase-orders/purchase-orders.service';
import { VcardService } from '../vcard/vcard.service';
import { TenantDatasourceRouterService } from '../../common/tenant-datasource-router.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { DeliveryService, type DeliveryOrderRecord } from '../delivery/delivery.service';

export interface SyncReviewRecord {
  id: string;
  company_id: string;
  outbox_id: string;
  entity: string;
  reason: string;
  payload: Record<string, unknown>;
  status: 'OPEN' | 'RESOLVED';
  attempt_count?: number;
  last_attempt_at?: string;
  created_at: string;
  resolved_at?: string;
}

type IdempotencyReplayDecision =
  | { status: 'accepted' }
  | { status: 'rejected'; reason: string; review_id?: string };

type SyncReviewPersistenceRow = {
  id: unknown;
  companyId: unknown;
  outboxId: unknown;
  entity: unknown;
  reason: unknown;
  payload: unknown;
  status: unknown;
  attemptCount?: unknown;
  lastAttemptAt?: unknown;
  createdAt: unknown;
  resolvedAt?: unknown;
};

type SyncReviewPersistenceClient = {
  upsert: (args: Record<string, unknown>) => Promise<SyncReviewPersistenceRow>;
  findFirst: (args: Record<string, unknown>) => Promise<SyncReviewPersistenceRow | null>;
  findMany: (args: Record<string, unknown>) => Promise<SyncReviewPersistenceRow[]>;
  update: (args: Record<string, unknown>) => Promise<SyncReviewPersistenceRow>;
  updateMany?: (args: Record<string, unknown>) => Promise<unknown>;
};

type SyncEntityMapPersistenceRow = {
  localId: unknown;
  serverId: unknown;
  payload: unknown;
  updatedAt: unknown;
};

type SyncEntityMapPersistenceClient = {
  findMany: (args: Record<string, unknown>) => Promise<SyncEntityMapPersistenceRow[]>;
  upsert?: (args: Record<string, unknown>) => Promise<unknown>;
};

@Injectable()
export class SyncService {
  private readonly idempotencyKeys = new Set<string>();
  private readonly changesByCompany = new Map<string, SyncPullResponse['changes']>();
  private readonly reviews = new Map<string, SyncReviewRecord>();
  private readonly customerPaymentCursorByDevice = new Map<string, string>();
  private readonly inventoryByCompany = new Map<string, Map<string, { qty_full: number; qty_empty: number }>>();
  private readonly deliveryOrdersByCompany = new Map<
    string,
    Map<string, { status: DeliveryStatus; orderType: 'PICKUP' | 'DELIVERY' }>
  >();
  private readonly shiftsByCompany = new Map<string, Map<string, ShiftState>>();
  private readonly appliedShiftCashEntryIdsByCompany = new Map<string, Set<string>>();
  private readonly pettyCashByCompany = new Map<string, PettyCashEntryRecord[]>();
  private readonly cylindersByCompany = new Map<
    string,
    Map<string, { status: 'FULL' | 'EMPTY' | 'DAMAGED' | 'JUNKED' | 'DISPOSED' | 'LOST'; locationId: string }>
  >();

  constructor(
    @Optional() private readonly salesService?: SalesService,
    @Optional() private readonly customerPaymentsService?: CustomerPaymentsService,
    @Optional() private readonly masterDataService?: MasterDataService,
    @Optional() private readonly lendingService?: LendingService,
    @Optional() private readonly lpgItemActionsService?: LpgItemActionsService,
    @Optional() private readonly transfersService?: TransfersService,
    @Optional() private readonly purchaseOrdersService?: PurchaseOrdersService,
    @Optional() private readonly vcardService?: VcardService,
    @Optional() private readonly tenantRouter?: TenantDatasourceRouterService,
    @Optional() private readonly entitlementsService?: EntitlementsService,
    @Optional() private readonly deliveryService?: DeliveryService
  ) {}

  async push(
    companyId: string,
    request: SyncPushRequest,
    actorUserId?: string
  ): Promise<SyncPushResult> {
    const accepted: string[] = [];
    const rejected: Array<{ id: string; reason: string; review_id?: string }> = [];
    const lendingIdMap = new Map<string, string>();
    const customerIdMap = await this.loadCustomerIdMap(companyId, request.outbox_items);

    this.ensureCompanyState(companyId);

    const orderedItems = [...request.outbox_items].sort((left, right) => {
      const priorityDiff = this.outboxPriority(left) - this.outboxPriority(right);
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      const leftCreatedAt = this.asString(left.created_at) ?? '';
      const rightCreatedAt = this.asString(right.created_at) ?? '';
      if (leftCreatedAt !== rightCreatedAt) {
        return leftCreatedAt.localeCompare(rightCreatedAt);
      }
      return left.id.localeCompare(right.id);
    });

    for (const item of orderedItems) {
      const persistenceIdempotencyKey = this.resolveOutboxIdempotencyKey(item);
      const idemKey = this.companyScopedKey(companyId, persistenceIdempotencyKey);
      const requestHash = this.hashOutboxItem(item);
      const syncedItem =
        customerIdMap.size > 0
          ? {
              ...item,
              payload: this.remapCustomerReferencesInPayload(companyId, item.payload, customerIdMap)
            }
          : item;
      const persistedDecision = await this.lookupPersistedIdempotencyDecision(
        companyId,
        persistenceIdempotencyKey,
        requestHash,
        syncedItem.payload
      );
      if (persistedDecision) {
        if (persistedDecision.status === 'accepted') {
          accepted.push(item.id);
          await this.closeReviewForAcceptedOutbox(companyId, item.id);
        } else {
          rejected.push({
            id: item.id,
            reason: persistedDecision.reason,
            ...(persistedDecision.review_id ? { review_id: persistedDecision.review_id } : {})
          });
        }
        continue;
      }

      if (this.idempotencyKeys.has(idemKey)) {
        accepted.push(item.id);
        await this.closeReviewForAcceptedOutbox(companyId, item.id);
        continue;
      }

      const forceConflict = item.payload.force_conflict === true || item.payload.stock_shortage === true;
      if (forceConflict) {
        const reason = 'Server validation failed: insufficient stock or financial mismatch';
        const reviewId = await this.createReview(companyId, item.id, item.entity, reason, item.payload);
        rejected.push({
          id: item.id,
          reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }

      const customerPosting = await this.tryPostCustomerOutbox(companyId, syncedItem);
      if (!customerPosting.ok) {
        const reviewId = await this.createReview(companyId, item.id, item.entity, customerPosting.reason, item.payload);
        rejected.push({
          id: item.id,
          reason: customerPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: customerPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const localCustomerId =
        this.asString(syncedItem.payload.customer_id ?? syncedItem.payload.customerId ?? syncedItem.payload.id) ??
        this.asString(syncedItem.id);
      if (item.entity === 'customer' && item.action === 'create' && localCustomerId && customerPosting.customer) {
        customerIdMap.set(localCustomerId, customerPosting.customer.id);
        await this.persistCustomerIdMap(companyId, localCustomerId, customerPosting.customer);
      }

      const salePosting = await this.tryPostSaleOutbox(companyId, syncedItem, actorUserId, customerIdMap);
      if (!salePosting.ok) {
        const reviewId = await this.createReview(companyId, item.id, item.entity, salePosting.reason, item.payload);
        rejected.push({
          id: item.id,
          reason: salePosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: salePosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      if (syncedItem.entity === 'sale' && syncedItem.action === 'create') {
        this.applyCashSaleToShiftState(companyId, syncedItem.payload);
      }
      const saleCancelPosting = await this.tryPostSaleCancelOutbox(companyId, item, actorUserId);
      if (!saleCancelPosting.ok) {
        const reviewId = await this.createReview(companyId, item.id, item.entity, saleCancelPosting.reason, item.payload);
        rejected.push({
          id: item.id,
          reason: saleCancelPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: saleCancelPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const saleReturnPosting = await this.tryPostSaleReturnOutbox(companyId, item, actorUserId);
      if (!saleReturnPosting.ok) {
        const reviewId = await this.createReview(companyId, item.id, item.entity, saleReturnPosting.reason, item.payload);
        rejected.push({
          id: item.id,
          reason: saleReturnPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: saleReturnPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const customerPaymentPosting = await this.tryPostCustomerPaymentOutbox(
        companyId,
        syncedItem,
        actorUserId,
        customerIdMap
      );
      if (!customerPaymentPosting.ok) {
        const reviewId = await this.createReview(
          companyId,
          item.id,
          item.entity,
          customerPaymentPosting.reason,
          item.payload
        );
        rejected.push({
          id: item.id,
          reason: customerPaymentPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: customerPaymentPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const transferPosting = await this.tryPostTransferOutbox(companyId, syncedItem, actorUserId);
      if (!transferPosting.ok) {
        const reviewId = await this.createReview(
          companyId,
          item.id,
          item.entity,
          transferPosting.reason,
          item.payload
        );
        rejected.push({
          id: item.id,
          reason: transferPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: transferPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const deliveryPosting = await this.tryPostDeliveryOutbox(
        companyId,
        syncedItem,
        actorUserId,
        request.device_id
      );
      if (!deliveryPosting.ok) {
        const reviewId = await this.createReview(
          companyId,
          item.id,
          item.entity,
          deliveryPosting.reason,
          item.payload
        );
        rejected.push({
          id: item.id,
          reason: deliveryPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: deliveryPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const purchaseOrderPosting = await this.tryPostPurchaseOrderOutbox(
        companyId,
        syncedItem,
        actorUserId
      );
      if (!purchaseOrderPosting.ok) {
        const reviewId = await this.createReview(
          companyId,
          item.id,
          item.entity,
          purchaseOrderPosting.reason,
          item.payload
        );
        rejected.push({
          id: item.id,
          reason: purchaseOrderPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: purchaseOrderPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const lendingPosting = await this.tryPostLendingOutbox(companyId, syncedItem, actorUserId, customerIdMap);
      if (!lendingPosting.ok) {
        const reviewId = await this.createReview(companyId, item.id, item.entity, lendingPosting.reason, item.payload);
        rejected.push({
          id: item.id,
          reason: lendingPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: lendingPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const localLendingId =
        this.asString(syncedItem.payload.lending_id ?? syncedItem.payload.lendingId ?? syncedItem.payload.id) ??
        this.asString(syncedItem.id);
      if (syncedItem.entity === 'lending' && syncedItem.action === 'create' && localLendingId && lendingPosting.lending) {
        lendingIdMap.set(localLendingId, lendingPosting.lending.lending_id);
      }
      const lendingReturnPosting = await this.tryPostLendingReturnOutbox(
        companyId,
        syncedItem,
        actorUserId,
        lendingIdMap
      );
      if (!lendingReturnPosting.ok) {
        const reviewId = await this.createReview(
          companyId,
          item.id,
          item.entity,
          lendingReturnPosting.reason,
          item.payload
        );
        rejected.push({
          id: item.id,
          reason: lendingReturnPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: lendingReturnPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const lpgItemActionPosting = await this.tryPostLpgItemActionOutbox(companyId, syncedItem, actorUserId);
      if (!lpgItemActionPosting.ok) {
        const reviewId = await this.createReview(
          companyId,
          item.id,
          item.entity,
          lpgItemActionPosting.reason,
          item.payload
        );
        rejected.push({
          id: item.id,
          reason: lpgItemActionPosting.reason,
          review_id: reviewId
        });
        await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
          status: 'rejected',
          reason: lpgItemActionPosting.reason,
          review_id: reviewId
        }, item.payload);
        continue;
      }
      const transferPostedServerSide =
        syncedItem.entity === 'transfer' &&
        syncedItem.action === 'create' &&
        Boolean(transferPosting.transfer);
      const deliveryPostedServerSide =
        (syncedItem.entity === 'delivery_order' || syncedItem.entity === 'sale_dispatch_status') &&
        Boolean(deliveryPosting.deliveryOrder);
      if (!transferPostedServerSide && !deliveryPostedServerSide) {
        const validation = await this.validateAndApply(
          companyId,
          syncedItem.entity,
          syncedItem.action,
          syncedItem.payload,
          {
            deviceId: request.device_id,
            actorUserId
          }
        );
        if (!validation.ok) {
          const reviewId = await this.createReview(companyId, item.id, item.entity, validation.reason, item.payload);
          rejected.push({
            id: item.id,
            reason: validation.reason,
            review_id: reviewId
          });
          await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
            status: 'rejected',
            reason: validation.reason,
            review_id: reviewId
          });
          continue;
        }
      }

      this.idempotencyKeys.add(idemKey);
      accepted.push(item.id);
      await this.closeReviewForAcceptedOutbox(companyId, item.id);
      await this.persistIdempotencyDecision(companyId, persistenceIdempotencyKey, requestHash, {
        status: 'accepted'
      }, syncedItem.payload);
      const saleCancelInventoryChanges = saleCancelPosting.ok
        ? saleCancelPosting.inventoryChanges ?? []
        : [];
      if (saleCancelInventoryChanges.length > 0) {
        const companyChanges = this.getCompanyChanges(companyId);
        companyChanges.push(...saleCancelInventoryChanges);
      }

      if (
        syncedItem.entity !== 'sale_cancel' &&
        syncedItem.entity !== 'sale_return' &&
        syncedItem.entity !== 'lpg_item_action'
      ) {
        const companyChanges = this.getCompanyChanges(companyId);
        companyChanges.push({
          entity: syncedItem.entity,
          action: syncedItem.action,
          payload: {
            ...syncedItem.payload,
            server_posted: true,
            server_posted_at: new Date().toISOString(),
            ...(salePosting.sale
              ? {
                  server_sale_posted: true,
                  server_sale_result: {
                    sale_id: salePosting.sale.sale_id,
                    receipt_number: salePosting.sale.receipt_number,
                    total_amount: salePosting.sale.total_amount,
                    final_cogs: salePosting.sale.final_cogs,
                    deposit_liability_delta: salePosting.sale.deposit_liability_delta,
                    commission_split_mode: salePosting.sale.commission_split_mode,
                    commission_total: salePosting.sale.commission_total,
                    commissions: salePosting.sale.commissions
                  }
                }
              : {}),
            ...(customerPaymentPosting.payment
              ? {
                  server_customer_payment_posted: true,
                  server_customer_payment_result: {
                    payment_id: customerPaymentPosting.payment.payment_id,
                    sale_id: customerPaymentPosting.payment.sale_id,
                    customer_id: customerPaymentPosting.payment.customer_id,
                    amount: customerPaymentPosting.payment.amount,
                    method: customerPaymentPosting.payment.method,
                    outstanding_balance:
                      customerPaymentPosting.payment.customer_outstanding_balance,
                    posted_at: customerPaymentPosting.payment.posted_at
                  }
                }
              : {}),
            ...(customerPosting.customer
              ? {
                  server_customer_posted: true,
                  server_customer_result: {
                    id: customerPosting.customer.id,
                    code: customerPosting.customer.code,
                    name: customerPosting.customer.name,
                    type: customerPosting.customer.type,
                    tier: customerPosting.customer.tier,
                    address: customerPosting.customer.address,
                    contactNumber: customerPosting.customer.contactNumber,
                    gas: customerPosting.customer.gas,
                    province: customerPosting.customer.province,
                    city: customerPosting.customer.city,
                    contractPrice: customerPosting.customer.contractPrice,
                    isActive: customerPosting.customer.isActive
                  }
                }
              : {}),
            ...(transferPosting.transfer
              ? {
                  server_transfer_posted: true,
                  server_transfer_result: {
                    transfer_id: transferPosting.transfer.id,
                    status: transferPosting.transfer.status,
                    source_location_id: transferPosting.transfer.source_location_id,
                    destination_location_id: transferPosting.transfer.destination_location_id,
                    posted_at: transferPosting.transfer.posted_at ?? transferPosting.transfer.updated_at
                  }
                }
              : {}),
            ...(purchaseOrderPosting.purchaseOrder
              ? {
                  server_purchase_order_posted: true,
                  server_purchase_order_result: {
                    purchase_order_id: purchaseOrderPosting.purchaseOrder.id,
                    po_number: purchaseOrderPosting.purchaseOrder.po_number,
                    status: purchaseOrderPosting.purchaseOrder.status,
                    updated_at: purchaseOrderPosting.purchaseOrder.updated_at
                  }
                }
              : {}),
            ...(lendingPosting.lending
              ? {
                  server_lending_posted: true,
                  server_lending_result: {
                    lending_id: lendingPosting.lending.lending_id,
                    sale_id: lendingPosting.lending.sale_id,
                    customer_id: lendingPosting.lending.customer_id,
                    status: lendingPosting.lending.status,
                    total_quantity_lent: lendingPosting.lending.total_quantity_lent
                  }
                }
              : {}),
            ...(lendingReturnPosting.lending
              ? {
                  server_lending_return_posted: true,
                  server_lending_return_result: {
                    lending_id: lendingReturnPosting.lending.lending_id,
                    sale_id: lendingReturnPosting.lending.sale_id,
                    status: lendingReturnPosting.lending.status,
                    total_quantity_returned: lendingReturnPosting.lending.total_quantity_returned
                  }
                }
              : {}),
            ...(deliveryPosting.deliveryOrder
              ? {
                  server_delivery_order_posted: true,
                  server_delivery_order_result: {
                    delivery_order_id: deliveryPosting.deliveryOrder.id,
                    sale_id: deliveryPosting.deliveryOrder.sale_id ?? null,
                    status: deliveryPosting.deliveryOrder.status,
                    order_type: deliveryPosting.deliveryOrder.order_type,
                    personnel: deliveryPosting.deliveryOrder.personnel
                  }
                }
              : {})
          },
          updated_at: new Date().toISOString()
        });
        if (salePosting.inventoryChanges?.length) {
          companyChanges.push(...salePosting.inventoryChanges);
        }
      }
    }

    return { accepted, rejected };
  }

  async pull(
    companyId: string,
    since: string | undefined,
    deviceId?: string
  ): Promise<SyncPullResponse> {
    this.ensureCompanyState(companyId);
    const parsed = Number.parseInt(since ?? '0', 10);
    const offset = Number.isNaN(parsed) ? 0 : Math.max(parsed, 0);
    const companyChanges = this.getCompanyChanges(companyId);
    const changes = companyChanges.slice(offset);
    const customerPaymentChanges = await this.collectCustomerPaymentPullChanges(companyId, deviceId);
    const customerMappingChanges = await this.collectCustomerMappingPullChanges(companyId);
    const openReviews = await this.listReviews(companyId, { status: 'OPEN', limit: 500 });
    const conflicts = openReviews
      .map((review) => ({
        id: review.id,
        entity: review.entity,
        reason: review.reason,
        payload: review.payload
      }));

    return {
      changes: [...changes, ...customerPaymentChanges, ...customerMappingChanges],
      conflicts,
      next_token: String(companyChanges.length)
    };
  }

  async resolveReview(companyId: string, reviewId: string, resolution: string): Promise<SyncReviewRecord> {
    const client = await this.getSyncReviewClient(companyId);
    if (client) {
      const existing = await client.findFirst({ where: { id: reviewId, companyId } });
      if (!existing) {
        throw new NotFoundException('Review not found');
      }
      const payload = this.asObject(existing.payload);
      const updated = await client.update({
        where: { id: reviewId },
        data: {
          status: 'RESOLVED',
          resolvedAt: new Date(),
          payload: { ...payload, resolution }
        }
      });
      const review = this.mapSyncReviewRow(updated);
      this.reviews.set(review.id, review);
      return review;
    }

    const review = this.reviews.get(reviewId);
    if (!review) {
      throw new NotFoundException('Review not found');
    }
    if (review.company_id !== companyId) {
      throw new ForbiddenException('Review does not belong to tenant');
    }

    review.status = 'RESOLVED';
    review.resolved_at = new Date().toISOString();
    review.payload = { ...review.payload, resolution };
    return review;
  }

  getReview(companyId: string, reviewId: string): SyncReviewRecord | undefined {
    const review = this.reviews.get(reviewId);
    if (!review || review.company_id !== companyId) {
      return undefined;
    }
    return review;
  }

  async listReviews(
    companyId: string,
    filter?: { status?: 'OPEN' | 'RESOLVED'; limit?: number }
  ): Promise<SyncReviewRecord[]> {
    this.ensureCompanyState(companyId);
    const status = filter?.status;
    const limit = Number.isFinite(Number(filter?.limit))
      ? Math.min(Math.max(Number(filter?.limit), 1), 500)
      : 200;

    const client = await this.getSyncReviewClient(companyId);
    if (client) {
      const rows = await client.findMany({
        where: { companyId, ...(status ? { status } : {}) },
        orderBy: { lastAttemptAt: 'desc' },
        take: limit
      });
      return rows.map((row) => this.mapSyncReviewRow(row));
    }

    return [...this.reviews.values()]
      .filter((review) => review.company_id === companyId)
      .filter((review) => (status ? review.status === status : true))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  getPettyCashEntries(
    companyId: string,
    filter?: { shift_id?: string; since?: string; until?: string }
  ): PettyCashEntryRecord[] {
    this.ensureCompanyState(companyId);
    const companyEntries = this.pettyCashByCompany.get(companyId) ?? [];
    return companyEntries
      .filter((entry) => {
        if (filter?.shift_id && entry.shift_id !== filter.shift_id) {
          return false;
        }
        if (filter?.since && entry.posted_at < filter.since) {
          return false;
        }
        if (filter?.until && entry.posted_at > filter.until) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.posted_at.localeCompare(a.posted_at));
  }

  getPettyCashSummary(
    companyId: string,
    filter?: { since?: string; until?: string }
  ): {
    total_in: number;
    total_out: number;
    net: number;
    entry_count: number;
    by_category: Array<{ category_code: string; total_in: number; total_out: number; net: number }>;
    by_shift: Array<{ shift_id: string; total_in: number; total_out: number; net: number }>;
  } {
    const entries = this.getPettyCashEntries(companyId, { since: filter?.since, until: filter?.until });
    let totalIn = 0;
    let totalOut = 0;
    const byCategory = new Map<string, { total_in: number; total_out: number }>();
    const byShift = new Map<string, { total_in: number; total_out: number }>();

    for (const entry of entries) {
      if (entry.direction === 'IN') {
        totalIn += entry.amount;
      } else {
        totalOut += entry.amount;
      }

      const cat = byCategory.get(entry.category_code) ?? { total_in: 0, total_out: 0 };
      if (entry.direction === 'IN') {
        cat.total_in += entry.amount;
      } else {
        cat.total_out += entry.amount;
      }
      byCategory.set(entry.category_code, cat);

      const shift = byShift.get(entry.shift_id) ?? { total_in: 0, total_out: 0 };
      if (entry.direction === 'IN') {
        shift.total_in += entry.amount;
      } else {
        shift.total_out += entry.amount;
      }
      byShift.set(entry.shift_id, shift);
    }

    return {
      total_in: Number(totalIn.toFixed(2)),
      total_out: Number(totalOut.toFixed(2)),
      net: Number((totalIn - totalOut).toFixed(2)),
      entry_count: entries.length,
      by_category: [...byCategory.entries()].map(([category_code, values]) => ({
        category_code,
        total_in: Number(values.total_in.toFixed(2)),
        total_out: Number(values.total_out.toFixed(2)),
        net: Number((values.total_in - values.total_out).toFixed(2))
      })),
      by_shift: [...byShift.entries()].map(([shift_id, values]) => ({
        shift_id,
        total_in: Number(values.total_in.toFixed(2)),
        total_out: Number(values.total_out.toFixed(2)),
        net: Number((values.total_in - values.total_out).toFixed(2))
      }))
    };
  }

  private async validateAndApply(
    companyId: string,
    entity: string,
    action: string,
    payload: Record<string, unknown>,
    context?: { deviceId?: string; actorUserId?: string }
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    switch (entity) {
      case 'transfer':
        return this.validateTransfer(companyId, action, payload);
      case 'delivery_order':
        return this.validateDeliveryOrder(companyId, action, payload);
      case 'petty_cash':
        return this.validatePettyCash(companyId, action, payload);
      case 'shift_cash_entry':
        return this.validateShiftCashEntry(companyId, action, payload);
      case 'shift':
        return this.validateShift(companyId, action, payload, context);
      case 'cylinder_event':
        return this.validateCylinderEvent(companyId, action, payload);
      default:
        return { ok: true };
    }
  }

  private applyCashSaleToShiftState(
    companyId: string,
    payload: Record<string, unknown>
  ): void {
    const shiftId = this.asString(payload.shift_id ?? payload.shiftId);
    const cashAmount = this.resolveCashSaleAmount(payload);
    if (!shiftId || cashAmount <= 0) {
      return;
    }
    const shifts = this.getCompanyShifts(companyId);
    const shift = shifts.get(shiftId);
    if (!shift || shift.status !== 'OPEN') {
      return;
    }
    shifts.set(shiftId, {
      ...shift,
      balance: Number((shift.balance + cashAmount).toFixed(2))
    });
  }

  private resolveCashSaleAmount(payload: Record<string, unknown>): number {
    const payments = Array.isArray(payload.payments) ? payload.payments : [];
    if (payments.length > 0) {
      return Number(payments.reduce((sum, payment) => {
        const row = (payment as Record<string, unknown>) ?? {};
        const method = this.asString(row.method)?.toUpperCase();
        return sum + (method === 'CASH' ? this.asNumber(row.amount) : 0);
      }, 0).toFixed(2));
    }

    const method = this.asString(payload.payment_method ?? payload.paymentMethod)?.toUpperCase();
    if (method !== 'CASH') {
      return 0;
    }
    const paid = this.asNumber(payload.paid_amount ?? payload.paidAmount);
    const total = this.asNumber(payload.total_amount ?? payload.totalAmount);
    const change = this.asNumber(payload.change_amount ?? payload.changeAmount);
    return Number(Math.max(0, (paid > 0 ? paid : total) - change).toFixed(2));
  }

  private outboxPriority(item: SyncPushRequest['outbox_items'][number]): number {
    if (item.entity === 'shift' && item.action === 'open') {
      return 5;
    }
    if (item.entity === 'shift_cash_entry' && item.action === 'create') {
      return 15;
    }
    if (item.entity === 'customer' && item.action === 'create') {
      return 10;
    }
    if (item.entity === 'sale' && item.action === 'create') {
      return 20;
    }
    if (item.entity === 'customer_payment' && item.action === 'create') {
      return 30;
    }
    if (item.entity === 'customer_payment' && item.action === 'update') {
      return 31;
    }
    if (item.entity === 'petty_cash' && item.action === 'create') {
      return 35;
    }
    if (item.entity === 'delivery_order' && item.action === 'create') {
      return 40;
    }
    if (item.entity === 'sale_dispatch_status') {
      return 41;
    }
    if (item.entity === 'lending' && item.action === 'create') {
      return 50;
    }
    if (
      item.entity === 'purchase_order' ||
      item.entity === 'purchase_order_submit' ||
      item.entity === 'purchase_order_receive' ||
      item.entity === 'purchase_order_pullout' ||
      item.entity === 'purchase_order_delivery' ||
      item.entity === 'purchase_order_complete' ||
      item.entity === 'purchase_order_cancel' ||
      item.entity === 'purchase_order_attachment'
    ) {
      return 45;
    }
    return 100;
  }

  private async loadCustomerIdMap(
    companyId: string,
    items: SyncPushRequest['outbox_items']
  ): Promise<Map<string, string>> {
    const localIds = new Set<string>();
    for (const item of items) {
      const payload = item.payload ?? {};
      const localId = item.entity === 'customer' && item.action === 'create'
        ? this.asString(payload.id ?? payload.customer_id ?? payload.customerId)
        : this.asString(payload.customer_id ?? payload.customerId);
      if (localId) {
        localIds.add(localId);
      }
    }

    const result = new Map<string, string>();
    if (localIds.size === 0) {
      return result;
    }

    const client = await this.getSyncEntityMapClient(companyId);
    if (client) {
      try {
        const rows = await client.findMany({
          where: {
            companyId,
            entity: 'customer',
            localId: { in: [...localIds] }
          },
          select: { localId: true, serverId: true, payload: true, updatedAt: true }
        });
        for (const row of rows) {
          result.set(String(row.localId), String(row.serverId));
        }
      } catch {
        // The in-memory/current-batch recovery below keeps sync available during datastore incidents.
      }
    }

    await this.recoverLegacyCustomerIdMaps(companyId, items, result);
    return result;
  }

  private async recoverLegacyCustomerIdMaps(
    companyId: string,
    items: SyncPushRequest['outbox_items'],
    customerIdMap: Map<string, string>
  ): Promise<void> {
    if (!this.masterDataService) {
      return;
    }
    const customerItems = items.filter((item) => item.entity === 'customer' && item.action === 'create');
    if (customerItems.length === 0) {
      return;
    }

    let customers: CustomerRecord[];
    try {
      customers = await this.masterDataService.listCustomers({ companyId });
    } catch {
      return;
    }
    const customersByCode = new Map(
      customers
        .filter((customer) => customer.code.trim())
        .map((customer) => [customer.code.trim().toLowerCase(), customer] as const)
    );

    for (const item of customerItems) {
      const payload = item.payload ?? {};
      const localId = this.asString(payload.id ?? payload.customer_id ?? payload.customerId);
      const code = this.asString(payload.code)?.toLowerCase();
      if (!localId || !code || customerIdMap.has(localId)) {
        continue;
      }
      const existing = customersByCode.get(code);
      if (!existing) {
        continue;
      }
      customerIdMap.set(localId, existing.id);
      await this.persistCustomerIdMap(companyId, localId, existing);
    }
  }

  private async persistCustomerIdMap(
    companyId: string,
    localId: string,
    customer: CustomerRecord
  ): Promise<void> {
    if (!localId || localId === customer.id) {
      return;
    }
    const client = await this.getSyncEntityMapClient(companyId);
    if (!client?.upsert) {
      return;
    }
    try {
      await client.upsert({
        where: {
          companyId_entity_localId: { companyId, entity: 'customer', localId }
        },
        create: {
          companyId,
          entity: 'customer',
          localId,
          serverId: customer.id,
          payload: customer
        },
        update: {
          serverId: customer.id,
          payload: customer
        }
      });
    } catch {
      // The current push still carries the mapping; a later retry can persist it.
    }
  }

  private remapCustomerReferencesInPayload(
    companyId: string,
    payload: Record<string, unknown>,
    customerIdMap: Map<string, string>
  ): Record<string, unknown> {
    const rawCustomerId =
      this.asString(payload.customer_id ?? payload.customerId) ??
      null;
    if (!rawCustomerId) {
      return payload;
    }
    const serverCustomerId = this.resolveServerCustomerId(companyId, rawCustomerId, customerIdMap);
    if (!serverCustomerId || serverCustomerId === rawCustomerId) {
      return payload;
    }
    return {
      ...payload,
      customer_id: serverCustomerId,
      customerId: serverCustomerId
    };
  }

  private resolveServerCustomerId(
    companyId: string,
    rawCustomerId: string,
    customerIdMap?: Map<string, string>
  ): string {
    const currentBatchId = customerIdMap?.get(rawCustomerId);
    if (currentBatchId) {
      return currentBatchId;
    }

    const companyChanges = this.getCompanyChanges(companyId);
    for (let index = companyChanges.length - 1; index >= 0; index -= 1) {
      const change = companyChanges[index];
      if (change.entity !== 'customer' || change.action !== 'create') {
        continue;
      }
      const payload = (change.payload ?? {}) as Record<string, unknown>;
      const localCustomerId =
        this.asString(payload.customer_id ?? payload.customerId ?? payload.id) ?? '';
      if (!localCustomerId || localCustomerId !== rawCustomerId) {
        continue;
      }
      const serverResult =
        payload.server_customer_result && typeof payload.server_customer_result === 'object'
          ? (payload.server_customer_result as Record<string, unknown>)
          : null;
      const serverCustomerId =
        this.asString(serverResult?.id ?? serverResult?.customer_id ?? serverResult?.customerId) ?? '';
      if (serverCustomerId) {
        return serverCustomerId;
      }
    }

    return rawCustomerId;
  }

  private async tryPostCustomerOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number]
  ): Promise<{ ok: true; customer?: CustomerRecord } | { ok: false; reason: string }> {
    if (item.entity !== 'customer' || item.action !== 'create') {
      return { ok: true };
    }
    if (!this.masterDataService) {
      return { ok: false, reason: 'Customer sync service unavailable' };
    }

    const payload = item.payload ?? {};
    const name = this.asString(payload.name);
    if (!name) {
      return { ok: false, reason: 'Customer sync payload is missing customer name' };
    }

    const input: CreateCustomer = {
      code: this.asString(payload.code) ?? '',
      name,
      type: this.asString(payload.type)?.toUpperCase() === 'BUSINESS' ? 'BUSINESS' : 'RETAIL',
      tier: this.asString(payload.tier) ?? undefined,
      address: this.asString(payload.address) ?? undefined,
      contactNumber: this.asString(payload.contactNumber ?? payload.contact_number) ?? undefined,
      gas: this.asString(payload.gas) ?? undefined,
      province: this.asString(payload.province) ?? undefined,
      city: this.asString(payload.city) ?? undefined,
      contractPrice: payload.contractPrice == null ? undefined : this.asNumber(payload.contractPrice),
      isActive: payload.isActive === false ? false : true
    };

    try {
      const customer = await this.masterDataService.createCustomer(input, companyId);
      return { ok: true, customer };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Customer create failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async tryPostSaleOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string,
    customerIdMap?: Map<string, string>
  ): Promise<
    | { ok: true; sale?: SalePostResponse; inventoryChanges?: SyncPullResponse['changes'] }
    | { ok: false; reason: string }
  > {
    if (item.entity !== 'sale' || item.action !== 'create') {
      return { ok: true };
    }
    if (!this.salesService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
    const paymentsRaw = Array.isArray(payload.payments) ? payload.payments : [];

    // Keep compatibility for legacy/incomplete outbox payloads.
    // Mobile production payloads include full lines/payments and will be auto-posted.
    if (linesRaw.length === 0 || paymentsRaw.length === 0) {
      return { ok: true };
    }

    const saleId = this.asString(payload.sale_id ?? payload.id) ?? this.asString(item.id);
    if (!saleId) {
      return { ok: false, reason: 'Sale sync payload is missing sale id' };
    }
    const rawCustomerId =
      payload.customer_id === null || payload.customerId === null
        ? null
        : this.asString(payload.customer_id ?? payload.customerId);
    const resolvedCustomerId =
      rawCustomerId == null
        ? null
        : this.resolveServerCustomerId(companyId, rawCustomerId, customerIdMap);

    const lines = linesRaw.map((row) => {
      const line = (row as Record<string, unknown>) ?? {};
      return {
        product_id: this.asString(line.product_id ?? line.productId) ?? '',
        quantity: this.asNumber(line.quantity),
        unit_price: this.asNumber(line.unit_price ?? line.unitPrice),
        cylinder_flow: this.normalizeCylinderFlow(line.cylinder_flow ?? line.cylinderFlow)
      };
    });

    const payments = paymentsRaw.map((row) => {
      const payment = (row as Record<string, unknown>) ?? {};
      const method = this.asString(payment.method)?.toUpperCase();
      return {
        method:
          method === 'CASH' || method === 'CARD' || method === 'E_WALLET'
            ? (method as 'CASH' | 'CARD' | 'E_WALLET')
            : 'CASH',
        amount: this.asNumber(payment.amount),
        reference_no: this.asString(payment.reference_no ?? payment.referenceNo) ?? null
      };
    });

    try {
      const sale = await this.salesService.post(
        companyId,
        {
          sale_id: saleId,
          branch_id: this.asString(payload.branch_id ?? payload.branchId),
          location_id: this.asString(payload.location_id ?? payload.locationId),
          shift_id: this.asString(payload.shift_id ?? payload.shiftId),
          customer_id: resolvedCustomerId,
          recreated_from_sale_id:
            payload.recreated_from_sale_id === null || payload.recreatedFromSaleId === null
              ? null
              : this.asString(payload.recreated_from_sale_id ?? payload.recreatedFromSaleId),
          sale_type: this.normalizeOrderType(payload.sale_type ?? payload.saleType),
          payment_mode:
            this.asString(payload.payment_mode ?? payload.paymentMode)?.toUpperCase() === 'PARTIAL'
              ? 'PARTIAL'
              : 'FULL',
          credit_balance: this.asNumber(payload.credit_balance ?? payload.creditBalance),
          credit_notes: this.asString(payload.credit_notes ?? payload.creditNotes),
          lines,
          payments,
          discount_amount: this.asNumber(payload.discount_amount ?? payload.discountAmount),
          hide_amounts:
            payload.hide_amounts === true ||
            payload.hideAmounts === true,
          estimate_cogs: this.asNumber(payload.estimate_cogs ?? payload.estimateCogs),
          deposit_amount: this.asNumber(payload.deposit_amount ?? payload.depositAmount),
          cylinder_flow: this.normalizeCylinderFlow(payload.cylinder_flow ?? payload.cylinderFlow),
          personnel_id: this.asString(payload.personnel_id ?? payload.personnelId),
          personnel_name: this.asString(payload.personnel_name ?? payload.personnelName),
          driver_id: this.asString(payload.driver_id ?? payload.driverId),
          driver_name: this.asString(payload.driver_name ?? payload.driverName),
          helper_id: this.asString(payload.helper_id ?? payload.helperId),
          helper_name: this.asString(payload.helper_name ?? payload.helperName),
          personnel: Array.isArray(payload.personnel)
            ? payload.personnel
            : []
        },
        this.asString(payload.user_id ?? payload.userId) ?? actorUserId
      );
      const rewardPosting = await this.tryPostSaleRewardRedemption(
        companyId,
        item,
        saleId,
        resolvedCustomerId,
        this.asString(payload.user_id ?? payload.userId) ?? actorUserId
      );
      if (!rewardPosting.ok) {
        return { ok: false, reason: rewardPosting.reason };
      }
      const inventoryChanges = await this.collectInventoryBalanceChangesForSale(companyId, payload);
      return { ok: true, sale, inventoryChanges };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Sale posting failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async tryPostSaleRewardRedemption(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    saleId: string,
    resolvedCustomerId: string | null,
    actorUserId?: string
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!this.vcardService) {
      return { ok: true };
    }
    const payload = item.payload ?? {};
    const rewardId = this.asString(payload.reward_id ?? payload.rewardId);
    const rewardUsed =
      payload.reward_redemption_used === true ||
      payload.rewardRedemptionUsed === true ||
      rewardId !== undefined;
    if (!rewardUsed) {
      return { ok: true };
    }

    if (!rewardId) {
      return { ok: false, reason: 'Sale reward sync payload is missing reward id' };
    }
    if (!resolvedCustomerId) {
      return { ok: false, reason: 'Sale reward sync payload is missing customer id' };
    }

    try {
      await this.vcardService.redeemReward(companyId, {
        rewardId,
        customerId: resolvedCustomerId,
        branchId: this.asString(payload.branch_id ?? payload.branchId),
        locationId: this.asString(payload.location_id ?? payload.locationId),
        saleId,
        amount: this.asNumber(
          payload.reward_base_amount ??
            payload.rewardBaseAmount ??
            payload.reward_discount_amount ??
            payload.rewardDiscountAmount
        ),
        remarks: this.asString(payload.reward_remarks ?? payload.rewardRemarks) ?? `Applied from POS sync sale ${saleId}`,
        metadata: {
          origin: 'POS_SYNC',
          outbox_id: item.id,
          sale_id: saleId
        },
        idempotencyKey:
          this.asString(payload.reward_idempotency_key ?? payload.rewardIdempotencyKey) ??
          `idem-sale-reward-${saleId}-${rewardId}`,
        actorUserId: actorUserId ?? null
      });
      return { ok: true };
    } catch (cause) {
      const message =
        cause instanceof Error
          ? cause.message
          : 'Reward redemption posting failed during sale sync';
      return { ok: false, reason: message };
    }
  }

  private async tryPostSaleCancelOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string
  ): Promise<{ ok: true; inventoryChanges?: SyncPullResponse['changes'] } | { ok: false; reason: string }> {
    if (item.entity !== 'sale_cancel' || item.action !== 'create') {
      return { ok: true };
    }
    if (!this.salesService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    const saleId = this.asString(payload.sale_id ?? payload.saleId ?? payload.id);
    const reason = this.asString(payload.reason);
    if (!saleId) {
      return { ok: false, reason: 'Sale cancel sync payload is missing sale id' };
    }
    if (!reason) {
      return { ok: false, reason: 'Sale cancel sync payload is missing reason' };
    }

    try {
      await this.salesService.cancel(companyId, saleId, {
        reason,
        actorUserId: this.asString(payload.user_id ?? payload.userId) ?? actorUserId ?? null
      });
      const inventoryChanges = await this.collectInventoryBalanceChangesForSaleId(
        companyId,
        saleId
      );
      return { ok: true, inventoryChanges };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Sale cancellation failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async tryPostSaleReturnOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (item.entity !== 'sale_return' || item.action !== 'create') {
      return { ok: true };
    }
    if (!this.salesService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    const saleId = this.asString(payload.sale_id ?? payload.saleId ?? payload.id);
    const reason = this.asString(payload.reason);
    const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
    if (!saleId) {
      return { ok: false, reason: 'Sale return sync payload is missing sale id' };
    }
    if (!reason) {
      return { ok: false, reason: 'Sale return sync payload is missing reason' };
    }
    if (linesRaw.length === 0) {
      return { ok: false, reason: 'Sale return sync payload is missing lines' };
    }

    try {
      await this.salesService.returnSale(companyId, saleId, {
        reason,
        actorUserId: this.asString(payload.user_id ?? payload.userId) ?? actorUserId ?? null,
        lines: linesRaw.map((entry) => {
          const row = (entry as Record<string, unknown>) ?? {};
          return {
            sale_line_id: this.asString(row.sale_line_id ?? row.saleLineId),
            product_id: this.asString(row.product_id ?? row.productId),
            quantity: this.asNumber(row.quantity)
          };
        })
      });
      return { ok: true };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Sale return failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async collectInventoryBalanceChangesForSale(
    companyId: string,
    payload: Record<string, unknown>
  ): Promise<SyncPullResponse['changes']> {
    if (!this.tenantRouter) {
      return [];
    }

    const locationId = this.asString(payload.location_id ?? payload.locationId);
    if (!locationId) {
      return [];
    }

    const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
    const productRefs = [
      ...new Set(
        linesRaw
          .map((line) => {
            const row = (line as Record<string, unknown>) ?? {};
            return this.asString(row.product_id ?? row.productId);
          })
          .filter((value): value is string => Boolean(value))
      )
    ];

    if (productRefs.length === 0) {
      return [];
    }

    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        product?: {
          findMany: (args: {
            where: {
              companyId: string;
              OR: Array<{ id?: { in: string[] }; sku?: { in: string[]; mode: 'insensitive' } }>;
            };
            select: { id: true; sku: true; isLpg: true; cylinderTypeId: true };
          }) => Promise<Array<{ id: string; sku: string; isLpg: boolean; cylinderTypeId: string | null }>>;
        };
        inventoryBalance?: {
          findMany: (args: {
            where: { companyId: string; locationId: string; productId: { in: string[] } };
            select: { productId: true; qtyOnHand: true; qtyFull: true; qtyEmpty: true; avgCost: true; updatedAt: true };
          }) => Promise<Array<{ productId: string; qtyOnHand: unknown; qtyFull: unknown; qtyEmpty: unknown; avgCost: unknown; updatedAt: Date }>>;
        };
      };

      if (
        !client.product ||
        typeof client.product.findMany !== 'function' ||
        !client.inventoryBalance ||
        typeof client.inventoryBalance.findMany !== 'function'
      ) {
        return [];
      }

      const products = await client.product.findMany({
        where: {
          companyId,
          OR: [
            { id: { in: productRefs } },
            { sku: { in: productRefs, mode: 'insensitive' } }
          ]
        },
        select: { id: true, sku: true, isLpg: true, cylinderTypeId: true }
      });
      if (products.length === 0) {
        return [];
      }

      const productIds = products.map((row) => row.id);
      const balances = await client.inventoryBalance.findMany({
        where: {
          companyId,
          locationId,
          productId: { in: productIds }
        },
        select: {
          productId: true,
          qtyOnHand: true,
          qtyFull: true,
          qtyEmpty: true,
          avgCost: true,
          updatedAt: true
        }
      });
      const balanceByProduct = new Map(
        balances.map((row) => [
          row.productId,
          {
            qtyOnHand: this.toNumeric(row.qtyOnHand),
            qtyFull: this.toNumeric(row.qtyFull),
            qtyEmpty: this.toNumeric(row.qtyEmpty),
            avgCost: this.toNumeric(row.avgCost),
            updatedAt: row.updatedAt
          }
        ])
      );

      const nowIso = new Date().toISOString();
      return products.map((product) => {
        const base = balanceByProduct.get(product.id);
        const qtyFull = Number((base?.qtyFull ?? 0).toFixed(4));
        const qtyEmpty = Number((base?.qtyEmpty ?? 0).toFixed(4));
        const qtyOnHand = Number((base?.qtyOnHand ?? 0).toFixed(4));
        const avgCost = Number((base?.avgCost ?? 0).toFixed(4));
        const updatedAt = base?.updatedAt?.toISOString() ?? nowIso;
        return {
          entity: 'inventory_balance',
          action: 'upsert',
          payload: {
            id: `${locationId}:${product.id}`,
            locationId,
            productId: product.id,
            qtyOnHand,
            qtyFull,
            qtyEmpty,
            avgCost
          },
          updated_at: updatedAt
        };
      });
    } catch {
      return [];
    }
  }

  private async collectInventoryBalanceChangesForSaleId(
    companyId: string,
    saleId: string
  ): Promise<SyncPullResponse['changes']> {
    if (!this.tenantRouter || !saleId.trim()) {
      return [];
    }
    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        sale?: {
          findFirst: (args: {
            where: { companyId: string; id: string };
            select: {
              locationId: true;
              lines: { select: { productId: true } };
            };
          }) => Promise<
            | {
                locationId: string;
                lines: Array<{ productId: string }>;
              }
            | null
          >;
        };
      };

      if (!client.sale || typeof client.sale.findFirst !== 'function') {
        return [];
      }

      const sale = await client.sale.findFirst({
        where: {
          companyId,
          id: saleId
        },
        select: {
          locationId: true,
          lines: {
            select: {
              productId: true
            }
          }
        }
      });
      if (!sale) {
        return [];
      }

      const productIds = [
        ...new Set(
          sale.lines
            .map((line) => this.asString(line.productId))
            .filter((value): value is string => Boolean(value))
        )
      ];
      if (productIds.length === 0) {
        return [];
      }

      return this.collectInventoryBalanceChangesForSale(companyId, {
        location_id: sale.locationId,
        lines: productIds.map((productId) => ({ product_id: productId }))
      });
    } catch {
      return [];
    }
  }

  private async tryPostCustomerPaymentOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string,
    customerIdMap?: Map<string, string>
  ): Promise<{ ok: true; payment?: CustomerPaymentRecord } | { ok: false; reason: string }> {
    if (item.entity !== 'customer_payment') {
      return { ok: true };
    }
    if (!this.customerPaymentsService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    if (item.action === 'update') {
      const paymentId = this.asString(payload.payment_id ?? payload.id);
      if (!paymentId) {
        return { ok: false, reason: 'Credit payment method update is missing payment id' };
      }
      try {
        await this.customerPaymentsService.updateMethod(
          companyId,
          paymentId,
          this.asString(payload.method)?.toUpperCase() ?? ''
        );
        return { ok: true };
      } catch (cause) {
        return { ok: false, reason: cause instanceof Error ? cause.message : 'Credit payment method update failed' };
      }
    }
    if (item.action !== 'create') {
      return { ok: true };
    }
    const paymentId = this.asString(payload.payment_id ?? payload.id) ?? this.asString(item.id);
    const rawCustomerId = this.asString(payload.customer_id ?? payload.customerId);
    const customerId =
      rawCustomerId == null
        ? null
        : this.resolveServerCustomerId(companyId, rawCustomerId, customerIdMap);
    if (!customerId) {
      return { ok: false, reason: 'Customer payment sync payload is missing customer id' };
    }

    const rawMethod = this.asString(payload.method)?.toUpperCase();
    const method =
      rawMethod === 'CASH' || rawMethod === 'CARD' || rawMethod === 'E_WALLET'
        ? rawMethod
        : 'CASH';
    const amount = this.asNumber(payload.amount);
    const purpose =
      this.asString(payload.purpose)?.trim().toUpperCase() === 'LENDING_DEPOSIT'
        ? 'LENDING_DEPOSIT'
        : 'SALE_BALANCE';

    try {
      const payment = await this.customerPaymentsService.post(
        companyId,
        {
          payment_id: paymentId ?? undefined,
          sale_id:
            payload.sale_id === null || payload.saleId === null
              ? null
              : this.asString(payload.sale_id ?? payload.saleId),
          customer_id: customerId,
          branch_id: this.asString(payload.branch_id ?? payload.branchId) ?? null,
          purpose,
          method,
          amount,
          reference_no: this.asString(payload.reference_no ?? payload.referenceNo) ?? null,
          notes: this.asString(payload.notes) ?? null,
          posted_at: this.asString(payload.posted_at ?? payload.postedAt)
        },
        this.asString(payload.user_id ?? payload.userId) ?? actorUserId
      );
      return { ok: true, payment };
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : 'Customer payment posting failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async tryPostDeliveryOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string,
    deviceId?: string
  ): Promise<{ ok: true; deliveryOrder?: DeliveryOrderRecord } | { ok: false; reason: string }> {
    if (item.entity !== 'delivery_order' && item.entity !== 'sale_dispatch_status') {
      return { ok: true };
    }
    if (!this.deliveryService) {
      return { ok: true };
    }
    if (!(await this.canMaterializeDeliverySync(companyId))) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    try {
      if (item.entity === 'sale_dispatch_status') {
        const saleId = this.asString(payload.sale_id ?? payload.saleId);
        if (!saleId) {
          return { ok: false, reason: 'Dispatch status sync payload is missing sale id' };
        }
        const targetStatus = this.normalizeDeliveryStatus(payload.status);
        if (!targetStatus) {
          return { ok: false, reason: 'Dispatch status sync payload has an invalid status' };
        }
        const order = await this.findSyncedDeliveryOrder(companyId, { saleId });
        if (!order) {
          return { ok: false, reason: 'Delivery order not found for dispatch status update' };
        }
        const updated = await this.applyDeliveryStatusProgression(companyId, order, {
          targetStatus,
          personnel: this.normalizeDeliveryPersonnel(payload),
          notes: this.asString(payload.notes) ?? null,
          actorUserId,
          metadata: {
            source: 'SYNC',
            outbox_entity: item.entity,
            outbox_id: item.id,
            device_id: deviceId ?? null,
            local_updated_at: this.asString(payload.updated_at ?? payload.updatedAt) ?? null
          }
        });
        this.rememberSyncedDeliveryOrder(companyId, updated.id, updated);
        return { ok: true, deliveryOrder: updated };
      }

      const id = this.asString(payload.id ?? payload.delivery_order_id ?? payload.deliveryOrderId);
      if (!id) {
        return { ok: false, reason: 'Delivery order id is required' };
      }
      const saleId =
        payload.sale_id === null || payload.saleId === null
          ? null
          : this.asString(payload.sale_id ?? payload.saleId) ?? null;
      const existing = await this.findSyncedDeliveryOrder(companyId, { id, saleId });
      const targetStatus = this.normalizeDeliveryStatus(payload.status) ?? 'CREATED';
      const personnel = this.normalizeDeliveryPersonnel(payload);

      if (item.action === 'create') {
        const orderType = this.normalizeOrderType(payload.order_type ?? payload.orderType);
        if (!orderType) {
          return { ok: false, reason: 'Delivery order type must be PICKUP or DELIVERY' };
        }
        if (orderType === 'DELIVERY' && personnel.length === 0) {
          return { ok: false, reason: 'Delivery order requires assigned personnel for rider dispatch' };
        }

        const created =
          existing ??
          (await this.deliveryService.create(companyId, {
            id,
            order_type: orderType,
            customer_id:
              payload.customer_id === null || payload.customerId === null
                ? null
                : this.asString(payload.customer_id ?? payload.customerId) ?? null,
            sale_id: saleId,
            personnel,
            notes: this.asString(payload.notes) ?? undefined,
            actor_user_id: actorUserId,
            metadata: {
              source: 'SYNC',
              outbox_entity: item.entity,
              outbox_id: item.id,
              device_id: deviceId ?? null,
              local_created_at: this.asString(payload.created_at ?? payload.createdAt) ?? null
            }
          }));

        const createTargetStatus =
          orderType === 'DELIVERY' && targetStatus === 'CREATED' && personnel.length > 0
            ? 'ASSIGNED'
            : targetStatus;
        const updated = await this.applyDeliveryStatusProgression(companyId, created, {
          targetStatus: createTargetStatus,
          personnel,
          notes: this.asString(payload.notes) ?? null,
          actorUserId,
          metadata: {
            source: 'SYNC',
            outbox_entity: item.entity,
            outbox_id: item.id,
            device_id: deviceId ?? null
          }
        });
        this.rememberSyncedDeliveryOrder(companyId, id, updated);
        return { ok: true, deliveryOrder: updated };
      }

      if (item.action === 'status_update' || item.action === 'update') {
        if (!existing) {
          return { ok: false, reason: 'Delivery order not found for status update' };
        }
        const updated = await this.applyDeliveryStatusProgression(companyId, existing, {
          targetStatus,
          personnel,
          notes: this.asString(payload.notes) ?? null,
          actorUserId,
          metadata: {
            source: 'SYNC',
            outbox_entity: item.entity,
            outbox_id: item.id,
            device_id: deviceId ?? null,
            local_updated_at: this.asString(payload.updated_at ?? payload.updatedAt) ?? null
          }
        });
        this.rememberSyncedDeliveryOrder(companyId, id, updated);
        return { ok: true, deliveryOrder: updated };
      }

      return { ok: true };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Delivery posting failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async findSyncedDeliveryOrder(
    companyId: string,
    refs: { id?: string | null; saleId?: string | null }
  ): Promise<DeliveryOrderRecord | null> {
    if (!this.deliveryService) {
      return null;
    }
    const id = this.asString(refs.id);
    if (id) {
      try {
        return await this.deliveryService.get(companyId, id);
      } catch (cause) {
        if (!(cause instanceof NotFoundException)) {
          throw cause;
        }
      }
    }
    const saleId = this.asString(refs.saleId);
    if (!saleId) {
      return null;
    }
    const matches = await this.deliveryService.list(companyId, { sale_id: saleId, limit: 1 });
    return Array.isArray(matches) ? matches[0] ?? null : null;
  }

  private async canMaterializeDeliverySync(companyId: string): Promise<boolean> {
    if (!this.entitlementsService) {
      return true;
    }
    try {
      await this.entitlementsService.enforceTenantAddonEnabled(
        'delivery_dispatch_suite',
        companyId,
        'Delivery Dispatch Suite'
      );
      return true;
    } catch {
      return false;
    }
  }

  private rememberSyncedDeliveryOrder(
    companyId: string,
    localId: string | null | undefined,
    order: DeliveryOrderRecord
  ): void {
    const deliveryOrders = this.getCompanyDeliveryOrders(companyId);
    const snapshot = { status: order.status, orderType: order.order_type };
    deliveryOrders.set(order.id, snapshot);
    const normalizedLocalId = this.asString(localId);
    if (normalizedLocalId && normalizedLocalId !== order.id) {
      deliveryOrders.set(normalizedLocalId, snapshot);
    }
  }

  private async applyDeliveryStatusProgression(
    companyId: string,
    order: DeliveryOrderRecord,
    input: {
      targetStatus: DeliveryStatus;
      personnel: Array<{ user_id: string; role: string }>;
      notes?: string | null;
      actorUserId?: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<DeliveryOrderRecord> {
    let current = order;
    if (current.status === input.targetStatus) {
      return current;
    }
    const steps = this.deliveryStatusSteps(current.status, input.targetStatus);
    for (const nextStatus of steps) {
      if (nextStatus === 'ASSIGNED') {
        const personnel = input.personnel.length > 0
          ? input.personnel
          : current.personnel.map((row) => ({ user_id: row.user_id, role: row.role }));
        if (personnel.length === 0) {
          throw new Error('Delivery order requires assigned personnel before dispatch status sync');
        }
        current = await this.deliveryService!.assign(
          companyId,
          current.id,
          {
            personnel,
            actor_user_id: input.actorUserId,
            notes: input.notes ?? undefined
          }
        );
        continue;
      }

      current = await this.deliveryService!.updateStatus(
        companyId,
        current.id,
        {
          status: nextStatus,
          actor_user_id: input.actorUserId,
          notes: input.notes ?? undefined,
          metadata: input.metadata,
          ...(nextStatus === 'COMPLETE'
            ? { cashier_validated_by_user_id: input.actorUserId }
            : {})
        }
      );
    }
    return current;
  }

  private deliveryStatusSteps(fromStatus: DeliveryStatus, targetStatus: DeliveryStatus): DeliveryStatus[] {
    if (fromStatus === targetStatus || targetStatus === 'CREATED' || fromStatus === 'COMPLETE') {
      return [];
    }
    if (targetStatus === 'FAILED' || targetStatus === 'RETURNED') {
      if (fromStatus === 'CREATED') {
        return ['ASSIGNED', 'OUT_FOR_DELIVERY', targetStatus];
      }
      if (fromStatus === 'ASSIGNED') {
        return ['OUT_FOR_DELIVERY', targetStatus];
      }
      if (fromStatus === 'OUT_FOR_DELIVERY') {
        return [targetStatus];
      }
      throw new Error(`Invalid delivery status transition: ${fromStatus} -> ${targetStatus}`);
    }

    const route: Record<DeliveryStatus, DeliveryStatus[]> = {
      CREATED: ['ASSIGNED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETE'],
      ASSIGNED: ['OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETE'],
      OUT_FOR_DELIVERY: ['DELIVERED', 'COMPLETE'],
      DELIVERED: ['COMPLETE'],
      FAILED: ['ASSIGNED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETE'],
      RETURNED: ['ASSIGNED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETE'],
      COMPLETE: []
    };
    const steps = route[fromStatus] ?? [];
    const targetIndex = steps.indexOf(targetStatus);
    if (targetIndex < 0) {
      throw new Error(`Invalid delivery status transition: ${fromStatus} -> ${targetStatus}`);
    }
    return steps.slice(0, targetIndex + 1);
  }

  private normalizeDeliveryPersonnel(
    payload: Record<string, unknown>
  ): Array<{ user_id: string; role: string }> {
    const normalized: Array<{ user_id: string; role: string }> = [];
    const seen = new Set<string>();
    const append = (userRef: unknown, roleRef: unknown, fallbackRole: string): void => {
      const userId = this.asString(userRef);
      if (!userId) {
        return;
      }
      const role = (this.asString(roleRef) ?? fallbackRole).toUpperCase();
      const key = `${userId}::${role}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      normalized.push({ user_id: userId, role });
    };

    if (Array.isArray(payload.personnel)) {
      for (const entry of payload.personnel) {
        const row = (entry as Record<string, unknown>) ?? {};
        append(
          row.user_id ?? row.userId ?? row.personnel_id ?? row.personnelId ?? row.id,
          row.role,
          'DRIVER'
        );
      }
    }

    append(payload.driver_id ?? payload.driverId ?? payload.rider_user_id ?? payload.riderUserId, 'DRIVER', 'DRIVER');
    append(payload.helper_id ?? payload.helperId, 'HELPER', 'HELPER');
    append(payload.personnel_id ?? payload.personnelId, 'PERSONNEL', 'PERSONNEL');

    return normalized;
  }

  private async tryPostLendingOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string,
    customerIdMap?: Map<string, string>
  ): Promise<{ ok: true; lending?: LendingDetailRecord } | { ok: false; reason: string }> {
    if (item.entity !== 'lending' || item.action !== 'create') {
      return { ok: true };
    }
    if (!this.lendingService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    const saleId = this.asString(payload.sale_id ?? payload.saleId);
    if (!saleId) {
      return { ok: false, reason: 'Lending sync payload is missing sale id' };
    }
    const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
    if (linesRaw.length === 0) {
      return { ok: false, reason: 'Lending sync payload is missing lending lines' };
    }

    try {
      const lending = await this.lendingService.create(
        companyId,
        {
          sale_id: saleId,
          due_at: this.asString(payload.due_at ?? payload.dueAt),
          remarks: this.asString(payload.remarks) ?? null,
          settlement_type: this.asString(payload.settlement_type ?? payload.settlementType),
          settlement_amount: this.asNumber(payload.settlement_amount ?? payload.settlementAmount),
          approved_by_user_id: this.asString(
            payload.approved_by_user_id ?? payload.approvedByUserId
          ),
          lines: linesRaw.map((entry) => {
            const row = (entry as Record<string, unknown>) ?? {};
            return {
              product_id: this.asString(row.product_id ?? row.productId) ?? '',
              source_sale_line_id: this.normalizeSourceSaleLineIdForSync(
                row.source_sale_line_id ?? row.sourceSaleLineId
              ),
              source_sale_line_index: this.asInteger(
                row.source_sale_line_index ?? row.sourceSaleLineIndex
              ),
              quantity: this.asNumber(row.quantity),
              deposit_amount: this.asNumber(row.deposit_amount ?? row.depositAmount),
              remarks: this.asString(row.remarks)
            };
          })
        },
        this.asString(payload.user_id ?? payload.userId) ?? actorUserId
      );
      return { ok: true, lending };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Lending posting failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async tryPostLendingReturnOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string,
    lendingIdMap?: Map<string, string>
  ): Promise<{ ok: true; lending?: LendingDetailRecord } | { ok: false; reason: string }> {
    if (item.entity !== 'lending_return' || item.action !== 'create') {
      return { ok: true };
    }
    if (!this.lendingService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    const rawLendingId = this.asString(payload.lending_id ?? payload.lendingId);
    if (!rawLendingId) {
      return { ok: false, reason: 'Lending return sync payload is missing lending id' };
    }
    const lendingId = lendingIdMap?.get(rawLendingId) ?? rawLendingId;
    const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
    if (linesRaw.length === 0) {
      return { ok: false, reason: 'Lending return sync payload is missing return lines' };
    }
    const saleId =
      payload.sale_id === null || payload.saleId === null
        ? null
        : this.asString(payload.sale_id ?? payload.saleId) ?? null;

    try {
      const detail = await this.findSyncedLendingDetail(
        companyId,
        { lendingId, saleId },
        linesRaw
      );
      if (!detail) {
        return { ok: false, reason: 'Lending record not found' };
      }
      const resolved = this.resolveLendingReturnLines(detail, linesRaw);
      if ('error' in resolved) {
        return { ok: false, reason: resolved.error };
      }
      const lending = await this.lendingService.returnLending(
        companyId,
        detail.lending_id,
        {
          remarks: this.asString(payload.remarks) ?? null,
          lines: resolved.lines
        },
        this.asString(payload.user_id ?? payload.userId) ?? actorUserId
      );
      return { ok: true, lending };
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : 'Lending return posting failed during sync';
      return { ok: false, reason: message };
    }
  }

  private normalizeSourceSaleLineIdForSync(value: unknown): string | null {
    const id = this.asString(value)?.trim() ?? '';
    if (!id) {
      return null;
    }
    if (/^(cart-line-|local:|local-|pending-|tmp-|temp-)/i.test(id)) {
      return null;
    }
    return id;
  }

  private async findSyncedLendingDetail(
    companyId: string,
    refs: { lendingId?: string | null; saleId?: string | null },
    linesRaw: unknown[]
  ): Promise<LendingDetailRecord | null> {
    if (!this.lendingService) {
      return null;
    }
    const lendingId = this.asString(refs.lendingId);
    if (lendingId) {
      try {
        return await this.lendingService.getDetail(companyId, lendingId);
      } catch (cause) {
        if (!(cause instanceof NotFoundException)) {
          throw cause;
        }
      }
    }

    const saleId = this.asString(refs.saleId);
    if (!saleId) {
      return null;
    }
    const matches = await this.lendingService.list(companyId, { sale_id: saleId, limit: 10 });
    let fallback: LendingDetailRecord | null = null;
    for (const match of matches) {
      try {
        const detail = await this.lendingService.getDetail(companyId, match.lending_id);
        fallback ??= detail;
        const resolved = this.resolveLendingReturnLines(detail, linesRaw);
        if (!('error' in resolved)) {
          return detail;
        }
      } catch (cause) {
        if (!(cause instanceof NotFoundException)) {
          throw cause;
        }
      }
    }

    return fallback;
  }

  private resolveLendingReturnLines(
    detail: LendingDetailRecord,
    linesRaw: unknown[]
  ):
    | {
        lines: Array<{
          lending_line_id: string;
          returned_qty: number;
          condition: string | null;
          remarks: string | null;
        }>;
      }
    | { error: string } {
    const linesById = new Map(detail.lines.map((line) => [line.lending_line_id, line]));
    const linesBySourceSaleLineId = new Map<string, LendingDetailRecord['lines'][number]>();
    for (const line of detail.lines) {
      const sourceSaleLineId =
        typeof line.source_sale_line_id === 'string' ? line.source_sale_line_id.trim() : '';
      if (!sourceSaleLineId) {
        continue;
      }
      linesBySourceSaleLineId.set(sourceSaleLineId, line);
    }
    const openByLineId = new Map(
      detail.lines.map((line) => [line.lending_line_id, Math.max(0, Number(line.quantity_open ?? 0))])
    );

    const resolvedLines: Array<{
      lending_line_id: string;
      returned_qty: number;
      condition: string | null;
      remarks: string | null;
    }> = [];

    for (let index = 0; index < linesRaw.length; index += 1) {
      const row = (linesRaw[index] as Record<string, unknown>) ?? {};
      const returnedQty = this.asNumber(row.returned_qty ?? row.returnedQty);
      if (returnedQty <= 0) {
        return { error: `Lending return line ${index + 1} is missing a positive quantity` };
      }

      const explicitLineId = this.asString(row.lending_line_id ?? row.lendingLineId)?.trim() ?? '';
      const sourceSaleLineId =
        this.asString(row.source_sale_line_id ?? row.sourceSaleLineId)?.trim() ?? '';
      const productId = this.asString(row.product_id ?? row.productId)?.trim() ?? '';

      let resolvedLineId = explicitLineId && linesById.has(explicitLineId) ? explicitLineId : '';
      if (!resolvedLineId && sourceSaleLineId && linesBySourceSaleLineId.has(sourceSaleLineId)) {
        resolvedLineId = linesBySourceSaleLineId.get(sourceSaleLineId)?.lending_line_id ?? '';
      }
      if (!resolvedLineId && productId) {
        const candidates = detail.lines.filter((line) => line.product_id === productId);
        if (candidates.length === 1) {
          resolvedLineId = candidates[0].lending_line_id;
        } else if (candidates.length > 1) {
          const withSufficientOpen = candidates
            .filter((line) => (openByLineId.get(line.lending_line_id) ?? 0) >= returnedQty)
            .sort(
              (a, b) =>
                (openByLineId.get(b.lending_line_id) ?? 0) -
                (openByLineId.get(a.lending_line_id) ?? 0)
            );
          if (withSufficientOpen.length > 0) {
            resolvedLineId = withSufficientOpen[0].lending_line_id;
          } else {
            const bestOpen = [...candidates].sort(
              (a, b) =>
                (openByLineId.get(b.lending_line_id) ?? 0) -
                (openByLineId.get(a.lending_line_id) ?? 0)
            );
            resolvedLineId = bestOpen[0]?.lending_line_id ?? '';
          }
        }
      }

      if (!resolvedLineId) {
        return {
          error: `Unable to resolve lending return line ${index + 1}; sync lending first then retry return`
        };
      }

      const remainingOpen = openByLineId.get(resolvedLineId) ?? 0;
      if (returnedQty > remainingOpen) {
        return {
          error: `Return quantity exceeds open balance for resolved lending line ${resolvedLineId}`
        };
      }
      openByLineId.set(
        resolvedLineId,
        Number(Math.max(0, remainingOpen - returnedQty).toFixed(4))
      );

      resolvedLines.push({
        lending_line_id: resolvedLineId,
        returned_qty: returnedQty,
        condition: this.asString(row.condition) ?? null,
        remarks: this.asString(row.remarks) ?? null
      });
    }

    return { lines: resolvedLines };
  }

  private async tryPostLpgItemActionOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string
  ): Promise<{ ok: true; action?: LpgItemServiceActionRecord } | { ok: false; reason: string }> {
    if (item.entity !== 'lpg_item_action') {
      return { ok: true };
    }
    if (!this.lpgItemActionsService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    const productId = this.asString(payload.product_id ?? payload.productId);
    const locationId = this.asString(payload.location_id ?? payload.locationId);
    const reason = this.asString(payload.reason);
    const qty = this.asNumber(payload.qty);
    if (!productId || !locationId || !reason || qty <= 0) {
      return {
        ok: false,
        reason: 'LPG item action sync payload is missing product/location/qty/reason'
      };
    }

    const actionName = item.action.trim().toLowerCase();
    const input = {
      action_id: this.asString(payload.id),
      product_id: productId,
      location_id: locationId,
      branch_id: this.asString(payload.branch_id ?? payload.branchId),
      qty,
      reason,
      notes: this.asString(payload.notes) ?? null,
      reference_action_id: this.asString(
        payload.reference_action_id ?? payload.referenceActionId
      ) ?? null,
      actor_user_id: this.asString(payload.user_id ?? payload.userId) ?? actorUserId ?? null
    };

    try {
      if (actionName === 'dispose') {
        const action = await this.lpgItemActionsService.dispose(companyId, input);
        return { ok: true, action };
      }
      if (actionName === 'replace') {
        const action = await this.lpgItemActionsService.replace(companyId, input);
        return { ok: true, action };
      }
      if (actionName === 'junk') {
        const action = await this.lpgItemActionsService.junk(companyId, input);
        return { ok: true, action };
      }
      return { ok: false, reason: `Unsupported LPG item action sync action: ${item.action}` };
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : 'LPG item action posting failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async tryPostTransferOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string
  ): Promise<{ ok: true; transfer?: TransferRecord } | { ok: false; reason: string }> {
    if (item.entity !== 'transfer' || item.action !== 'create') {
      return { ok: true };
    }
    if (!this.transfersService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    const source = this.asString(payload.source_location_id ?? payload.sourceLocationId);
    const destination = this.asString(payload.destination_location_id ?? payload.destinationLocationId);
    const clientTransferId =
      this.asString(
        payload.client_transfer_id ??
          payload.clientTransferId ??
          payload.transfer_id ??
          payload.transferId ??
          payload.id
      ) ?? this.asString(item.id);
    const requestedBy =
      this.asString(
        payload.requested_by_user_id ??
          payload.requestedByUserId ??
          payload.user_id ??
          payload.userId
      ) ?? actorUserId;
    const shiftId = this.asString(payload.shift_id ?? payload.shiftId);

    const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
    const lines = linesRaw.map((entry) => {
      const row = (entry as Record<string, unknown>) ?? {};
      return {
        product_id: this.asString(row.product_id ?? row.productId) ?? '',
        qty_full: this.asNumber(row.qty_full ?? row.qtyFull ?? row.quantity ?? 0),
        qty_empty: this.asNumber(row.qty_empty ?? row.qtyEmpty ?? 0)
      };
    });

    if (!source || !destination || !requestedBy || lines.length === 0 || !clientTransferId) {
      return {
        ok: false,
        reason:
          'Transfer sync payload is missing client transfer id/source/destination/requested_by/lines'
      };
    }
    if (!shiftId) {
      return {
        ok: false,
        reason: 'Transfer sync payload is missing shift_id'
      };
    }
    const shiftValidation = await this.validateTransferShiftLink(companyId, shiftId, requestedBy);
    if (!shiftValidation.ok) {
      // A transfer may have been created before its shift closed, then failed
      // while posting stock. Let the transfer service verify the existing
      // payload and finish that transfer without reopening the old shift.
      if (typeof this.transfersService.get !== 'function') {
        return { ok: false, reason: shiftValidation.reason };
      }
      try {
        await this.transfersService.get(companyId, clientTransferId);
      } catch (cause) {
        if (cause instanceof NotFoundException) {
          return { ok: false, reason: shiftValidation.reason };
        }
        return { ok: false, reason: cause instanceof Error ? cause.message : shiftValidation.reason };
      }
    }

    try {
      const created = await this.transfersService.create(companyId, {
        client_transfer_id: clientTransferId,
        source_location_id: source,
        destination_location_id: destination,
        shift_id: shiftId,
        requested_by_user_id: requestedBy,
        transfer_mode: this.asString(payload.transfer_mode ?? payload.transferMode) as
          | 'SUPPLIER_RESTOCK_IN'
          | 'SUPPLIER_RESTOCK_OUT'
          | 'CREATE'
          | 'USED'
          | 'CONVERT'
          | 'INTER_STORE_TRANSFER'
          | 'STORE_TO_WAREHOUSE'
          | 'WAREHOUSE_TO_STORE'
          | 'GENERAL'
          | undefined,
        supplier_id: this.asString(payload.supplier_id ?? payload.supplierId),
        supplier_name: this.asString(payload.supplier_name ?? payload.supplierName),
        source_location_label: this.asString(
          payload.source_location_label ?? payload.sourceLocationLabel
        ),
        destination_location_label: this.asString(
          payload.destination_location_label ?? payload.destinationLocationLabel
        ),
        notes: this.asString(payload.notes),
        lines
      });
      if (created.status === 'POSTED') {
        return { ok: true, transfer: created };
      }
      if (created.status === 'REVERSED') {
        return { ok: false, reason: `Transfer ${created.id} is already reversed` };
      }

      const approved =
        created.status === 'APPROVED'
          ? created
          : await this.transfersService.approve(companyId, created.id, {
              approved_by_user_id: requestedBy,
              note: 'Auto-approved from mobile sync'
            });
      if (approved.status === 'POSTED') {
        return { ok: true, transfer: approved };
      }
      const posted = await this.transfersService.post(companyId, approved.id, {
        posted_by_user_id: requestedBy
      });
      return { ok: true, transfer: posted };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Transfer posting failed during sync';
      return { ok: false, reason: message };
    }
  }

  private async tryPostPurchaseOrderOutbox(
    companyId: string,
    item: SyncPushRequest['outbox_items'][number],
    actorUserId?: string
  ): Promise<{ ok: true; purchaseOrder?: PurchaseOrderRecord } | { ok: false; reason: string }> {
    const entity = item.entity;
    if (
      entity !== 'purchase_order' &&
      entity !== 'purchase_order_submit' &&
      entity !== 'purchase_order_receive' &&
      entity !== 'purchase_order_pullout' &&
      entity !== 'purchase_order_delivery' &&
      entity !== 'purchase_order_complete' &&
      entity !== 'purchase_order_cancel' &&
      entity !== 'purchase_order_attachment'
    ) {
      return { ok: true };
    }
    if (!this.purchaseOrdersService) {
      return { ok: true };
    }

    const payload = item.payload ?? {};
    const payloadActorUserId =
      this.asString(
        payload.actor_user_id ??
          payload.actorUserId ??
          payload.user_id ??
          payload.userId
      ) ?? actorUserId ?? null;
    const purchaseOrderId = this.asString(
      payload.purchase_order_id ??
        payload.purchaseOrderId ??
        payload.po_id ??
        payload.poId ??
        payload.id
    );

    try {
      if (entity === 'purchase_order') {
        const branchId = this.asString(payload.branch_id ?? payload.branchId);
        const locationId = this.asString(payload.location_id ?? payload.locationId);
        const supplierId = this.asString(payload.supplier_id ?? payload.supplierId);
        const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
        const lines = linesRaw
          .map((row) => {
            const line = (row as Record<string, unknown>) ?? {};
            const productId = this.asString(line.product_id ?? line.productId);
            const orderedQty = this.asNumber(line.ordered_qty ?? line.orderedQty ?? line.quantity);
            const unitCost = this.asNumber(line.unit_cost ?? line.unitCost);
            if (!productId || orderedQty <= 0 || unitCost <= 0) {
              return null;
            }
            return {
              product_id: productId,
              ordered_qty: orderedQty,
              unit_cost: unitCost,
              notes: this.asString(line.notes) ?? null
            };
          })
          .filter((line): line is { product_id: string; ordered_qty: number; unit_cost: number; notes: string | null } => Boolean(line));

        if (!branchId || !locationId || !supplierId || lines.length === 0) {
          return {
            ok: false,
            reason:
              'Purchase order sync payload is missing branch/location/supplier/lines'
          };
        }

        const created = await this.purchaseOrdersService.create(companyId, payloadActorUserId, {
          po_number: this.asString(payload.po_number ?? payload.poNumber) ?? undefined,
          branch_id: branchId,
          location_id: locationId,
          supplier_id: supplierId,
          notes: this.asString(payload.notes) ?? null,
          lines
        });
        return { ok: true, purchaseOrder: created };
      }

      if (!purchaseOrderId) {
        return {
          ok: false,
          reason: 'Purchase order sync payload is missing purchase_order_id'
        };
      }

      if (entity === 'purchase_order_submit') {
        const submitted = await this.purchaseOrdersService.submit(
          companyId,
          purchaseOrderId,
          payloadActorUserId
        );
        return { ok: true, purchaseOrder: submitted };
      }

      if (entity === 'purchase_order_receive') {
        const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
        const lines: Array<{
          purchase_order_line_id: string;
          quantity: number;
          unit_cost?: number;
        }> = [];
        for (const row of linesRaw) {
          const line = (row as Record<string, unknown>) ?? {};
          const poLineId = this.asString(
            line.purchase_order_line_id ?? line.purchaseOrderLineId
          );
          const quantity = this.asNumber(line.quantity);
          const unitCostRaw = line.unit_cost ?? line.unitCost;
          const unitCost =
            unitCostRaw === undefined || unitCostRaw === null
              ? undefined
              : this.asNumber(unitCostRaw);
          if (!poLineId || quantity <= 0) {
            continue;
          }
          const parsedLine: {
            purchase_order_line_id: string;
            quantity: number;
            unit_cost?: number;
          } = {
            purchase_order_line_id: poLineId,
            quantity
          };
          if (unitCost !== undefined) {
            parsedLine.unit_cost = unitCost;
          }
          lines.push(parsedLine);
        }
        if (lines.length === 0) {
          return { ok: false, reason: 'Purchase order receive requires at least one line' };
        }
        const received = await this.purchaseOrdersService.receive(
          companyId,
          purchaseOrderId,
          payloadActorUserId,
          {
            notes: this.asString(payload.notes) ?? null,
            lines
          }
        );
        return { ok: true, purchaseOrder: received };
      }

      if (entity === 'purchase_order_pullout') {
        const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
        const lines: Array<{
          purchase_order_line_id: string;
          quantity: number;
          unit_cost?: number;
        }> = [];
        for (const row of linesRaw) {
          const line = (row as Record<string, unknown>) ?? {};
          const poLineId = this.asString(
            line.purchase_order_line_id ?? line.purchaseOrderLineId
          );
          const quantity = this.asNumber(line.quantity);
          const unitCostRaw = line.unit_cost ?? line.unitCost;
          const unitCost =
            unitCostRaw === undefined || unitCostRaw === null
              ? undefined
              : this.asNumber(unitCostRaw);
          if (!poLineId || quantity <= 0) {
            continue;
          }
          const parsedLine: {
            purchase_order_line_id: string;
            quantity: number;
            unit_cost?: number;
          } = {
            purchase_order_line_id: poLineId,
            quantity
          };
          if (unitCost !== undefined) {
            parsedLine.unit_cost = unitCost;
          }
          lines.push(parsedLine);
        }
        if (lines.length === 0) {
          return { ok: false, reason: 'Purchase order pullout requires at least one line' };
        }
        const pullout = await this.purchaseOrdersService.pullout(
          companyId,
          purchaseOrderId,
          payloadActorUserId,
          {
            notes: this.asString(payload.notes) ?? null,
            lines
          }
        );
        return { ok: true, purchaseOrder: pullout };
      }

      if (entity === 'purchase_order_delivery') {
        const parseLines = (raw: unknown[]): Array<{
          purchase_order_line_id: string;
          quantity: number;
          unit_cost?: number;
        }> => {
          const result: Array<{ purchase_order_line_id: string; quantity: number; unit_cost?: number }> = [];
          for (const row of raw) {
            const line = (row as Record<string, unknown>) ?? {};
            const poLineId = this.asString(line.purchase_order_line_id ?? line.purchaseOrderLineId);
            const quantity = this.asNumber(line.quantity);
            const unitCostRaw = line.unit_cost ?? line.unitCost;
            if (!poLineId || quantity <= 0) {
              continue;
            }
            const parsed: { purchase_order_line_id: string; quantity: number; unit_cost?: number } = {
              purchase_order_line_id: poLineId,
              quantity
            };
            if (unitCostRaw !== undefined && unitCostRaw !== null) {
              parsed.unit_cost = this.asNumber(unitCostRaw);
            }
            result.push(parsed);
          }
          return result;
        };

        const parsePulloutLines = (raw: unknown[]): Array<{
          purchase_order_line_id: string;
          quantity: number;
          unit_cost?: number;
          pullout_reason?: PurchaseOrderPulloutReason | null;
        }> => {
          return parseLines(raw).map((line, idx) => {
            const row = (raw[idx] as Record<string, unknown>) ?? {};
            const reasonRaw = this.asString(row.pullout_reason ?? row.pulloutReason);
            const validReasons: PurchaseOrderPulloutReason[] = [
              'EXPIRED', 'DAMAGED', 'WRONG_ITEM', 'OVERDELIVERY', 'EMPTIES', 'OTHER'
            ];
            const pulloutReason = validReasons.includes(reasonRaw as PurchaseOrderPulloutReason)
              ? (reasonRaw as PurchaseOrderPulloutReason)
              : null;
            return { ...line, pullout_reason: pulloutReason };
          });
        };

        const receiveLines = parseLines(Array.isArray(payload.receive_lines) ? payload.receive_lines : []);
        const pulloutLines = parsePulloutLines(Array.isArray(payload.pullout_lines) ? payload.pullout_lines : []);

        if (receiveLines.length === 0 && pulloutLines.length === 0) {
          return { ok: false, reason: 'Delivery post requires at least one receive or pullout line' };
        }

        const result = await this.purchaseOrdersService.receivePullout(
          companyId,
          purchaseOrderId,
          payloadActorUserId,
          {
            reference_no: this.asString(payload.reference_no ?? payload.referenceNo) ?? null,
            notes: this.asString(payload.notes) ?? null,
            receive_lines: receiveLines,
            pullout_lines: pulloutLines
          }
        );
        return { ok: true, purchaseOrder: result };
      }

      if (entity === 'purchase_order_complete') {
        const completed = await this.purchaseOrdersService.complete(
          companyId,
          purchaseOrderId,
          payloadActorUserId
        );
        return { ok: true, purchaseOrder: completed };
      }

      if (entity === 'purchase_order_cancel') {
        const cancelled = await this.purchaseOrdersService.cancel(
          companyId,
          purchaseOrderId,
          payloadActorUserId,
          this.asString(payload.reason) ?? null
        );
        return { ok: true, purchaseOrder: cancelled };
      }

      if (entity === 'purchase_order_attachment') {
        const fileName = this.asString(payload.file_name ?? payload.fileName);
        const mimeType = this.asString(payload.mime_type ?? payload.mimeType);
        const sizeBytes = Math.trunc(this.asNumber(payload.size_bytes ?? payload.sizeBytes));
        const dataBase64 = this.asString(payload.data_base64 ?? payload.dataBase64);
        if (!fileName || !mimeType || !sizeBytes || !dataBase64) {
          return {
            ok: false,
            reason:
              'Purchase order attachment payload is missing file_name/mime_type/size_bytes/data_base64'
          };
        }
        await this.purchaseOrdersService.addAttachment(companyId, purchaseOrderId, {
          file_name: fileName,
          mime_type: mimeType,
          size_bytes: sizeBytes,
          data_base64: dataBase64,
          source_channel: this.asString(payload.source_channel ?? payload.sourceChannel) ?? 'sync'
        });
        const detail = await this.purchaseOrdersService.detail(companyId, purchaseOrderId);
        return { ok: true, purchaseOrder: detail };
      }
    } catch (cause) {
      const message =
        cause instanceof Error
          ? cause.message
          : 'Purchase order posting failed during sync';
      return { ok: false, reason: message };
    }

    return { ok: true };
  }

  private async validateTransfer(
    companyId: string,
    action: string,
    payload: Record<string, unknown>
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (action !== 'create') {
      return { ok: true };
    }

    const source = this.asString(payload.source_location_id ?? payload.sourceLocationId);
    const destination = this.asString(payload.destination_location_id ?? payload.destinationLocationId);
    const rawMode = this.asString(payload.transfer_mode ?? payload.transferMode)?.toUpperCase() ?? 'GENERAL';
    const transferMode =
      rawMode === 'SUPPLIER_RESTOCK_IN' ||
      rawMode === 'SUPPLIER_RESTOCK_OUT' ||
      rawMode === 'CREATE' ||
      rawMode === 'USED' ||
      rawMode === 'CONVERT' ||
      rawMode === 'INTER_STORE_TRANSFER' ||
      rawMode === 'STORE_TO_WAREHOUSE' ||
      rawMode === 'WAREHOUSE_TO_STORE' ||
      rawMode === 'GENERAL'
        ? rawMode
        : 'GENERAL';
    const isRestockIn = transferMode === 'SUPPLIER_RESTOCK_IN';
    const isRestockOut = transferMode === 'SUPPLIER_RESTOCK_OUT';
    const isCreate = transferMode === 'CREATE';
    const isUsed = transferMode === 'USED';
    const isConvert = transferMode === 'CONVERT';
    const isAdjustment = isRestockIn || isRestockOut || isCreate || isUsed || isConvert;
    const shiftId = this.asString(payload.shift_id ?? payload.shiftId);
    const requestedBy = this.asString(
      payload.requested_by_user_id ??
        payload.requestedByUserId ??
        payload.user_id ??
        payload.userId
    );
    const linesRaw = Array.isArray(payload.lines) ? payload.lines : [];
    if (!source || !destination || linesRaw.length === 0 || !shiftId) {
      return {
        ok: false,
        reason: 'Transfer payload missing required source/destination/shift_id/lines'
      };
    }
    if (!isAdjustment && source === destination) {
      return {
        ok: false,
        reason: 'source_location_id and destination_location_id must be different'
      };
    }

    const shiftValidation = await this.validateTransferShiftLink(companyId, shiftId, requestedBy);
    if (!shiftValidation.ok) {
      return shiftValidation;
    }

    const parsed = linesRaw.map((line) => {
      const row = (line as Record<string, unknown>) ?? {};
      const productId = this.asString(row.product_id ?? row.productId);
      const qtyFull = this.asNumber(row.qty_full ?? row.qtyFull ?? row.quantity ?? 0);
      const qtyEmpty = this.asNumber(row.qty_empty ?? row.qtyEmpty ?? 0);
      return { productId, qtyFull, qtyEmpty };
    });

    const validated: Array<{ productId: string; qtyFull: number; qtyEmpty: number }> = [];
    for (const line of parsed) {
      if (!line.productId) {
        return { ok: false, reason: 'Transfer line product_id is required' };
      }
      if (line.qtyFull < 0 || line.qtyEmpty < 0) {
        return { ok: false, reason: 'Transfer quantities must be non-negative' };
      }
      if (line.qtyFull === 0 && line.qtyEmpty === 0) {
        return { ok: false, reason: `line ${line.productId} must move qty_full or qty_empty` };
      }
      validated.push({ productId: line.productId, qtyFull: line.qtyFull, qtyEmpty: line.qtyEmpty });
    }

    for (const line of validated) {
      const sourceBucket = this.getInventory(companyId, source, line.productId);
      if (isRestockIn) {
        continue;
      }
      if (isRestockOut || !isAdjustment) {
        if (sourceBucket.qty_full < line.qtyFull || sourceBucket.qty_empty < line.qtyEmpty) {
          return {
            ok: false,
            reason: `Insufficient stock for ${line.productId} at ${source}: full=${sourceBucket.qty_full}, empty=${sourceBucket.qty_empty}`
          };
        }
        continue;
      }
      if ((isCreate || isConvert) && sourceBucket.qty_empty < line.qtyEmpty) {
        return {
          ok: false,
          reason: `Insufficient EMPTY stock for ${line.productId} at ${source}: empty=${sourceBucket.qty_empty}`
        };
      }
      if (isUsed && sourceBucket.qty_full < line.qtyFull) {
        return {
          ok: false,
          reason: `Insufficient FULL stock for ${line.productId} at ${source}: full=${sourceBucket.qty_full}`
        };
      }
    }

    const inventory = this.getCompanyInventory(companyId);
    for (const line of validated) {
      const sourceBucket = this.getInventory(companyId, source, line.productId);
      const destinationBucket = this.getInventory(companyId, destination, line.productId);

      if (isRestockIn) {
        inventory.set(this.inventoryKey(destination, line.productId), {
          qty_full: Number((destinationBucket.qty_full + line.qtyFull).toFixed(4)),
          qty_empty: Number((destinationBucket.qty_empty + line.qtyEmpty).toFixed(4))
        });
        continue;
      }

      if (isRestockOut) {
        inventory.set(this.inventoryKey(source, line.productId), {
          qty_full: Number((sourceBucket.qty_full - line.qtyFull).toFixed(4)),
          qty_empty: Number((sourceBucket.qty_empty - line.qtyEmpty).toFixed(4))
        });
        continue;
      }

      if (isCreate) {
        const key = this.inventoryKey(destination, line.productId);
        const current = this.getInventory(companyId, destination, line.productId);
        inventory.set(key, {
          qty_full: Number((current.qty_full + line.qtyFull).toFixed(4)),
          qty_empty: Number((current.qty_empty - line.qtyEmpty).toFixed(4))
        });
        continue;
      }

      if (isUsed) {
        const key = this.inventoryKey(destination, line.productId);
        const current = this.getInventory(companyId, destination, line.productId);
        inventory.set(key, {
          qty_full: Number((current.qty_full - line.qtyFull).toFixed(4)),
          qty_empty: Number((current.qty_empty + line.qtyEmpty).toFixed(4))
        });
        continue;
      }

      if (isConvert) {
        const key = this.inventoryKey(destination, line.productId);
        const current = this.getInventory(companyId, destination, line.productId);
        inventory.set(key, {
          qty_full: Number((current.qty_full + line.qtyEmpty).toFixed(4)),
          qty_empty: Number((current.qty_empty - line.qtyEmpty).toFixed(4))
        });
        continue;
      }

      if (isUsed) {
        const key = this.inventoryKey(destination, line.productId);
        const current = this.getInventory(companyId, destination, line.productId);
        inventory.set(key, {
          qty_full: Number((current.qty_full - line.qtyFull).toFixed(4)),
          qty_empty: Number((current.qty_empty + line.qtyFull).toFixed(4))
        });
        continue;
      }

      inventory.set(this.inventoryKey(source, line.productId), {
        qty_full: Number((sourceBucket.qty_full - line.qtyFull).toFixed(4)),
        qty_empty: Number((sourceBucket.qty_empty - line.qtyEmpty).toFixed(4))
      });
      inventory.set(this.inventoryKey(destination, line.productId), {
        qty_full: Number((destinationBucket.qty_full + line.qtyFull).toFixed(4)),
        qty_empty: Number((destinationBucket.qty_empty + line.qtyEmpty).toFixed(4))
      });
    }

    return { ok: true };
  }

  private async validateTransferShiftLink(
    companyId: string,
    shiftId: string,
    requestedByUserId?: string | null
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const shifts = this.getCompanyShifts(companyId);
    const hydratedShift = await this.hydrateShiftFromDatastore(companyId, shiftId);
    const shift = shifts.get(shiftId) ?? hydratedShift;
    if (!shift || shift.status !== 'OPEN') {
      return { ok: false, reason: 'Transfer requires an OPEN shift' };
    }
    if (requestedByUserId?.trim() && shift.user_id && shift.user_id !== requestedByUserId.trim()) {
      return {
        ok: false,
        reason: 'Transfer shift is not owned by requesting cashier'
      };
    }
    return { ok: true };
  }

  private async validateDeliveryOrder(
    companyId: string,
    action: string,
    payload: Record<string, unknown>
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const id = this.asString(payload.id ?? payload.delivery_order_id);
    if (!id) {
      return { ok: false, reason: 'Delivery order id is required' };
    }

    const deliveryOrders = this.getCompanyDeliveryOrders(companyId);
    const existing = deliveryOrders.get(id);
    if (action === 'create') {
      const orderType = this.normalizeOrderType(payload.order_type ?? payload.orderType);
      if (!orderType) {
        return { ok: false, reason: 'Delivery order type must be PICKUP or DELIVERY' };
      }
      const personnel = this.normalizeDeliveryPersonnel(payload);
      if (orderType === 'DELIVERY' && personnel.length === 0) {
        return { ok: false, reason: 'Delivery order requires assigned personnel for rider dispatch' };
      }

      const status = this.normalizeDeliveryStatus(payload.status) ?? 'CREATED';
      const createdStatus =
        orderType === 'DELIVERY' && status === 'CREATED' && personnel.length > 0
          ? 'ASSIGNED'
          : status;

      deliveryOrders.set(id, { status: createdStatus, orderType });
      return { ok: true };
    }

    if (action === 'status_update' || action === 'update') {
      if (!existing) {
        return { ok: false, reason: 'Delivery order not found for status update' };
      }

      const nextStatus = this.normalizeDeliveryStatus(payload.status);
      if (!nextStatus) {
        return { ok: false, reason: 'Delivery status is required and invalid' };
      }

      const allowed = this.allowedNextDeliveryStatuses(existing.status);
      if (!allowed.has(nextStatus)) {
        return { ok: false, reason: `Invalid delivery status transition: ${existing.status} -> ${nextStatus}` };
      }

      deliveryOrders.set(id, { ...existing, status: nextStatus });
      return { ok: true };
    }

    return { ok: true };
  }

  private async validateShift(
    companyId: string,
    action: string,
    payload: Record<string, unknown>,
    context?: { deviceId?: string; actorUserId?: string }
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const shifts = this.getCompanyShifts(companyId);
    if (action === 'open') {
      const id = this.asString(payload.id);
      if (!id) {
        return { ok: false, reason: 'Shift id is required for open action' };
      }
      const openingCash = this.asNumber(payload.opening_cash ?? payload.openingCash);
      if (openingCash < 0) {
        return { ok: false, reason: 'Opening cash cannot be negative' };
      }

      const persisted = await this.persistShiftOpenToDatastore(
        companyId,
        id,
        payload,
        Number(openingCash.toFixed(2)),
        context
      );
      if (!persisted) {
        return { ok: false, reason: 'Shift open could not be saved. Retry sync.' };
      }

      shifts.set(id, {
        id,
        status: 'OPEN',
        opening_cash: Number(openingCash.toFixed(2)),
        closing_cash: undefined,
        balance: Number(openingCash.toFixed(2)),
        opened_at: new Date().toISOString(),
        closed_at: undefined,
        branch_id: this.asString(payload.branch_id ?? payload.branchId) ?? undefined,
        location_id: this.asString(payload.location_id ?? payload.locationId) ?? undefined,
        user_id:
          context?.actorUserId?.trim() ||
          this.asString(payload.user_id ?? payload.userId) ||
          undefined,
        device_id: context?.deviceId?.trim() || undefined
      });
      return { ok: true };
    }

    if (action === 'close') {
      const id = this.asString(payload.id);
      if (!id) {
        return { ok: false, reason: 'Shift id is required for close action' };
      }

      const hydratedShift = await this.hydrateShiftFromDatastore(companyId, id);
      const shift = shifts.get(id) ?? hydratedShift;
      if (!shift || shift.status !== 'OPEN') {
        return { ok: false, reason: 'Shift must be OPEN before close action' };
      }

      const closingCash = this.asNumber(payload.closing_cash ?? payload.closingCash);
      if (closingCash < 0) {
        return { ok: false, reason: 'Closing cash cannot be negative' };
      }
      const closedAtIso = new Date().toISOString();

      shifts.set(id, {
        ...shift,
        status: 'CLOSED',
        closing_cash: Number(closingCash.toFixed(2)),
        balance: Number(closingCash.toFixed(2)),
        closed_at: closedAtIso
      });
      const shiftSecurity = await this.assessShiftCloseSecurity(companyId, {
        shiftId: id,
        branchId:
          shift.branch_id ??
          this.asString(payload.branch_id ?? payload.branchId) ??
          null,
        openedAt: shift.opened_at,
        closedAt: closedAtIso,
        payload
      });
      await this.persistShiftCloseToDatastore(
        companyId,
        id,
        payload,
        Number(closingCash.toFixed(2)),
        context,
        shiftSecurity
      );
      return { ok: true };
    }

    return { ok: true };
  }

  private async assessShiftCloseSecurity(
    companyId: string,
    input: {
      shiftId: string;
      branchId: string | null;
      openedAt: string | undefined;
      closedAt: string;
      payload: Record<string, unknown>;
    }
  ): Promise<ShiftCloseSecurityAssessment | null> {
    if (!(await this.isTenantAddonEnabled('shift_security_controls', companyId))) {
      return null;
    }
    const cashVariance = this.readShiftCashVariance(input.payload);
    const discrepancyTolerance = this.readShiftDiscrepancyTolerance();
    const discrepancyReasons: string[] = [];
    if (cashVariance !== null && Math.abs(cashVariance) > discrepancyTolerance) {
      discrepancyReasons.push('cash_variance_exceeds_tolerance');
    }

    const openedAt = this.parseSafeDate(input.openedAt);
    const closedAt = this.parseSafeDate(input.closedAt) ?? new Date();
    if (!this.tenantRouter || !input.branchId || !openedAt) {
      return {
        cash_variance: cashVariance,
        discrepancy_tolerance: discrepancyTolerance,
        item_logs_count: 0,
        posted_sale_count: 0,
        discrepancy_detected: discrepancyReasons.length > 0,
        discrepancy_reasons: discrepancyReasons
      };
    }

    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        sale?: {
          count: (args: {
            where: { companyId: string; shiftId: string; postedAt: { not: null } };
          }) => Promise<number>;
        };
        inventoryLedger?: {
          findMany: (args: {
            where: {
              companyId: string;
              location: { branchId: string };
              createdAt: { gte: Date; lte: Date };
            };
            select: {
              id: true;
              qtyDelta: true;
              referenceType: true;
            };
          }) => Promise<
            Array<{
              id: string;
              qtyDelta: unknown;
              referenceType: string;
            }>
          >;
        };
        eventStockMovement?: {
          findMany: (args: {
            where: {
              companyId: string;
              ledgerId: { in: string[] };
            };
            select: {
              ledgerId: true;
              payload: true;
              createdAt: true;
            };
            orderBy: { createdAt: 'desc' };
          }) => Promise<Array<{ ledgerId: string; payload: unknown; createdAt: Date }>>;
        };
      };

      const postedSaleCount =
        client.sale && typeof client.sale.count === 'function'
          ? await client.sale.count({
              where: {
                companyId,
                shiftId: input.shiftId,
                postedAt: { not: null }
              }
            })
          : 0;
      const itemLogsCount = await this.countShiftItemLogRows(
        client,
        companyId,
        input.branchId,
        openedAt,
        closedAt
      );

      if (postedSaleCount > 0 && itemLogsCount === 0) {
        discrepancyReasons.push('sales_posted_without_item_logs');
      }

      return {
        cash_variance: cashVariance,
        discrepancy_tolerance: discrepancyTolerance,
        item_logs_count: itemLogsCount,
        posted_sale_count: postedSaleCount,
        discrepancy_detected: discrepancyReasons.length > 0,
        discrepancy_reasons: discrepancyReasons
      };
    } catch {
      return {
        cash_variance: cashVariance,
        discrepancy_tolerance: discrepancyTolerance,
        item_logs_count: 0,
        posted_sale_count: 0,
        discrepancy_detected: discrepancyReasons.length > 0,
        discrepancy_reasons: discrepancyReasons
      };
    }
  }

  private async countShiftItemLogRows(
    client: {
      inventoryLedger?: {
        findMany: (args: {
          where: {
            companyId: string;
            location: { branchId: string };
            createdAt: { gte: Date; lte: Date };
          };
          select: {
            id: true;
            qtyDelta: true;
            referenceType: true;
          };
        }) => Promise<
          Array<{
            id: string;
            qtyDelta: unknown;
            referenceType: string;
          }>
        >;
      };
      eventStockMovement?: {
        findMany: (args: {
          where: {
            companyId: string;
            ledgerId: { in: string[] };
          };
          select: {
            ledgerId: true;
            payload: true;
            createdAt: true;
          };
          orderBy: { createdAt: 'desc' };
        }) => Promise<Array<{ ledgerId: string; payload: unknown; createdAt: Date }>>;
      };
    },
    companyId: string,
    branchId: string,
    openedAt: Date,
    closedAt: Date
  ): Promise<number> {
    if (!client.inventoryLedger || typeof client.inventoryLedger.findMany !== 'function') {
      return 0;
    }
    const ledgers = await client.inventoryLedger.findMany({
      where: {
        companyId,
        location: { branchId },
        createdAt: { gte: openedAt, lte: closedAt }
      },
      select: {
        id: true,
        qtyDelta: true,
        referenceType: true
      }
    });
    if (ledgers.length === 0) {
      return 0;
    }

    const payloadByLedgerId = new Map<string, unknown>();
    if (client.eventStockMovement && typeof client.eventStockMovement.findMany === 'function') {
      const stockEvents = await client.eventStockMovement.findMany({
        where: {
          companyId,
          ledgerId: { in: ledgers.map((row) => row.id) }
        },
        select: {
          ledgerId: true,
          payload: true,
          createdAt: true
        },
        orderBy: { createdAt: 'desc' }
      });
      for (const event of stockEvents) {
        if (payloadByLedgerId.has(event.ledgerId)) {
          continue;
        }
        payloadByLedgerId.set(event.ledgerId, event.payload);
      }
    }

    let count = 0;
    for (const ledger of ledgers) {
      const payload = payloadByLedgerId.get(ledger.id);
      if (this.isSystemOnlyShiftItemLogRow(ledger.referenceType, payload)) {
        continue;
      }
      const qtyDelta = this.roundQty(this.asNumber(ledger.qtyDelta));
      const split = this.parseShiftMovementSplit(payload);
      if (Math.abs(qtyDelta) > 0 || Math.abs(split.qty_full_delta) > 0 || Math.abs(split.qty_empty_delta) > 0) {
        count += 1;
      }
    }
    return count;
  }

  private parseShiftMovementSplit(payload: unknown): { qty_full_delta: number; qty_empty_delta: number } {
    const obj = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
    const full =
      this.toOptionalNumber(obj?.full_delta) ??
      this.toOptionalNumber(obj?.qty_full_delta) ??
      this.toOptionalNumber(obj?.qtyFullDelta) ??
      this.toOptionalNumber(obj?.qty_full) ??
      0;
    const empty =
      this.toOptionalNumber(obj?.empty_delta) ??
      this.toOptionalNumber(obj?.qty_empty_delta) ??
      this.toOptionalNumber(obj?.qtyEmptyDelta) ??
      this.toOptionalNumber(obj?.qty_empty) ??
      0;
    return {
      qty_full_delta: this.roundQty(full),
      qty_empty_delta: this.roundQty(empty)
    };
  }

  private isSystemOnlyShiftItemLogRow(referenceType: string, payload: unknown): boolean {
    const refType = String(referenceType ?? '').trim().toUpperCase();
    if (refType.includes('REPLAY') || refType.includes('SYSTEM')) {
      return true;
    }
    const obj = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
    const source = this.asString(obj?.source)?.toUpperCase();
    if (!source) {
      return false;
    }
    return source.includes('REPLAY') || source === 'SYSTEM' || source.includes('SYSTEM_ONLY');
  }

  private readShiftCashVariance(payload: Record<string, unknown>): number | null {
    const value = payload.cash_variance ?? payload.cashVariance;
    const parsed = this.toOptionalNumber(value);
    if (parsed === null) {
      return null;
    }
    return Number(parsed.toFixed(2));
  }

  private readShiftDiscrepancyTolerance(): number {
    const raw = process.env.VPOS_SHIFT_DISCREPANCY_TOLERANCE?.trim();
    if (!raw) {
      return 0;
    }
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return 0;
    }
    return Number(parsed.toFixed(4));
  }

  private parseSafeDate(value: unknown): Date | null {
    if (typeof value !== 'string') {
      return null;
    }
    const normalized = value.trim();
    if (!normalized) {
      return null;
    }
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) {
      return null;
    }
    return parsed;
  }

  private toOptionalNumber(value: unknown): number | null {
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string') {
      const normalized = value.trim();
      if (!normalized) {
        return null;
      }
      const parsed = Number.parseFloat(normalized);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (typeof value === 'object' && value && 'toString' in value) {
      const parsed = Number.parseFloat(String(value));
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  private async sendShiftDiscrepancyAlertEmail(
    companyId: string,
    shiftId: string,
    actorUserId: string | null,
    assessment: ShiftCloseSecurityAssessment
  ): Promise<void> {
    const apiKey = process.env.RESEND_API_KEY?.trim();
    if (!apiKey || !this.tenantRouter) {
      return;
    }
    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        company?: {
          findUnique: (args: {
            where: { id: string };
            select: { code: true; name: true; tenantEmail: true };
          }) => Promise<{ code: string; name: string; tenantEmail: string | null } | null>;
        };
        user?: {
          findMany: (args: {
            where: {
              companyId: string;
              isActive: boolean;
              userRoles: {
                some: {
                  role: {
                    name: {
                      in: string[];
                    };
                  };
                };
              };
            };
            select: { email: true; fullName: true };
          }) => Promise<Array<{ email: string; fullName: string }>>;
        };
      };
      if (!client.company || !client.user) {
        return;
      }
      const [company, ownerUsers] = await Promise.all([
        client.company.findUnique({
          where: { id: companyId },
          select: { code: true, name: true, tenantEmail: true }
        }),
        client.user.findMany({
          where: {
            companyId,
            isActive: true,
            userRoles: {
              some: {
                role: {
                  name: { in: ['owner', 'admin', 'platform_owner'] }
                }
              }
            }
          },
          select: { email: true, fullName: true }
        })
      ]);
      const recipients = new Set<string>();
      if (company?.tenantEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(company.tenantEmail.trim())) {
        recipients.add(company.tenantEmail.trim().toLowerCase());
      }
      for (const user of ownerUsers) {
        const email = user.email?.trim().toLowerCase();
        if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          recipients.add(email);
        }
      }
      if (recipients.size === 0) {
        return;
      }

      const from = process.env.RESEND_FROM_EMAIL?.trim() || 'VPOS <onboarding@vmjamtech.com>';
      const discrepancyLines = assessment.discrepancy_reasons.length > 0
        ? assessment.discrepancy_reasons.map((entry) => `- ${entry}`).join('\n')
        : '- mismatch_detected';
      const cashVarianceText =
        assessment.cash_variance === null ? 'n/a' : assessment.cash_variance.toFixed(2);
      const toleranceText = assessment.discrepancy_tolerance.toFixed(2);
      const subject = `[VPOS] Shift discrepancy alert - ${company?.code ?? companyId}`;
      const text = [
        `Company: ${company?.name ?? companyId}`,
        `Shift ID: ${shiftId}`,
        `Actor User ID: ${actorUserId ?? '-'}`,
        `Cash Variance: ${cashVarianceText}`,
        `Tolerance: ${toleranceText}`,
        `Posted Sales Count: ${assessment.posted_sale_count}`,
        `Item Logs Count: ${assessment.item_logs_count}`,
        'Discrepancy reasons:',
        discrepancyLines
      ].join('\n');

      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from,
          to: [...recipients],
          subject,
          text
        })
      });
    } catch {
      // Keep discrepancy notification non-blocking.
    }
  }

  private async validateShiftCashEntry(
    companyId: string,
    action: string,
    payload: Record<string, unknown>
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (action !== 'create') {
      return { ok: true };
    }

    const shiftId = this.asString(payload.shift_id ?? payload.shiftId);
    const direction = this.asString(payload.direction)?.toUpperCase();
    const amount = this.asNumber(payload.amount);
    const entryId = this.asString(payload.id);
    if (!shiftId || !entryId || !direction) {
      return { ok: false, reason: 'Shift cash payload missing id/shift/direction' };
    }
    if (amount <= 0) {
      return { ok: false, reason: 'Shift cash amount must be greater than zero' };
    }
    if (direction !== 'IN' && direction !== 'OUT') {
      return { ok: false, reason: 'Shift cash direction must be IN or OUT' };
    }

    const shifts = this.getCompanyShifts(companyId);
    const hydratedShift = await this.hydrateShiftFromDatastore(companyId, shiftId);
    const shift = hydratedShift ?? shifts.get(shiftId);
    if (!shift || shift.status !== 'OPEN') {
      return { ok: false, reason: 'Shift cash requires an OPEN shift' };
    }
    if (direction === 'OUT' && shift.balance < amount) {
      return { ok: false, reason: 'Insufficient shift cash balance for shift cash OUT' };
    }

    const persisted = await this.persistShiftCashEntryToDatastore(companyId, {
      id: entryId,
      shift_id: shiftId,
      direction: direction as 'IN' | 'OUT',
      amount: Number(amount.toFixed(2)),
      notes: this.asString(payload.notes) ?? null,
      created_at: this.asString(payload.created_at ?? payload.createdAt) ?? new Date().toISOString()
    });
    if (!persisted) {
      return { ok: false, reason: 'Shift cash entry could not be saved. Retry sync.' };
    }

    const appliedEntries = this.getAppliedShiftCashEntryIds(companyId);
    if (appliedEntries.has(entryId)) {
      return { ok: true };
    }

    const updatedBalance = Number(
      (shift.balance + (direction === 'IN' ? amount : -amount)).toFixed(2)
    );
    shifts.set(shiftId, { ...shift, balance: updatedBalance });
    appliedEntries.add(entryId);
    return { ok: true };
  }

  private async validatePettyCash(
    companyId: string,
    action: string,
    payload: Record<string, unknown>
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (action !== 'create') {
      return { ok: true };
    }

    const shiftId = this.asString(payload.shift_id ?? payload.shiftId);
    const categoryCode = this.asString(payload.category_code ?? payload.categoryCode);
    const direction = this.asString(payload.direction)?.toUpperCase();
    const amount = this.asNumber(payload.amount);

    if (!shiftId || !categoryCode || !direction) {
      return { ok: false, reason: 'Petty cash payload missing shift/category/direction' };
    }
    if (amount <= 0) {
      return { ok: false, reason: 'Petty cash amount must be greater than zero' };
    }

    const attachmentResult = await this.normalizePettyCashAttachmentInputs(companyId, payload);
    if (!attachmentResult.ok) {
      return { ok: false, reason: attachmentResult.reason };
    }
    const attachments = attachmentResult.attachments;

    const shifts = this.getCompanyShifts(companyId);
    const hydratedShift = await this.hydrateShiftFromDatastore(companyId, shiftId);
    const shift = hydratedShift ?? shifts.get(shiftId);
    if (!shift || shift.status !== 'OPEN') {
      return { ok: false, reason: 'Petty cash requires an OPEN shift' };
    }

    if (direction === 'OUT') {
      if (shift.balance < amount) {
        return { ok: false, reason: 'Insufficient shift cash balance for petty cash OUT' };
      }
      const updatedBalance = Number((shift.balance - amount).toFixed(2));
      shifts.set(shiftId, { ...shift, balance: updatedBalance });
      const entry: PettyCashEntryRecord = {
        id: this.asString(payload.id) ?? `petty-${Date.now()}`,
        shift_id: shiftId,
        category_code: categoryCode,
        direction: 'OUT',
        amount: Number(amount.toFixed(2)),
        notes: this.asString(payload.notes),
        posted_at: new Date().toISOString(),
        balance_after: updatedBalance,
        attachments: this.stripPettyCashAttachmentBinary(attachments)
      };
      this.recordPettyCashEntry(companyId, entry);
      await this.persistPettyCashToDatastore(companyId, entry, attachments);
      return { ok: true };
    }

    if (direction === 'IN') {
      const updatedBalance = Number((shift.balance + amount).toFixed(2));
      shifts.set(shiftId, { ...shift, balance: updatedBalance });
      const entry: PettyCashEntryRecord = {
        id: this.asString(payload.id) ?? `petty-${Date.now()}`,
        shift_id: shiftId,
        category_code: categoryCode,
        direction: 'IN',
        amount: Number(amount.toFixed(2)),
        notes: this.asString(payload.notes),
        posted_at: new Date().toISOString(),
        balance_after: updatedBalance,
        attachments: this.stripPettyCashAttachmentBinary(attachments)
      };
      this.recordPettyCashEntry(companyId, entry);
      await this.persistPettyCashToDatastore(companyId, entry, attachments);
      return { ok: true };
    }

    return { ok: false, reason: 'Petty cash direction must be IN or OUT' };
  }

  private validateCylinderEvent(
    companyId: string,
    action: string,
    payload: Record<string, unknown>
  ): { ok: true } | { ok: false; reason: string } {
    const normalizedAction = action.toLowerCase();
    const cylinders = this.getCompanyCylinders(companyId);
    if (normalizedAction === 'issue') {
      const serial = this.asString(payload.serial);
      const from = this.asString(payload.from_location_id);
      const to = this.asString(payload.to_location_id);
      if (!serial || !from || !to) {
        return { ok: false, reason: 'Cylinder issue requires serial/from_location_id/to_location_id' };
      }
      const cylinder = cylinders.get(serial);
      if (!cylinder) {
        return { ok: false, reason: 'Cylinder serial not found' };
      }
      if (cylinder.status !== 'FULL') {
        return { ok: false, reason: 'Cylinder issue requires FULL status' };
      }
      if (cylinder.locationId !== from) {
        return { ok: false, reason: 'Cylinder issue location mismatch' };
      }
      cylinders.set(serial, { ...cylinder, locationId: to });
      return { ok: true };
    }

    if (normalizedAction === 'return') {
      const serial = this.asString(payload.serial);
      const from = this.asString(payload.from_location_id);
      const to = this.asString(payload.to_location_id);
      if (!serial || !from || !to) {
        return { ok: false, reason: 'Cylinder return requires serial/from_location_id/to_location_id' };
      }
      const cylinder = cylinders.get(serial);
      if (!cylinder) {
        return { ok: false, reason: 'Cylinder serial not found' };
      }
      if (cylinder.locationId !== from) {
        return { ok: false, reason: 'Cylinder return location mismatch' };
      }
      cylinders.set(serial, { ...cylinder, locationId: to, status: 'EMPTY' });
      return { ok: true };
    }

    if (normalizedAction === 'refill') {
      const serial = this.asString(payload.serial);
      const at = this.asString(payload.at_location_id);
      if (!serial || !at) {
        return { ok: false, reason: 'Cylinder refill requires serial/at_location_id' };
      }
      const cylinder = cylinders.get(serial);
      if (!cylinder) {
        return { ok: false, reason: 'Cylinder serial not found' };
      }
      if (cylinder.locationId !== at) {
        return { ok: false, reason: 'Cylinder refill location mismatch' };
      }
      if (cylinder.status !== 'EMPTY') {
        return { ok: false, reason: 'Cylinder refill requires EMPTY status' };
      }
      cylinders.set(serial, { ...cylinder, status: 'FULL' });
      return { ok: true };
    }

    if (normalizedAction === 'exchange') {
      const fullSerial = this.asString(payload.full_serial);
      const emptySerial = this.asString(payload.empty_serial);
      const from = this.asString(payload.from_location_id);
      const to = this.asString(payload.to_location_id);
      if (!fullSerial || !emptySerial || !from || !to) {
        return { ok: false, reason: 'Cylinder exchange requires full/empty serial and locations' };
      }
      const fullCylinder = cylinders.get(fullSerial);
      const emptyCylinder = cylinders.get(emptySerial);
      if (!fullCylinder || !emptyCylinder) {
        return { ok: false, reason: 'Cylinder exchange serial not found' };
      }
      if (fullCylinder.status !== 'FULL' || fullCylinder.locationId !== from) {
        return { ok: false, reason: 'Cylinder exchange full serial must be FULL at source location' };
      }
      if (emptyCylinder.status !== 'EMPTY' || emptyCylinder.locationId !== to) {
        return { ok: false, reason: 'Cylinder exchange empty serial must be EMPTY at destination location' };
      }
      cylinders.set(fullSerial, { ...fullCylinder, locationId: to });
      cylinders.set(emptySerial, { ...emptyCylinder, locationId: from });
      return { ok: true };
    }

    return { ok: true };
  }

  private async createReview(
    companyId: string,
    outboxId: string,
    entity: string,
    reason: string,
    payload: Record<string, unknown>
  ): Promise<string> {
    const attemptedAt = new Date();
    const client = await this.getSyncReviewClient(companyId);
    if (client) {
      try {
        const row = await client.upsert({
          where: { companyId_outboxId: { companyId, outboxId } },
          create: {
            companyId,
            outboxId,
            entity,
            reason,
            payload,
            status: 'OPEN',
            attemptCount: 1,
            lastAttemptAt: attemptedAt
          },
          update: {
            entity,
            reason,
            payload,
            status: 'OPEN',
            resolvedAt: null,
            attemptCount: { increment: 1 },
            lastAttemptAt: attemptedAt
          }
        });
        const review = this.mapSyncReviewRow(row);
        this.removeMemoryReviewsForOutbox(companyId, outboxId);
        this.reviews.set(review.id, review);
        return review.id;
      } catch {
        // Fall through to the resilient in-memory path if review persistence is unavailable.
      }
    }

    const existing = [...this.reviews.values()].find(
      (review) => review.company_id === companyId && review.outbox_id === outboxId
    );
    const reviewId = existing?.id ?? uuidv4();
    const review: SyncReviewRecord = {
      id: reviewId,
      company_id: companyId,
      outbox_id: outboxId,
      entity,
      reason,
      payload,
      status: 'OPEN',
      attempt_count: (existing?.attempt_count ?? 0) + 1,
      last_attempt_at: attemptedAt.toISOString(),
      created_at: existing?.created_at ?? attemptedAt.toISOString()
    };
    this.removeMemoryReviewsForOutbox(companyId, outboxId);
    this.reviews.set(reviewId, review);
    return reviewId;
  }

  private removeMemoryReviewsForOutbox(companyId: string, outboxId: string): void {
    for (const [id, review] of this.reviews.entries()) {
      if (review.company_id === companyId && review.outbox_id === outboxId) {
        this.reviews.delete(id);
      }
    }
  }

  private async closeReviewForAcceptedOutbox(companyId: string, outboxId: string): Promise<void> {
    const resolvedAt = new Date();
    const client = await this.getSyncReviewClient(companyId);
    if (client) {
      try {
        const existing = await client.findFirst({
          where: { companyId, outboxId, status: 'OPEN' }
        });
        if (existing) {
          const updated = await client.update({
            where: { id: String(existing.id) },
            data: {
              status: 'RESOLVED',
              resolvedAt,
              payload: {
                ...this.asObject(existing.payload),
                resolution: 'Automatically closed after successful sync'
              }
            }
          });
          const review = this.mapSyncReviewRow(updated);
          this.reviews.set(review.id, review);
        }
        return;
      } catch {
        // Fall back to the in-memory state below.
      }
    }

    for (const review of this.reviews.values()) {
      if (review.company_id !== companyId || review.outbox_id !== outboxId || review.status !== 'OPEN') {
        continue;
      }
      review.status = 'RESOLVED';
      review.resolved_at = resolvedAt.toISOString();
      review.payload = {
        ...review.payload,
        resolution: 'Automatically closed after successful sync'
      };
    }
  }

  private mapSyncReviewRow(row: SyncReviewPersistenceRow): SyncReviewRecord {
    const toIso = (value: unknown): string => {
      const date = value instanceof Date ? value : new Date(String(value));
      return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
    };
    const status = String(row.status).toUpperCase() === 'RESOLVED' ? 'RESOLVED' : 'OPEN';
    return {
      id: String(row.id),
      company_id: String(row.companyId),
      outbox_id: String(row.outboxId),
      entity: String(row.entity),
      reason: String(row.reason),
      payload: this.asObject(row.payload),
      status,
      attempt_count: Number(row.attemptCount ?? 1),
      last_attempt_at: toIso(row.lastAttemptAt ?? row.createdAt),
      created_at: toIso(row.createdAt),
      ...(row.resolvedAt ? { resolved_at: toIso(row.resolvedAt) } : {})
    };
  }

  private async collectCustomerMappingPullChanges(
    companyId: string
  ): Promise<SyncPullResponse['changes']> {
    const client = await this.getSyncEntityMapClient(companyId);
    if (!client) {
      return [];
    }
    try {
      const rows = await client.findMany({
        where: { companyId, entity: 'customer' },
        select: { localId: true, serverId: true, payload: true, updatedAt: true }
      });
      return rows.map((row) => ({
        entity: 'customer',
        action: 'create',
        payload: {
          id: String(row.localId),
          customer_id: String(row.localId),
          server_customer_result: {
            ...this.asObject(row.payload),
            id: String(row.serverId)
          }
        },
        updated_at: row.updatedAt instanceof Date
          ? row.updatedAt.toISOString()
          : new Date(String(row.updatedAt)).toISOString()
      }));
    } catch {
      return [];
    }
  }

  private async getSyncReviewClient(companyId: string): Promise<SyncReviewPersistenceClient | null> {
    if (!this.tenantRouter) {
      return null;
    }
    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const delegate = (binding.client as unknown as { syncReview?: Partial<SyncReviewPersistenceClient> }).syncReview;
      if (
        !delegate ||
        typeof delegate.upsert !== 'function' ||
        typeof delegate.findFirst !== 'function' ||
        typeof delegate.findMany !== 'function' ||
        typeof delegate.update !== 'function'
      ) {
        return null;
      }
      return delegate as SyncReviewPersistenceClient;
    } catch {
      return null;
    }
  }

  private async getSyncEntityMapClient(companyId: string): Promise<SyncEntityMapPersistenceClient | null> {
    if (!this.tenantRouter) {
      return null;
    }
    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const delegate = (binding.client as unknown as {
        syncEntityMap?: Partial<SyncEntityMapPersistenceClient>;
      }).syncEntityMap;
      if (!delegate || typeof delegate.findMany !== 'function') {
        return null;
      }
      return delegate as SyncEntityMapPersistenceClient;
    } catch {
      return null;
    }
  }

  private async collectCustomerPaymentPullChanges(
    companyId: string,
    deviceId?: string
  ): Promise<SyncPullResponse['changes']> {
    if (!this.customerPaymentsService) {
      return [];
    }

    const key = `${companyId}::${deviceId?.trim() || 'default'}`;
    const lastCursor = this.customerPaymentCursorByDevice.get(key) ?? null;
    const since =
      lastCursor && !Number.isNaN(new Date(lastCursor).getTime())
        ? new Date(new Date(lastCursor).getTime() + 1).toISOString()
        : undefined;

    let rows: CustomerPaymentRecord[] = [];
    try {
      rows = await this.customerPaymentsService.list(companyId, {
        since,
        limit: 1000,
        sort: 'asc'
      });
    } catch {
      return [];
    }

    if (rows.length === 0) {
      return [];
    }

    const ordered = rows;
    const latest = ordered[ordered.length - 1];
    this.customerPaymentCursorByDevice.set(key, latest.posted_at);

    return ordered.map((row) => ({
      entity: 'customer_payment',
      action: 'create',
        payload: {
          id: row.payment_id,
          payment_id: row.payment_id,
          sale_id: row.sale_id,
          customer_id: row.customer_id,
          branch_id: row.branch_id,
          purpose: row.purpose,
          method: row.method,
          amount: row.amount,
          reference_no: row.reference_no,
          notes: row.notes,
        posted_at: row.posted_at,
        created_at: row.created_at,
        updated_at: row.updated_at
      },
      updated_at: row.updated_at
    }));
  }

  private getInventory(companyId: string, locationId: string, productId: string): { qty_full: number; qty_empty: number } {
    const key = this.inventoryKey(locationId, productId);
    return this.getCompanyInventory(companyId).get(key) ?? { qty_full: 0, qty_empty: 0 };
  }

  private async hydrateShiftFromDatastore(
    companyId: string,
    shiftId: string
  ): Promise<ShiftState | null> {
    if (!this.tenantRouter) {
      return null;
    }

    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        shift?: {
          findFirst: (args: {
            where: { companyId: string; id: string };
            select: {
              id: true;
              status: true;
              branchId: true;
              userId: true;
              openingCash: true;
              closingCash: true;
              openedAt: true;
              closedAt: true;
            };
          }) => Promise<{
            id: string;
            status: string;
            branchId: string;
            userId: string;
            openingCash: unknown;
            closingCash: unknown;
            openedAt: Date;
            closedAt: Date | null;
          } | null>;
        };
        shiftCashEntry?: {
          findMany: (args: {
            where: { shiftId: string };
            select: { direction: true; amount: true };
          }) => Promise<Array<{ direction: string; amount: unknown }>>;
        };
        pettyCashEntry?: {
          findMany: (args: {
            where: { shiftId: string };
            select: { direction: true; amount: true };
          }) => Promise<Array<{ direction: string; amount: unknown }>>;
        };
        sale?: {
          findMany: (args: {
            where: { companyId: string; shiftId: string };
            select: {
              status: true;
              payments: { select: { method: true; amount: true } };
              returns: { select: { status: true; totalAmount: true } };
            };
          }) => Promise<Array<{
            status: string;
            payments: Array<{ method: string; amount: unknown }>;
            returns: Array<{ status: string; totalAmount: unknown }>;
          }>>;
        };
      };
      if (!client.shift || typeof client.shift.findFirst !== 'function') {
        return null;
      }

      const row = await client.shift.findFirst({
        where: { companyId, id: shiftId },
        select: {
          id: true,
          status: true,
          branchId: true,
          userId: true,
          openingCash: true,
          closingCash: true,
          openedAt: true,
          closedAt: true
        }
      });
      if (!row) {
        return null;
      }

      let balance = this.toNumeric(row.openingCash);
      if (client.shiftCashEntry && typeof client.shiftCashEntry.findMany === 'function') {
        const cashRows = await client.shiftCashEntry.findMany({
          where: { shiftId: row.id },
          select: { direction: true, amount: true }
        });
        for (const cashRow of cashRows) {
          const amount = this.toNumeric(cashRow.amount);
          if (String(cashRow.direction).toUpperCase() === 'OUT') {
            balance -= amount;
          } else {
            balance += amount;
          }
        }
      }
      if (client.pettyCashEntry && typeof client.pettyCashEntry.findMany === 'function') {
        const pettyRows = await client.pettyCashEntry.findMany({
          where: { shiftId: row.id },
          select: { direction: true, amount: true }
        });
        for (const pettyRow of pettyRows) {
          const amount = this.toNumeric(pettyRow.amount);
          if (String(pettyRow.direction).toUpperCase() === 'OUT') {
            balance -= amount;
          } else {
            balance += amount;
          }
        }
      }
      if (client.sale && typeof client.sale.findMany === 'function') {
        const sales = await client.sale.findMany({
          where: { companyId, shiftId: row.id },
          select: {
            status: true,
            payments: { select: { method: true, amount: true } },
            returns: { select: { status: true, totalAmount: true } }
          }
        });
        for (const sale of sales) {
          if (String(sale.status).toUpperCase() !== 'ACTIVE') {
            continue;
          }
          for (const payment of sale.payments ?? []) {
            if (String(payment.method).toUpperCase() === 'CASH') {
              balance += this.toNumeric(payment.amount);
            }
          }
          for (const saleReturn of sale.returns ?? []) {
            if (String(saleReturn.status).toUpperCase() === 'POSTED') {
              balance -= this.toNumeric(saleReturn.totalAmount);
            }
          }
        }
      }
      if (row.closingCash !== null && row.closingCash !== undefined) {
        balance = this.toNumeric(row.closingCash);
      }

      const hydrated: ShiftState = {
        id: row.id,
        status: String(row.status).toUpperCase() === 'OPEN' ? 'OPEN' : 'CLOSED',
        opening_cash: Number(this.toNumeric(row.openingCash).toFixed(2)),
        closing_cash:
          row.closingCash === null || row.closingCash === undefined
            ? undefined
            : Number(this.toNumeric(row.closingCash).toFixed(2)),
        balance: Number(balance.toFixed(2)),
        opened_at: row.openedAt.toISOString(),
        closed_at: row.closedAt ? row.closedAt.toISOString() : undefined,
        branch_id: row.branchId,
        user_id: row.userId
      };

      this.getCompanyShifts(companyId).set(shiftId, hydrated);
      return hydrated;
    } catch {
      return null;
    }
  }

  private async persistShiftOpenToDatastore(
    companyId: string,
    shiftId: string,
    payload: Record<string, unknown>,
    openingCash: number,
    context?: { deviceId?: string; actorUserId?: string }
  ): Promise<boolean> {
    if (!this.tenantRouter) {
      return true;
    }
    const branchId = this.asString(payload.branch_id ?? payload.branchId);
    const locationId = this.asString(payload.location_id ?? payload.locationId);
    const userId = context?.actorUserId?.trim() || this.asString(payload.user_id ?? payload.userId);
    if (!branchId || !userId) {
      return false;
    }

    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        shift?: {
          upsert: (args: {
            where: { id: string };
            create: {
              id: string;
              companyId: string;
              branchId: string;
              userId: string;
              openedAt: Date;
              openingCash: number;
              openingInventorySnapshot: unknown | null;
              closingInventorySnapshot: unknown | null;
              status: 'OPEN';
            };
            update: {
              branchId: string;
              userId: string;
              openedAt: Date;
              openingCash: number;
              openingInventorySnapshot: unknown | null;
              closingInventorySnapshot: unknown | null;
              status: 'OPEN';
              closedAt: null;
              closingCash: null;
            };
          }) => Promise<unknown>;
        };
        auditLog?: {
          create: (args: {
            data: {
              companyId: string;
              userId: string | null;
              action: string;
              level: 'INFO' | 'WARNING' | 'CRITICAL';
              entity: string;
              entityId: string;
              metadata: Record<string, unknown>;
            };
          }) => Promise<unknown>;
        };
      };
      if (!client.shift || typeof client.shift.upsert !== 'function') {
        return false;
      }

      const openedAtRaw = this.asString(payload.opened_at ?? payload.openedAt);
      const openedAt = openedAtRaw ? new Date(openedAtRaw) : new Date();
      const openingInventorySnapshot =
        (payload.opening_inventory_snapshot ?? payload.openingInventorySnapshot ?? null) as unknown;
      await client.shift.upsert({
        where: { id: shiftId },
        create: {
          id: shiftId,
          companyId,
          branchId,
          userId,
          openedAt: Number.isNaN(openedAt.getTime()) ? new Date() : openedAt,
          openingCash: Number(openingCash.toFixed(2)),
          openingInventorySnapshot,
          closingInventorySnapshot: null,
          status: 'OPEN'
        },
        update: {
          branchId,
          userId,
          openedAt: Number.isNaN(openedAt.getTime()) ? new Date() : openedAt,
          openingCash: Number(openingCash.toFixed(2)),
          openingInventorySnapshot,
          closingInventorySnapshot: null,
          status: 'OPEN',
          closedAt: null,
          closingCash: null
        }
      });
      if (client.auditLog && typeof client.auditLog.create === 'function') {
        try {
          await client.auditLog.create({
            data: {
              companyId,
              userId,
              action: 'SHIFT_OPEN',
              level: 'INFO',
              entity: 'Shift',
              entityId: shiftId,
              metadata: {
                branch_id: branchId,
                location_id: locationId ?? null,
                user_id: userId,
                device_id: context?.deviceId?.trim() || null,
                source: 'sync_push'
              }
            }
          });
        } catch {
          // The shift is durable; audit recovery is independent of transfer correctness.
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private async persistShiftCloseToDatastore(
    companyId: string,
    shiftId: string,
    payload: Record<string, unknown>,
    closingCash: number,
    context?: { deviceId?: string; actorUserId?: string },
    shiftSecurity?: ShiftCloseSecurityAssessment | null
  ): Promise<void> {
    if (!this.tenantRouter) {
      return;
    }
    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const userId = this.asString(payload.user_id ?? payload.userId);
      const client = binding.client as unknown as {
        shift?: {
          updateMany: (args: {
            where: { id: string; companyId: string };
            data: {
              status: 'CLOSED';
              closingCash: number;
              closedAt: Date;
              closingInventorySnapshot: unknown | null;
            };
          }) => Promise<unknown>;
        };
        auditLog?: {
          create: (args: {
            data: {
              companyId: string;
              userId: string | null;
              action: string;
              level: 'INFO' | 'WARNING' | 'CRITICAL';
              entity: string;
              entityId: string;
              metadata: Record<string, unknown>;
            };
          }) => Promise<unknown>;
        };
      };
      if (!client.shift || typeof client.shift.updateMany !== 'function') {
        return;
      }
      const closedAtRaw = this.asString(payload.closed_at ?? payload.closedAt);
      const closedAt = closedAtRaw ? new Date(closedAtRaw) : new Date();
      const closingInventorySnapshot =
        (payload.closing_inventory_snapshot ?? payload.closingInventorySnapshot ?? null) as unknown;
      const closingInventorySummary = this.summarizeShiftInventorySnapshot(closingInventorySnapshot);
      const resolvedClosedAt = Number.isNaN(closedAt.getTime()) ? new Date() : closedAt;
      await client.shift.updateMany({
        where: { id: shiftId, companyId },
        data: {
          status: 'CLOSED',
          closingCash: Number(closingCash.toFixed(2)),
          closedAt: resolvedClosedAt,
          closingInventorySnapshot
        }
      });
      if (client.auditLog && typeof client.auditLog.create === 'function') {
        const closeMetadata: Record<string, unknown> = {
          closing_cash: Number(closingCash.toFixed(2)),
          closed_at: resolvedClosedAt.toISOString(),
          device_id: context?.deviceId?.trim() || null,
          source: 'sync_push',
          inventory_count_committed: closingInventorySummary.lineCount > 0,
          inventory_count_line_count: closingInventorySummary.lineCount,
          inventory_count_location_id: closingInventorySummary.locationId,
          inventory_count_captured_at: closingInventorySummary.capturedAt,
          inventory_report_date: resolvedClosedAt.toISOString().slice(0, 10),
          inventory_report_path: `/inventory-daily-count?date=${resolvedClosedAt.toISOString().slice(0, 10)}&shift_id=${encodeURIComponent(shiftId)}`
        };
        if (shiftSecurity) {
          closeMetadata.cash_variance = shiftSecurity.cash_variance;
          closeMetadata.discrepancy_tolerance = shiftSecurity.discrepancy_tolerance;
          closeMetadata.item_logs_count = shiftSecurity.item_logs_count;
          closeMetadata.posted_sale_count = shiftSecurity.posted_sale_count;
          closeMetadata.discrepancy_detected = shiftSecurity.discrepancy_detected;
          closeMetadata.discrepancy_reasons = shiftSecurity.discrepancy_reasons;
          closeMetadata.shift_security_controls_enabled = true;
        }
        await client.auditLog.create({
          data: {
            companyId,
            userId: (context?.actorUserId?.trim() || userId) ?? null,
            action: 'SHIFT_CLOSE',
            level: 'INFO',
            entity: 'Shift',
            entityId: shiftId,
            metadata: closeMetadata
          }
        });
        if (shiftSecurity?.discrepancy_detected) {
          await client.auditLog.create({
            data: {
              companyId,
              userId: (context?.actorUserId?.trim() || userId) ?? null,
              action: 'SHIFT_DISCREPANCY_ALERT',
              level: 'WARNING',
              entity: 'Shift',
              entityId: shiftId,
              metadata: {
                ...closeMetadata,
                alert_channel: 'in_app_audit'
              }
            }
          });
          await this.sendShiftDiscrepancyAlertEmail(
            companyId,
            shiftId,
            (context?.actorUserId?.trim() || userId) ?? null,
            shiftSecurity
          );
        }
      }
    } catch {
      // Keep sync push resilient when persistence is unavailable.
    }
  }

  private async persistShiftCashEntryToDatastore(
    companyId: string,
    entry: {
      id: string;
      shift_id: string;
      direction: 'IN' | 'OUT';
      amount: number;
      notes: string | null;
      created_at: string;
    }
  ): Promise<boolean> {
    if (!this.tenantRouter) {
      return true;
    }
    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        shift?: {
          findFirst: (args: {
            where: { id: string; companyId: string };
            select: { id: true };
          }) => Promise<{ id: string } | null>;
        };
        shiftCashEntry?: {
          findUnique: (args: { where: { id: string } }) => Promise<{ id: string } | null>;
          upsert: (args: {
            where: { id: string };
            create: {
              id: string;
              shiftId: string;
              direction: string;
              amount: number;
              notes: string | null;
              createdAt: Date;
            };
            update: {
              direction: string;
              amount: number;
              notes: string | null;
              createdAt: Date;
            };
          }) => Promise<unknown>;
        };
      };
      if (
        !client.shift ||
        !client.shiftCashEntry ||
        typeof client.shift.findFirst !== 'function' ||
        typeof client.shiftCashEntry.findUnique !== 'function' ||
        typeof client.shiftCashEntry.upsert !== 'function'
      ) {
        return false;
      }
      const shift = await client.shift.findFirst({
        where: { id: entry.shift_id, companyId },
        select: { id: true }
      });
      if (!shift) {
        return false;
      }
      const existing = await client.shiftCashEntry.findUnique({ where: { id: entry.id } });
      if (existing) {
        this.getAppliedShiftCashEntryIds(companyId).add(entry.id);
        return true;
      }
      const createdAt = new Date(entry.created_at);
      await client.shiftCashEntry.upsert({
        where: { id: entry.id },
        create: {
          id: entry.id,
          shiftId: entry.shift_id,
          direction: entry.direction,
          amount: Number(entry.amount.toFixed(2)),
          notes: entry.notes,
          createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt
        },
        update: {
          direction: entry.direction,
          amount: Number(entry.amount.toFixed(2)),
          notes: entry.notes,
          createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  private async persistPettyCashToDatastore(
    companyId: string,
    entry: PettyCashEntryRecord,
    rawAttachments?: PettyCashAttachmentRecord[]
  ): Promise<void> {
    if (!this.tenantRouter) {
      return;
    }
    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        shift?: {
          findFirst: (args: {
            where: { id: string; companyId: string };
            select: { branchId: true; userId: true };
          }) => Promise<{ branchId: string; userId: string } | null>;
        };
        expenseCategory?: {
          findFirst: (args: {
            where: { companyId: string; code: string };
            select: { id: true };
          }) => Promise<{ id: string } | null>;
        };
        pettyCashEntry?: {
          upsert: (args: {
            where: { id: string };
            create: {
              id: string;
              companyId: string;
              branchId: string;
              shiftId: string;
              userId: string;
              expenseCategoryId: string;
              direction: string;
              amount: number;
              notes: string | null;
              createdAt: Date;
            };
            update: {
              direction: string;
              amount: number;
              notes: string | null;
              createdAt: Date;
            };
          }) => Promise<unknown>;
        };
        pettyCashAttachment?: {
          deleteMany: (args: {
            where: { companyId: string; pettyCashEntryId: string };
          }) => Promise<unknown>;
          createMany: (args: {
            data: Array<{
              id: string;
              companyId: string;
              pettyCashEntryId: string;
              fileName: string;
              mimeType: string;
              fileSizeBytes: number;
              storagePath: string;
              publicUrl: string;
              sourceChannel: string | null;
              retentionUntil: Date | null;
              createdAt: Date;
            }>;
          }) => Promise<unknown>;
        };
      };
      if (
        !client.shift ||
        !client.expenseCategory ||
        !client.pettyCashEntry ||
        typeof client.shift.findFirst !== 'function' ||
        typeof client.expenseCategory.findFirst !== 'function' ||
        typeof client.pettyCashEntry.upsert !== 'function'
      ) {
        return;
      }

      const [shiftRow, categoryRow] = await Promise.all([
        client.shift.findFirst({
          where: { id: entry.shift_id, companyId },
          select: { branchId: true, userId: true }
        }),
        client.expenseCategory.findFirst({
          where: { companyId, code: entry.category_code },
          select: { id: true }
        })
      ]);
      if (!shiftRow || !categoryRow) {
        return;
      }

      const createdAt = new Date(entry.posted_at);
      await client.pettyCashEntry.upsert({
        where: { id: entry.id },
        create: {
          id: entry.id,
          companyId,
          branchId: shiftRow.branchId,
          shiftId: entry.shift_id,
          userId: shiftRow.userId,
          expenseCategoryId: categoryRow.id,
          direction: entry.direction,
          amount: Number(entry.amount.toFixed(2)),
          notes: entry.notes ?? null,
          createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt
        },
        update: {
          direction: entry.direction,
          amount: Number(entry.amount.toFixed(2)),
          notes: entry.notes ?? null,
          createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt
        }
      });
      await this.persistPettyCashAttachmentsToDatastore(
        client,
        companyId,
        entry.id,
        rawAttachments ?? entry.attachments ?? []
      );
    } catch {
      // Keep sync push resilient when persistence is unavailable.
    }
  }

  private async normalizePettyCashAttachmentInputs(
    companyId: string,
    payload: Record<string, unknown>
  ): Promise<
    | { ok: true; attachments: PettyCashAttachmentRecord[] }
    | { ok: false; reason: string }
  > {
    const raw = payload.attachments;
    if (!Array.isArray(raw) || raw.length === 0) {
      return { ok: true, attachments: [] };
    }
    if (!(await this.isTenantAddonEnabled('petty_cash_attachments', companyId))) {
      // Add-on disabled: keep petty-cash create flow working by dropping attachment payload.
      return { ok: true, attachments: [] };
    }
    if (raw.length > 3) {
      return { ok: false, reason: 'Petty cash allows up to 3 attachments only' };
    }

    const nowIso = new Date().toISOString();
    const attachments: PettyCashAttachmentRecord[] = [];
    for (const row of raw) {
      if (!row || typeof row !== 'object') {
        return { ok: false, reason: 'Petty cash attachment payload is invalid' };
      }
      const attachment = row as Record<string, unknown>;
      const mimeType = (this.asString(attachment.mime_type ?? attachment.mimeType) ?? '')
        .trim()
        .toLowerCase();
      const fileName = this.sanitizeAttachmentFileName(
        this.asString(attachment.file_name ?? attachment.fileName) ?? ''
      );
      const sizeBytes = Math.trunc(
        this.asNumber(attachment.size_bytes ?? attachment.sizeBytes)
      );
      const dataBase64Raw = this.asString(
        attachment.data_base64 ?? attachment.dataBase64
      );
      const dataBase64 = dataBase64Raw ? this.stripDataUrlPrefix(dataBase64Raw.trim()) : null;
      const uploadedUrl = this.asString(
        attachment.uploaded_url ?? attachment.uploadedUrl
      )?.trim() || null;
      const sourceChannel = this.asString(
        attachment.source_channel ?? attachment.sourceChannel
      )?.trim() || null;
      const createdAtRaw = this.asString(attachment.created_at ?? attachment.createdAt);
      const createdAt = createdAtRaw && !Number.isNaN(new Date(createdAtRaw).getTime())
        ? new Date(createdAtRaw).toISOString()
        : nowIso;

      if (!fileName) {
        return { ok: false, reason: 'Petty cash attachment file name is required' };
      }
      if (!this.isAllowedPettyCashMimeType(mimeType)) {
        return { ok: false, reason: 'Petty cash attachments must be image files (jpg/jpeg/png/webp)' };
      }
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > 5 * 1024 * 1024) {
        return { ok: false, reason: 'Petty cash attachment size must be between 1 byte and 5 MB' };
      }
      if (!dataBase64 && !uploadedUrl) {
        return { ok: false, reason: 'Petty cash attachment must include upload data or uploaded URL' };
      }

      attachments.push({
        id: this.asString(attachment.id) ?? uuidv4(),
        file_name: fileName,
        mime_type: mimeType,
        size_bytes: sizeBytes,
        data_base64: dataBase64,
        uploaded_url: uploadedUrl,
        source_channel: sourceChannel,
        created_at: createdAt
      });
    }
    return { ok: true, attachments };
  }

  private async persistPettyCashAttachmentsToDatastore(
    client: {
      pettyCashAttachment?: {
        deleteMany: (args: {
          where: { companyId: string; pettyCashEntryId: string };
        }) => Promise<unknown>;
        createMany: (args: {
          data: Array<{
            id: string;
            companyId: string;
            pettyCashEntryId: string;
            fileName: string;
            mimeType: string;
            fileSizeBytes: number;
            storagePath: string;
            publicUrl: string;
            sourceChannel: string | null;
            retentionUntil: Date | null;
            createdAt: Date;
          }>;
        }) => Promise<unknown>;
      };
    },
    companyId: string,
    pettyCashEntryId: string,
    attachments: PettyCashAttachmentRecord[]
  ): Promise<void> {
    if (
      !client.pettyCashAttachment ||
      typeof client.pettyCashAttachment.deleteMany !== 'function' ||
      typeof client.pettyCashAttachment.createMany !== 'function'
    ) {
      return;
    }

    await client.pettyCashAttachment.deleteMany({
      where: { companyId, pettyCashEntryId }
    });

    if (!attachments.length) {
      return;
    }

    const retentionUntil = new Date(
      Date.now() + 7 * 365 * 24 * 60 * 60 * 1000
    );
    const rows: Array<{
      id: string;
      companyId: string;
      pettyCashEntryId: string;
      fileName: string;
      mimeType: string;
      fileSizeBytes: number;
      storagePath: string;
      publicUrl: string;
      sourceChannel: string | null;
      retentionUntil: Date | null;
      createdAt: Date;
    }> = [];

    for (const attachment of attachments) {
      const stored = await this.materializePettyCashAttachmentFile(
        companyId,
        pettyCashEntryId,
        attachment
      );
      if (!stored) {
        continue;
      }
      rows.push({
        id: attachment.id,
        companyId,
        pettyCashEntryId,
        fileName: stored.fileName,
        mimeType: attachment.mime_type,
        fileSizeBytes: attachment.size_bytes,
        storagePath: stored.storagePath,
        publicUrl: stored.publicUrl,
        sourceChannel: attachment.source_channel ?? null,
        retentionUntil,
        createdAt: new Date(attachment.created_at)
      });
    }

    if (!rows.length) {
      return;
    }
    await client.pettyCashAttachment.createMany({ data: rows });
  }

  private stripPettyCashAttachmentBinary(
    attachments: PettyCashAttachmentRecord[]
  ): PettyCashAttachmentRecord[] {
    return attachments.map((attachment) => ({
      id: attachment.id,
      file_name: attachment.file_name,
      mime_type: attachment.mime_type,
      size_bytes: attachment.size_bytes,
      uploaded_url:
        attachment.uploaded_url ??
        `/api/reports/petty-cash/attachments/${attachment.id}/view`,
      source_channel: attachment.source_channel ?? null,
      created_at: attachment.created_at
    }));
  }

  private summarizeShiftInventorySnapshot(snapshot: unknown): {
    lineCount: number;
    locationId: string | null;
    capturedAt: string | null;
  } {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      return { lineCount: 0, locationId: null, capturedAt: null };
    }
    const payload = snapshot as Record<string, unknown>;
    const lines = Array.isArray(payload.lines) ? payload.lines : [];
    return {
      lineCount: lines.length,
      locationId: this.asString(payload.locationId ?? payload.location_id) ?? null,
      capturedAt: this.asString(payload.capturedAt ?? payload.captured_at) ?? null
    };
  }

  private async materializePettyCashAttachmentFile(
    companyId: string,
    pettyCashEntryId: string,
    attachment: PettyCashAttachmentRecord
  ): Promise<{ fileName: string; storagePath: string; publicUrl: string } | null> {
    const rootDir = this.resolvePettyCashAttachmentRootDir();
    const ext = this.extensionFromMimeType(attachment.mime_type);
    const fileName = `${attachment.id}${ext}`;
    const storagePath = resolvePath(rootDir, companyId, pettyCashEntryId, fileName);
    const createdAt = Date.now();
    if (attachment.data_base64) {
      const buffer = this.decodeBase64Bytes(attachment.data_base64);
      if (!buffer || buffer.length === 0) {
        return null;
      }
      await mkdir(resolvePath(rootDir, companyId, pettyCashEntryId), { recursive: true });
      await writeFile(storagePath, buffer);
    } else if (attachment.uploaded_url) {
      return {
        fileName: attachment.file_name,
        storagePath: attachment.uploaded_url,
        publicUrl: attachment.uploaded_url
      };
    } else {
      return null;
    }

    return {
      fileName: attachment.file_name,
      storagePath,
      publicUrl: `/api/reports/petty-cash/attachments/${attachment.id}/view?t=${createdAt}`
    };
  }

  private decodeBase64Bytes(value: string): Buffer | null {
    const normalized = value.trim();
    if (!normalized) {
      return null;
    }
    try {
      return Buffer.from(normalized, 'base64');
    } catch {
      return null;
    }
  }

  private stripDataUrlPrefix(value: string): string {
    const marker = ';base64,';
    const index = value.toLowerCase().indexOf(marker);
    if (index < 0) {
      return value;
    }
    return value.slice(index + marker.length);
  }

  private sanitizeAttachmentFileName(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) {
      return '';
    }
    return trimmed.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  }

  private isAllowedPettyCashMimeType(value: string): boolean {
    return value === 'image/jpeg' || value === 'image/jpg' || value === 'image/png' || value === 'image/webp';
  }

  private extensionFromMimeType(value: string): string {
    if (value === 'image/jpeg' || value === 'image/jpg') {
      return '.jpg';
    }
    if (value === 'image/png') {
      return '.png';
    }
    if (value === 'image/webp') {
      return '.webp';
    }
    return '.bin';
  }

  private resolvePettyCashAttachmentRootDir(): string {
    const configured = process.env.VPOS_PETTY_CASH_ATTACHMENT_DIR?.trim();
    if (configured) {
      return resolvePath(configured);
    }
    return resolvePath(process.cwd(), 'storage', 'petty-cash-attachments');
  }

  private async isTenantAddonEnabled(
    addonKey: 'petty_cash_attachments' | 'shift_security_controls' | 'delivery_dispatch_suite',
    companyId: string
  ): Promise<boolean> {
    if (!this.entitlementsService) {
      return true;
    }
    return this.entitlementsService.isTenantAddonEnabled(addonKey, companyId);
  }

  private toNumeric(value: unknown): number {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : 0;
    }
    if (typeof value === 'string') {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    if (value && typeof value === 'object' && 'toString' in value) {
      const parsed = Number.parseFloat(String(value));
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  }

  private roundQty(value: number): number {
    if (!Number.isFinite(value)) {
      return 0;
    }
    return Number(value.toFixed(4));
  }

  private inventoryKey(locationId: string, productId: string): string {
    return `${locationId}::${productId}`;
  }

  private asString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const normalized = value.trim();
    return normalized.length > 0 ? normalized : undefined;
  }

  private asObject(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private asNumber(value: unknown): number {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : 0;
    }
    if (typeof value === 'string') {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  }

  private asInteger(value: unknown): number | null {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
      return value;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }
    return null;
  }

  private normalizeOrderType(value: unknown): 'PICKUP' | 'DELIVERY' | undefined {
    const asString = this.asString(value);
    if (!asString) {
      return undefined;
    }
    const upper = asString.toUpperCase();
    if (upper === 'PICKUP' || upper === 'DELIVERY') {
      return upper;
    }
    return undefined;
  }

  private normalizeCylinderFlow(
    value: unknown
  ): 'AUTO' | 'REFILL_EXCHANGE' | 'NON_REFILL' | undefined {
    const asString = this.asString(value);
    if (!asString) {
      return undefined;
    }
    const normalized = asString.toUpperCase().replace(/[\s-]+/g, '_');
    if (normalized === 'AUTO') {
      return 'AUTO';
    }
    if (normalized === 'REFILL_EXCHANGE') {
      return 'REFILL_EXCHANGE';
    }
    if (normalized === 'NON_REFILL') {
      return 'NON_REFILL';
    }
    return undefined;
  }

  private normalizeDeliveryStatus(value: unknown): DeliveryStatus | undefined {
    const asString = this.asString(value);
    if (!asString) {
      return undefined;
    }
    const normalized = asString.toUpperCase().replace(/[\s-]+/g, '_');
    if (normalized === 'PENDING') {
      return 'ASSIGNED';
    }
    if (normalized === 'TRANSIT' || normalized === 'IN_TRANSIT') {
      return 'OUT_FOR_DELIVERY';
    }
    if (normalized === 'COMPLETED') {
      return 'COMPLETE';
    }
    const known: DeliveryStatus[] = [
      'CREATED',
      'ASSIGNED',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'FAILED',
      'RETURNED',
      'COMPLETE'
    ];
    return known.find((item) => item === normalized);
  }

  private allowedNextDeliveryStatuses(status: DeliveryStatus): Set<DeliveryStatus> {
    switch (status) {
      case 'CREATED':
        return new Set(['ASSIGNED']);
      case 'ASSIGNED':
        return new Set(['OUT_FOR_DELIVERY']);
      case 'OUT_FOR_DELIVERY':
        return new Set(['DELIVERED', 'FAILED', 'RETURNED']);
      case 'FAILED':
      case 'RETURNED':
        return new Set(['ASSIGNED']);
      case 'DELIVERED':
        return new Set(['COMPLETE']);
      case 'COMPLETE':
      default:
        return new Set();
    }
  }

  private recordPettyCashEntry(companyId: string, entry: PettyCashEntryRecord): void {
    const rows = this.pettyCashByCompany.get(companyId);
    if (rows) {
      rows.push(entry);
      return;
    }
    this.pettyCashByCompany.set(companyId, [entry]);
  }

  private ensureCompanyState(companyId: string): void {
    this.getCompanyChanges(companyId);
    this.getCompanyInventory(companyId);
    this.getCompanyDeliveryOrders(companyId);
    this.getCompanyShifts(companyId);
    if (!this.pettyCashByCompany.has(companyId)) {
      this.pettyCashByCompany.set(companyId, []);
    }
    this.getCompanyCylinders(companyId);
  }

  private getCompanyChanges(companyId: string): SyncPullResponse['changes'] {
    const existing = this.changesByCompany.get(companyId);
    if (existing) {
      return existing;
    }
    const created: SyncPullResponse['changes'] = [];
    this.changesByCompany.set(companyId, created);
    return created;
  }

  private getCompanyInventory(companyId: string): Map<string, { qty_full: number; qty_empty: number }> {
    const existing = this.inventoryByCompany.get(companyId);
    if (existing) {
      return existing;
    }
    const seeded = new Map<string, { qty_full: number; qty_empty: number }>();
    seeded.set(this.inventoryKey('loc-wh1', 'prod-11'), { qty_full: 120, qty_empty: 10 });
    seeded.set(this.inventoryKey('loc-wh1', 'prod-22'), { qty_full: 80, qty_empty: 5 });
    seeded.set(this.inventoryKey('loc-main', 'prod-11'), { qty_full: 25, qty_empty: 2 });
    seeded.set(this.inventoryKey('loc-main', 'prod-22'), { qty_full: 5, qty_empty: 1 });
    this.inventoryByCompany.set(companyId, seeded);
    return seeded;
  }

  private getCompanyDeliveryOrders(
    companyId: string
  ): Map<string, { status: DeliveryStatus; orderType: 'PICKUP' | 'DELIVERY' }> {
    const existing = this.deliveryOrdersByCompany.get(companyId);
    if (existing) {
      return existing;
    }
    const created = new Map<string, { status: DeliveryStatus; orderType: 'PICKUP' | 'DELIVERY' }>();
    this.deliveryOrdersByCompany.set(companyId, created);
    return created;
  }

  private getCompanyShifts(companyId: string): Map<string, ShiftState> {
    const existing = this.shiftsByCompany.get(companyId);
    if (existing) {
      return existing;
    }
    const created = new Map<string, ShiftState>();
    this.shiftsByCompany.set(companyId, created);
    return created;
  }

  private getAppliedShiftCashEntryIds(companyId: string): Set<string> {
    const existing = this.appliedShiftCashEntryIdsByCompany.get(companyId);
    if (existing) {
      return existing;
    }
    const created = new Set<string>();
    this.appliedShiftCashEntryIdsByCompany.set(companyId, created);
    return created;
  }

  private getCompanyCylinders(
    companyId: string
  ): Map<string, { status: 'FULL' | 'EMPTY' | 'DAMAGED' | 'JUNKED' | 'DISPOSED' | 'LOST'; locationId: string }> {
    const existing = this.cylindersByCompany.get(companyId);
    if (existing) {
      return existing;
    }
    const seeded = new Map<string, { status: 'FULL' | 'EMPTY' | 'DAMAGED' | 'JUNKED' | 'DISPOSED' | 'LOST'; locationId: string }>();
    seeded.set('CYL11-0001', { status: 'FULL', locationId: 'loc-wh1' });
    seeded.set('CYL11-0002', { status: 'EMPTY', locationId: 'loc-wh1' });
    seeded.set('CYL11-0003', { status: 'FULL', locationId: 'loc-main' });
    seeded.set('CYL22-0001', { status: 'FULL', locationId: 'loc-wh1' });
    this.cylindersByCompany.set(companyId, seeded);
    return seeded;
  }

  private resolveOutboxIdempotencyKey(item: SyncPushRequest['outbox_items'][number]): string {
    if (item.entity !== 'sale_dispatch_status') {
      return item.idempotency_key;
    }
    const payload = item.payload ?? {};
    const saleId = this.asString(payload.sale_id ?? payload.saleId) ?? item.id;
    const status = this.asString(payload.status) ?? item.action;
    const updatedAt = this.asString(payload.updated_at ?? payload.updatedAt) ?? item.created_at;
    return `${item.idempotency_key}:${saleId}:${status}:${updatedAt}`;
  }

  private hashOutboxItem(item: SyncPushRequest['outbox_items'][number]): string {
    const normalized = JSON.stringify({
      entity: item.entity,
      action: item.action,
      payload: item.payload
    });
    return createHash('sha256').update(normalized).digest('hex');
  }

  private async lookupPersistedIdempotencyDecision(
    companyId: string,
    key: string,
    requestHash: string,
    itemPayload?: Record<string, unknown>
  ): Promise<IdempotencyReplayDecision | null> {
    const row = await this.readIdempotencyRow(companyId, key);
    if (!row) {
      return null;
    }
    if (row.requestHash !== requestHash) {
      return {
        status: 'rejected',
        reason: 'Idempotency key reused with different payload',
        review_id: undefined
      };
    }
    if (!row.response || typeof row.response !== 'object') {
      return { status: 'accepted' };
    }
    const storedResponse = row.response as Record<string, unknown>;
    const status = String(storedResponse.status ?? '').toLowerCase();
    if (status === 'rejected') {
      if (itemPayload && this.shouldBypassStaleSyncRejection(itemPayload, row.response)) {
        return null;
      }
      return {
        status: 'rejected',
        reason: String(storedResponse.reason ?? 'Previously rejected by idempotency replay'),
        review_id: storedResponse.review_id ? String(storedResponse.review_id) : undefined
      };
    }
    return { status: 'accepted' };
  }

  private async persistIdempotencyDecision(
    companyId: string,
    key: string,
    requestHash: string,
    decision: IdempotencyReplayDecision,
    payload?: Record<string, unknown>
  ): Promise<void> {
    const client = await this.getIdempotencyClient(companyId);
    if (!client) {
      return;
    }
    try {
      const existing = await client.idempotencyKey.findUnique({
        where: {
          companyId_key: {
            companyId,
            key
          }
        },
        select: {
          requestHash: true,
          response: true
        }
      });
      if (!existing) {
        await client.idempotencyKey.create({
          data: {
            companyId,
            key,
            requestHash,
            response: decision
          }
        });
        return;
      }

      if (
        decision.status === 'accepted' &&
        payload &&
        this.shouldBypassStaleSyncRejection(payload, existing.response)
      ) {
        await client.idempotencyKey.update({
          where: {
            companyId_key: {
              companyId,
              key
            }
          },
          data: {
            requestHash,
            response: decision
          }
        });
      }
    } catch {
      // Keep sync flow resilient even if idempotency persistence is temporarily unavailable.
    }
  }

  private async readIdempotencyRow(
    companyId: string,
    key: string
  ): Promise<{ requestHash: string; response: unknown } | null> {
    const client = await this.getIdempotencyClient(companyId);
    if (!client) {
      return null;
    }
    try {
      const row = await client.idempotencyKey.findUnique({
        where: {
          companyId_key: {
            companyId,
            key
          }
        },
        select: {
          requestHash: true,
          response: true
        }
      });
      if (!row) {
        return null;
      }
      return {
        requestHash: String(row.requestHash),
        response: row.response
      };
    } catch {
      return null;
    }
  }

  private async getIdempotencyClient(companyId: string): Promise<{
    idempotencyKey: {
      findUnique: (args: {
        where: { companyId_key: { companyId: string; key: string } };
        select: { requestHash: true; response: true };
      }) => Promise<{ requestHash: unknown; response: unknown } | null>;
      create: (args: {
        data: {
          companyId: string;
          key: string;
          requestHash: string;
          response: IdempotencyReplayDecision;
        };
      }) => Promise<unknown>;
      update: (args: {
        where: { companyId_key: { companyId: string; key: string } };
        data: {
          requestHash: string;
          response: IdempotencyReplayDecision;
        };
      }) => Promise<unknown>;
    };
  } | null> {
    if (!this.tenantRouter) {
      return null;
    }
    try {
      const binding = await this.tenantRouter.forCompany(companyId);
      const client = binding.client as unknown as {
        idempotencyKey?: {
          findUnique?: (args: {
            where: { companyId_key: { companyId: string; key: string } };
            select: { requestHash: true; response: true };
          }) => Promise<{ requestHash: unknown; response: unknown } | null>;
          create?: (args: {
            data: {
              companyId: string;
              key: string;
              requestHash: string;
              response: IdempotencyReplayDecision;
            };
          }) => Promise<unknown>;
          update?: (args: {
            where: { companyId_key: { companyId: string; key: string } };
            data: {
              requestHash: string;
              response: IdempotencyReplayDecision;
            };
          }) => Promise<unknown>;
        };
      };
      if (
        !client.idempotencyKey ||
        typeof client.idempotencyKey.findUnique !== 'function' ||
        typeof client.idempotencyKey.create !== 'function' ||
        typeof client.idempotencyKey.update !== 'function'
      ) {
        return null;
      }
      return {
        idempotencyKey: {
          findUnique: client.idempotencyKey.findUnique,
          create: client.idempotencyKey.create,
          update: client.idempotencyKey.update
        }
      };
    } catch {
      return null;
    }
  }

  private shouldBypassStaleSaleRewardRejection(
    payload: Record<string, unknown>,
    response: unknown
  ): boolean {
    if (this.isSaleRewardRedemptionPayload(payload)) {
      return false;
    }
    if (!response || typeof response !== 'object') {
      return false;
    }
    const record = response as Record<string, unknown>;
    return (
      String(record.status ?? '').toLowerCase() === 'rejected' &&
      String(record.reason ?? '') === 'Sale reward sync payload is missing reward id'
    );
  }

  private shouldBypassStaleSyncRejection(
    payload: Record<string, unknown>,
    response: unknown
  ): boolean {
    if (this.shouldBypassStaleSaleRewardRejection(payload, response)) {
      return true;
    }
    if (!response || typeof response !== 'object') {
      return false;
    }
    const record = response as Record<string, unknown>;
    if (String(record.status ?? '').toLowerCase() !== 'rejected') {
      return false;
    }
    const reason = String(record.reason ?? '');
    return (
      reason === 'Lending record not found' ||
      reason === 'Insufficient shift cash balance for petty cash OUT' ||
      reason === 'Transfer requires an OPEN shift' ||
      reason.startsWith('Insufficient FULL cylinders for ') ||
      reason.startsWith('Insufficient stock for ') ||
      reason.startsWith('Insufficient EMPTY stock for ') ||
      reason.startsWith('Insufficient FULL stock for ') ||
      /^Customer .+ not found$/.test(reason) ||
      reason === 'Shift must be OPEN before close action' ||
      /^Shift .+ (?:not found|is not OPEN)$/.test(reason) ||
      /^Sale line .+ does not belong to this sale$/.test(reason) ||
      reason.startsWith('Delivery assignment user was not found for rider/personnel reference:')
    );
  }

  private isSaleRewardRedemptionPayload(payload: Record<string, unknown>): boolean {
    const rewardId = this.asString(payload.reward_id ?? payload.rewardId);
    return (
      payload.reward_redemption_used === true ||
      payload.rewardRedemptionUsed === true ||
      rewardId !== undefined
    );
  }

  private companyScopedKey(companyId: string, value: string): string {
    return `${companyId}::${value}`;
  }
}

type DeliveryStatus =
  | 'CREATED'
  | 'ASSIGNED'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'FAILED'
  | 'RETURNED'
  | 'COMPLETE';
type ShiftCloseSecurityAssessment = {
  cash_variance: number | null;
  discrepancy_tolerance: number;
  item_logs_count: number;
  posted_sale_count: number;
  discrepancy_detected: boolean;
  discrepancy_reasons: string[];
};
type ShiftState = {
  id: string;
  status: 'OPEN' | 'CLOSED';
  opening_cash: number;
  closing_cash?: number;
  balance: number;
  opened_at: string;
  closed_at?: string;
  branch_id?: string;
  location_id?: string;
  user_id?: string;
  device_id?: string;
};
type PettyCashEntryRecord = {
  id: string;
  shift_id: string;
  category_code: string;
  direction: 'IN' | 'OUT';
  amount: number;
  notes?: string;
  posted_at: string;
  balance_after: number;
  attachments?: PettyCashAttachmentRecord[];
};

type PettyCashAttachmentRecord = {
  id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  data_base64?: string | null;
  uploaded_url?: string | null;
  source_channel?: string | null;
  created_at: string;
};
