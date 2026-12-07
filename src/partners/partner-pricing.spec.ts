// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { Prisma } from '@prisma/client';
import { mergeOptions } from './partner-pricing';

const row = (optionId: string, groupId: string, price: number) => ({ optionId, groupId, price: new Prisma.Decimal(price), isDefault: false });

describe('mergeOptions (partner size prices)', () => {
  const own = [row('s', 'size', 0), row('l', 'size', 0.5), row('oat', 'milk', 0.3)];

  it('keeps the store rows when the partner has none', () => {
    expect(mergeOptions(own, undefined)).toBe(own);
    expect(mergeOptions(own, [])).toBe(own);
  });

  it('replaces only the option groups the partner prices', () => {
    const out = mergeOptions(own, [row('s', 'size', 0), row('l', 'size', 0.8)]);
    expect(out.map((o) => `${o.optionId}:${o.price}`)).toEqual(['oat:0.3', 's:0', 'l:0.8']);
  });
});
