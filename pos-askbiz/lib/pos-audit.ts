// ============================================================
// POS Audit Logger — call logPosAudit() from any API route
// after a meaningful action completes.
// Uses the service client so it always succeeds regardless
// of the caller's auth context.
// ============================================================

import { createServiceClient } from '@/lib/supabase/server'
import type { PosAuthResult } from '@/lib/pos-auth'

export type PosAuditEvent =
  // Service jobs
  | 'job.created'
  | 'job.status_change'
  | 'job.updated'
  | 'job.part_added'
  | 'job.part_removed'
  | 'job.photo_uploaded'
  | 'job.device_scanned'
  // Factory captures
  | 'capture.submitted'
  | 'capture.approved'
  | 'capture.dispatch_notified'
  | 'capture.rejected'
  | 'capture.voided'
  | 'payment.recorded'
  | 'payment.reminder_sent'
  | 'factory.rates_changed'
  | 'factory.pack_format_changed'
  // Transactions
  | 'transaction.refund'
  | 'transaction.amended'
  // Staff
  | 'staff.created'
  | 'staff.updated'
  | 'staff.deactivated'
  | 'staff.pin_changed'
  // Shifts
  | 'shift.opened'
  | 'shift.closed'
  // Inventory
  | 'inventory.restocked'
  | 'inventory.adjusted'
  // Purchase orders
  | 'purchase_order.created'
  | 'purchase_order.sent'
  | 'purchase_order.received'
  | 'purchase_order.paid'
  | 'purchase_order.cancelled'
  // Factory: batch traceability
  | 'batch.checkpoint_logged'
  // Factory: quality checks
  | 'quality.check_logged'
  // Factory: downtime
  | 'downtime.reported'
  | 'downtime.closed'
  // Factory: production shifts (distinct from shift.opened/closed above,
  // which are the cash-register shift)
  | 'shift.production_opened'
  | 'shift.production_closed'
  // Factory: waybills
  | 'waybill.logged'
  // Factory: capture holds (curing / regulatory not-yet-releasable gate)
  | 'hold.cleared'

export interface PosAuditPayload {
  auth:        PosAuthResult
  event:       PosAuditEvent
  entityType?: string
  entityId?:   string
  fromValue?:  string
  toValue?:    string
  metadata?:   Record<string, unknown>
  staffName?:  string   // pass if already known, avoids extra DB lookup
  // Offline-write idempotency for events whose target row is mutated
  // repeatedly (e.g. job.status_change, inventory.restocked) — a single
  // client_tx_id column on the row itself can't record "have I applied
  // this specific mutation before" across many mutations, so this
  // append-only log is the dedup source of truth instead. Only meaningful
  // paired with a unique index scoped to the specific event (see
  // supabase/migrations/20260710_pos_inventory_restock_idempotency.sql).
  clientTxId?: string
}

/**
 * Append a record to pos_audit_log.
 * Fire-and-forget — never await this in the hot path if you don't need to.
 */
export async function logPosAudit(payload: PosAuditPayload): Promise<void> {
  try {
    const service = createServiceClient()

    // Resolve staff name if not provided
    let staffName = payload.staffName || null
    if (!staffName && payload.auth.staffId) {
      const { data: staff } = await service
        .from('pos_staff')
        .select('name')
        .eq('id', payload.auth.staffId)
        .maybeSingle()
      staffName = staff?.name || null
    }

    await service.from('pos_audit_log').insert({
      owner_id:    payload.auth.ownerId,
      staff_id:    payload.auth.staffId   || null,
      staff_role:  payload.auth.role      || null,
      staff_name:  staffName,
      event:       payload.event,
      entity_type: payload.entityType     || null,
      entity_id:   payload.entityId       || null,
      from_value:  payload.fromValue      || null,
      to_value:    payload.toValue        || null,
      metadata:    payload.metadata       || {},
      client_tx_id: payload.clientTxId    || null,
    })
  } catch (err) {
    // Never let audit failures break the main request
    console.error('[pos-audit] Failed to log:', err)
  }
}
