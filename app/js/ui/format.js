/*
Date labels shared by UI modules. Amounts are formatted by money.ts
formatAmount, the one amount formatter.
@category ui
*/

export const formatDate = (isoDate) => {
  const parsed = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleString("en-US", { month: "short", day: "numeric" });
};
