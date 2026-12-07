import { NextRequest, NextResponse } from 'next/server';
import { getAdminClient } from '@/lib/supabase-admin';
import { fetchAll } from '@/lib/supabase-fetch-all';
import { getAuthUser, unauthorized } from '@/lib/auth';

function detectLeverage(shortName: string): string {
  const n = shortName.toUpperCase();
  const isInverse = n.includes('ULTRASHORT') || n.includes('BEAR') || n.includes('INVERSE') ||
    n.includes('-1X') || n.includes('-2X') || n.includes('-3X') ||
    (n.includes('SHORT') && !n.includes('ULTRAPRO SHORT') && n.includes('ULTRA'));
  const is3x = n.includes('3X') || n.includes('TRIPLE') || (n.includes('ULTRAPRO') && !isInverse);
  const is2x = n.includes('2X') || n.includes('DOUBLE') ||
    (n.includes('ULTRA') && !n.includes('ULTRASHORT') && !n.includes('ULTRAPRO'));
  if (is3x && isInverse) return '-3x';
  if (is2x && isInverse) return '-2x';
  if (isInverse) return 'inv';
  if (is3x) return '3x';
  if (is2x) return '2x';
  return '';
}

async function fetchPriceData(ticker: string): Promise<{ price: number; prevClose: number; quoteType: string; leverage: string }> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1d`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, next: { revalidate: 60 } });
    if (!res.ok) return { price: 0, prevClose: 0, quoteType: '', leverage: '' };
    const data = await res.json();
    const meta = data?.chart?.result?.[0]?.meta;
    const quoteType: string = meta?.instrumentType ?? meta?.quoteType ?? '';
    const nameForLeverage = `${meta?.longName ?? ''} ${meta?.shortName ?? ''}`;
    const leverage = quoteType === 'ETF' ? detectLeverage(nameForLeverage) : '';
    return { price: meta?.regularMarketPrice ?? 0, prevClose: meta?.chartPreviousClose ?? 0, quoteType, leverage };
  } catch { return { price: 0, prevClose: 0, quoteType: '', leverage: '' }; }
}

interface Lot { id: string; ticker: string; account_id: string; transaction_date: string; quantity: number; price: number; fee: number; remaining: number; }

// Deplete lots oldest-first (fifo) or newest-first (lifo); returns leftover unfulfilled quantity.
function depleteOrdered(candidates: Lot[], need: number, reverse: boolean): number {
  const ordered = reverse ? [...candidates].reverse() : candidates;
  for (const lot of ordered) {
    if (need <= 0.00001) break;
    if (lot.remaining < 0.00001) continue;
    const use = Math.min(lot.remaining, need);
    lot.remaining -= use;
    need -= use;
  }
  return need;
}

// Deplete lots proportionally to their remaining share (average-cost semantics); returns leftover unfulfilled quantity.
function depleteProRata(candidates: Lot[], need: number): number {
  const eligible = candidates.filter(l => l.remaining > 0.00001);
  const total = eligible.reduce((s, l) => s + l.remaining, 0);
  if (total <= 0.00001) return need;
  const take = Math.min(total, need);
  let used = 0;
  eligible.forEach((lot, i) => {
    const isLast = i === eligible.length - 1;
    const use = isLast ? (take - used) : Math.min(lot.remaining, (lot.remaining / total) * take);
    lot.remaining -= use;
    used += use;
  });
  return need - used;
}

export async function GET(req: NextRequest) {
  const user = await getAuthUser();
  if (!user) return unauthorized();
  const supabase = getAdminClient();
  const { searchParams } = new URL(req.url);
  const accountIdsParam = searchParams.get('account_ids');
  const filterIds = accountIdsParam ? accountIdsParam.split(',').filter(Boolean) : null;

  const { data: allAccounts } = await supabase.from('accounts').select('id, name, hidden').eq('user_id', user.id).order('name');
  const visibleAccounts = (allAccounts || []).filter((a: any) => !a.hidden);

  // Fetch all transactions (types stored as uppercase in Supabase)
  const [
    { data: buyRows },
    { data: sellRows },
    { data: splitRows },
    { data: allTxRows },
    { data: cashFlowRows },
  ] = await Promise.all([
    fetchAll(() => supabase.from('transactions').select('id, transaction_date, ticker, account_id, quantity, price, fee')
      .eq('user_id', user.id).ilike('type', 'buy').order('transaction_date').order('id')),
    fetchAll(() => supabase.from('transactions').select('id, transaction_date, ticker, account_id, quantity, lot_method')
      .eq('user_id', user.id).ilike('type', 'sell').order('transaction_date').order('id')),
    fetchAll(() => supabase.from('transactions').select('id, transaction_date, ticker, account_id, quantity, type')
      .eq('user_id', user.id).or('type.ilike.split,type.ilike.consolidation').order('transaction_date').order('id')),
    fetchAll(() => supabase.from('transactions').select('account_id, type, quantity, price, fee').eq('user_id', user.id).order('id')),
    fetchAll(() => supabase.from('cash_flow').select('account_id, amount, type').eq('user_id', user.id).order('id')),
  ]);

  // Sells with specific-lot selections need their saved buy-lot assignments
  const specificSellIds = (sellRows || []).filter((r: any) => r.lot_method === 'specific').map((r: any) => r.id);
  const assignmentsBySell: Record<string, { buy_tx_id: string; quantity: number }[]> = {};
  if (specificSellIds.length > 0) {
    const { data: assignRows } = await supabase
      .from('lot_assignments')
      .select('sell_tx_id, buy_tx_id, quantity')
      .eq('user_id', user.id)
      .in('sell_tx_id', specificSellIds);
    for (const row of assignRows || []) {
      (assignmentsBySell[row.sell_tx_id] ??= []).push({ buy_tx_id: row.buy_tx_id, quantity: row.quantity });
    }
  }

  // Pass 1: create all lots from buys regardless of date order
  // (handles bad data where sell date < buy date)
  const lots: Lot[] = (buyRows || []).map((r: any) => ({ ...r, remaining: r.quantity }));

  // Pass 2: process sells and splits in chronological order
  type SellEvent  = { _kind: 'sell';                     id: string; transaction_date: string; ticker: string; account_id: string; quantity: number; lot_method: string | null; };
  type SplitEvent = { _kind: 'split' | 'consolidation'; id: string; transaction_date: string; ticker: string; account_id: string; quantity: number; };

  const timeline: (SellEvent | SplitEvent)[] = [
    ...(sellRows  || []).map((r: any) => ({ ...r, _kind: 'sell' as const })),
    ...(splitRows || []).map((r: any) => ({ ...r, _kind: r.type.toLowerCase() as 'split' | 'consolidation' })),
  ].sort((a, b) => {
    const d = a.transaction_date.localeCompare(b.transaction_date);
    if (d !== 0) return d;
    const na = Number(a.id), nb = Number(b.id);
    return (!isNaN(na) && !isNaN(nb)) ? na - nb : String(a.id).localeCompare(String(b.id));
  });

  for (const ev of timeline) {
    if (ev._kind !== 'sell') {
      const ratio = ev.quantity;
      for (const lot of lots) {
        if (lot.ticker !== ev.ticker || lot.account_id !== ev.account_id || lot.remaining < 0.00001) continue;
        if (ev._kind === 'split') {
          lot.quantity  *= ratio;
          lot.remaining *= ratio;
          lot.price     /= ratio;
        } else {
          lot.quantity  /= ratio;
          lot.remaining /= ratio;
          lot.price     *= ratio;
        }
      }
    } else {
      // sell — depletion order follows the transaction's chosen tax-lot method,
      // same-account lots first, then cross-account fallback for mismatched data.
      // Within each tier, lots dated on/before the sell are tried first; lots dated
      // *after* the sell (e.g. a position fully closed out and later reopened) are
      // only used as a last-resort fallback for out-of-order/bad data, so a rebuy
      // can never bleed its cost basis backward into an earlier, already-closed sale.
      const isEligible = (l: Lot) => l.transaction_date <= ev.transaction_date;
      const sameAcctAll = lots.filter(l => l.ticker === ev.ticker && l.account_id === ev.account_id);
      const allForTickerAll = lots.filter(l => l.ticker === ev.ticker);
      const sameAcctEligible = sameAcctAll.filter(isEligible);
      const sameAcctFuture = sameAcctAll.filter(l => !isEligible(l));
      const allEligible = allForTickerAll.filter(isEligible);
      const allFuture = allForTickerAll.filter(l => !isEligible(l));
      const method = ev.lot_method || 'fifo';

      if (method === 'specific') {
        const byId = new Map(allForTickerAll.map(l => [String(l.id), l]));
        let used = 0;
        for (const a of assignmentsBySell[ev.id] || []) {
          const lot = byId.get(String(a.buy_tx_id));
          if (!lot) continue;
          const use = Math.min(lot.remaining, a.quantity);
          lot.remaining -= use;
          used += use;
        }
        // Fall back to FIFO for any shortfall (e.g. stale assignments) so quantities stay consistent
        let need = ev.quantity - used;
        if (need > 0.00001) need = depleteOrdered(sameAcctEligible, need, false);
        if (need > 0.00001) need = depleteOrdered(allEligible, need, false);
        if (need > 0.00001) need = depleteOrdered(sameAcctFuture, need, false);
        if (need > 0.00001) depleteOrdered(allFuture, need, false);
      } else if (method === 'average_cost') {
        let need = depleteProRata(sameAcctEligible, ev.quantity);
        if (need > 0.00001) need = depleteProRata(allEligible, need);
        if (need > 0.00001) need = depleteProRata(sameAcctFuture, need);
        if (need > 0.00001) depleteProRata(allFuture, need);
      } else {
        const reverse = method === 'lifo';
        let need = depleteOrdered(sameAcctEligible, ev.quantity, reverse);
        if (need > 0.00001) need = depleteOrdered(allEligible, need, reverse);
        if (need > 0.00001) need = depleteOrdered(sameAcctFuture, need, reverse);
        if (need > 0.00001) depleteOrdered(allFuture, need, reverse);
      }
    }
  }

  const posMap: Record<string, { qty: number; cost: number }> = {};
  for (const lot of lots) {
    if (lot.remaining < 0.00001) continue;
    if (!posMap[lot.ticker]) posMap[lot.ticker] = { qty: 0, cost: 0 };
    const feePerShare = lot.quantity > 0 ? lot.fee / lot.quantity : 0;
    posMap[lot.ticker].qty += lot.remaining;
    posMap[lot.ticker].cost += lot.remaining * (lot.price + feePerShare);
  }

  const activeTickers = Object.keys(posMap);
  const priceDataArr = await Promise.all(activeTickers.map(fetchPriceData));
  const priceMap: Record<string, number> = {};
  const prevCloseMap: Record<string, number> = {};
  const quoteTypeMap: Record<string, string> = {};
  const leverageMap: Record<string, string> = {};
  activeTickers.forEach((t, i) => {
    priceMap[t] = priceDataArr[i].price;
    prevCloseMap[t] = priceDataArr[i].prevClose;
    quoteTypeMap[t] = priceDataArr[i].quoteType;
    leverageMap[t] = priceDataArr[i].leverage;
  });

  // Cash from all transactions (uppercase type comparison)
  const accCashMap: Record<string, number> = {};
  for (const tx of allTxRows || []) {
    const t = (tx.type as string).toLowerCase();
    const delta = t === 'sell' ? tx.quantity * tx.price - tx.fee
      : t === 'buy' ? -(tx.quantity * tx.price + tx.fee)
      : t === 'dividend' ? (tx.quantity > 0 ? tx.quantity * tx.price : tx.price)
      : t === 'cash' ? tx.price : 0;
    accCashMap[tx.account_id] = (accCashMap[tx.account_id] || 0) + delta;
  }
  for (const cf of cashFlowRows || []) {
    const delta = cf.type === 'DEPOSIT' ? cf.amount : -cf.amount;
    accCashMap[cf.account_id] = (accCashMap[cf.account_id] || 0) + delta;
  }

  const accStockMap: Record<string, number> = {};
  for (const lot of lots) {
    if (lot.remaining < 0.00001) continue;
    accStockMap[lot.account_id] = (accStockMap[lot.account_id] || 0) + lot.remaining * (priceMap[lot.ticker] || 0);
  }

  const account_breakdown = visibleAccounts.map((acc: any) => ({
    account_id: acc.id,
    account_name: acc.name,
    cash: accCashMap[acc.id] || 0,
    stock_value: accStockMap[acc.id] || 0,
  }));

  // Apply account filter to totals and positions
  const activeIds: Set<string> = filterIds
    ? new Set(filterIds)
    : new Set(visibleAccounts.map((a: any) => a.id));

  const totalCash = [...activeIds].reduce((s, id) => s + (accCashMap[id] || 0), 0);

  // Filtered positions: only lots belonging to active accounts
  const filtPosMap: Record<string, { qty: number; cost: number }> = {};
  for (const lot of lots) {
    if (lot.remaining < 0.00001 || !activeIds.has(lot.account_id)) continue;
    if (!filtPosMap[lot.ticker]) filtPosMap[lot.ticker] = { qty: 0, cost: 0 };
    const feePerShare = lot.quantity > 0 ? lot.fee / lot.quantity : 0;
    filtPosMap[lot.ticker].qty += lot.remaining;
    filtPosMap[lot.ticker].cost += lot.remaining * (lot.price + feePerShare);
  }

  const filteredPositions = Object.keys(filtPosMap).map(ticker => {
    const pos = filtPosMap[ticker];
    const avg_cost = pos.qty > 0 ? pos.cost / pos.qty : 0;
    const current_price = priceMap[ticker] || 0;
    const prev_close = prevCloseMap[ticker] || 0;
    const value = pos.qty * current_price;
    const return_amount = value - pos.cost;
    const return_pct = pos.cost > 0 ? (return_amount / pos.cost) * 100 : 0;
    return { ticker, quantity: pos.qty, avg_cost, current_price, prev_close, value, cost: pos.cost, return_pct, return_amount, quote_type: quoteTypeMap[ticker] ?? '', leverage: leverageMap[ticker] ?? '' };
  });

  return NextResponse.json({
    positions: filteredPositions,
    cash: totalCash,
    stock_value: filteredPositions.reduce((s, p) => s + p.value, 0),
    account_breakdown,
  });
}
