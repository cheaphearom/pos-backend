// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * What a delivery partner owes for its orders, shared by the partners report and the partner balances.
 * Needs the sale as `s` and its partner as `dp`.
 * - owed: the "Paid by partner" payments, after refunds (order total incl. tax)
 * - commission: the partner's % of that; the % saved on the order, or the partner's current % on older orders
 */
import { Prisma } from '@prisma/client';

export const OWED_SQL = Prisma.sql`((SELECT coalesce(sum(pm.amount), 0) FROM payments pm WHERE pm.sale_id = s.id AND pm.method = 'DELIVERY_PARTNER')
  * CASE WHEN s.amount_due > 0 THEN (s.amount_due - s.refunded_total) / s.amount_due ELSE 0 END)`;

export const COMMISSION_SQL = Prisma.sql`(${OWED_SQL} * coalesce(s.partner_commission_pct, dp.commission_percent) / 100)`;
