// What an inventory item is to the business. An owner can set it explicitly
// (inventory.item_role); until they do, factory-sector items are classified from
// their name with the same rule the Factory tab uses (stockRoleOf), so the tag
// is useful immediately. Items outside the factory sector get no tag unless set.
import { stockRoleOf } from '@/lib/factory-unit-cost'

export type ItemRole = 'raw' | 'bulk' | 'finished' | 'byproduct' | 'other'
export const ITEM_ROLES: ItemRole[] = ['raw', 'bulk', 'finished', 'byproduct', 'other']
export const isItemRole = (v: unknown): v is ItemRole => typeof v === 'string' && (ITEM_ROLES as string[]).includes(v)

export interface RoleInput { name: string; item_role?: string | null; sector?: string | null; location_id?: string | null }

export function itemRoleOf(item: RoleInput, factoryTypeFor: (locationId?: string | null) => string | null | undefined): { role: ItemRole | null; explicit: boolean } {
  if (isItemRole(item.item_role)) return { role: item.item_role, explicit: true }
  if (item.sector === 'factory') return { role: stockRoleOf(factoryTypeFor(item.location_id), item.name), explicit: false }
  return { role: null, explicit: false }
}

/** Raw and in-production stock is what a factory runs out of; finished goods and by-products are what it sells. */
export const isMaterialRole = (r: ItemRole | null | undefined) => r === 'raw' || r === 'bulk'
