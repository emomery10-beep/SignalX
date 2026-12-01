// Server-safe copy of EXPENSE_CATEGORIES from components/cfo/ReceiptScanner.tsx
// (that file is a client component, so server code can't import from it).
// Keep the two lists in sync.
export const EXPENSE_CATEGORY_LIST = [
  'Supplier / Stock Purchase',
  'Rent / Lease', 'Payroll', 'Utilities', 'Software / SaaS', 'Marketing & Ads',
  'Supplies', 'Travel', 'Meals & Entertainment', 'Shipping', 'Professional Services',
  'Equipment', 'Insurance', 'Taxes & Fees', 'Other',
]
