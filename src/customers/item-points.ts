// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { pointsForAmount } from './loyalty';

/** A product's loyalty points for one size ("" = every size / an item with one size) */
export interface PointsRow { productId: string; size: string; earn: number; redeem: number }

/** The size chosen on a line (option of the SIZE group), "" when it has none */
export function sizeOfLine(modifiers: { type: string; option: string }[]): string {
  return modifiers.find((m) => m.type === 'SIZE')?.option ?? '';
}

/** The points of a product in a size: that size's row, else the "every size" row */
export function pointsOf(rows: PointsRow[], productId: string, size: string): { earn: number; redeem: number } | null {
  return rows.find((r) => r.productId === productId && r.size === size) ?? rows.find((r) => r.productId === productId && r.size === '') ?? null;
}

export interface PointsLine {
  productId: string;
  name: string;
  size: string;
  quantity: number;
  /** The line's total after discounts and tax */
  total: Prisma.Decimal;
  payWithPoints: boolean;
}

/**
 * Points paid and earned per line.
 *  - A line paid with points costs its points (redeem x quantity) and its whole total is taken off the bill.
 *  - A line whose product has its own earn points gets them (earn x quantity), unless it was paid with points.
 *  - Other lines earn by money, on their share of what is actually paid.
 * With no item points at all, this is exactly the old rule: points for the amount due.
 */
export function planPoints(lines: PointsLine[], rows: PointsRow[], money: { total: Prisma.Decimal; wholeSaleValue: Prisma.Decimal }) {
  const ZERO = new Prisma.Decimal(0);
  const perLine = lines.map((l) => {
    const p = pointsOf(rows, l.productId, l.size);
    if (l.payWithPoints) {
      if (!p?.redeem) throw new BadRequestException(`${l.name}${l.size ? ` (${l.size})` : ''} cannot be paid with points`);
      if (!Number.isInteger(l.quantity)) throw new BadRequestException(`${l.name}: pay with points for whole items only`);
      return { redeem: p.redeem * l.quantity, value: l.total, earn: 0, byMoney: false };
    }
    if (p?.earn) return { redeem: 0, value: ZERO, earn: Math.floor(p.earn * l.quantity), byMoney: false };
    return { redeem: 0, value: ZERO, earn: 0, byMoney: true };
  });
  const itemRedeem = perLine.reduce((t, x) => t + x.redeem, 0);
  const itemValue = perLine.reduce((t, x) => t.plus(x.value), ZERO);
  const pointsDiscount = money.wholeSaleValue.plus(itemValue);
  const amountDue = money.total.minus(pointsDiscount);
  let earned: number;
  if (perLine.every((x) => x.byMoney)) earned = pointsForAmount(amountDue);
  else {
    // the money lines' share of what is paid (the whole-sale points discount comes off every paid line)
    const base = money.total.minus(itemValue);
    const moneyLines = lines.reduce((t, l, i) => (perLine[i].byMoney ? t.plus(l.total) : t), ZERO);
    const paidShare = base.gt(0) ? moneyLines.mul(amountDue.div(base)) : ZERO;
    earned = perLine.reduce((t, x) => t + x.earn, 0) + (paidShare.gt(0) ? pointsForAmount(paidShare) : 0);
  }
  return { perLine: perLine.map((x) => x.redeem), itemRedeem, itemValue, pointsDiscount, amountDue, earned };
}
