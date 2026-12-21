const key = (x) => x.trim().toLowerCase().replace(/\s+/gu, ' ');
export function suggestions(op, rules = [], categories = []) {
  if (
    !op ||
    op.kind !== 'expense' ||
    /возврат|сторно|отмена|перевод|refund|reversal|transfer/i.test(op.description)
  )
    return [];
  const value = key(op.description);
  return rules.flatMap((r) => {
    if (r.archived || !r.pattern.trim()) return [];
    const pattern = key(r.pattern);
    if (
      !(r.match_type === 'exact'
        ? value === pattern
        : r.match_type === 'contains' && value.includes(pattern))
    )
      return [];
    const category = categories.find((c) => c.id === r.category_id && !c.archived);
    return category
      ? [
          {
            name: category.name,
            reason: (r.match_type === 'exact' ? 'Совпадение' : 'Содержит') + ' «' + r.pattern + '»',
          },
        ]
      : [];
  });
}
