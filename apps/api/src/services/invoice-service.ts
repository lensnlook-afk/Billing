import { createHash, randomUUID } from 'node:crypto';
import type { Db } from '../lib/db.js'; import type { Actor } from '../lib/auth.js'; import { AppError } from '../lib/errors.js'; import { audit } from '../lib/audit.js'; import { fromPaise, multiply, toPaise } from '../lib/money.js';

export type SaleInput = { customerId?: string; locationId: string; items: { variantId: string; quantity: number; discount?: string }[]; billDiscount?: string; payments: { amount: string; method: 'CASH'|'UPI'|'CARD'|'BANK_TRANSFER'|'OTHER'; reference?: string }[] };
type Reply = { invoiceId: string; invoiceNumber: string; grandTotal: string; amountPaid: string; amountDue: string; paymentStatus: string };
const requestHash = (input: SaleInput) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const tax = (net: bigint, rate: string) => { const basisPoints = toPaise(rate); return (net * basisPoints + 5000n) / 10000n; };

export async function postSale(db: Db, actor: Actor, input: SaleInput, idempotencyKey: string, context: { ip: string | null; requestId: string }): Promise<Reply> {
  const bodyHash = requestHash(input);
  const claimed = await db.query(`INSERT INTO idempotency_keys(key,user_id,request_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key`, [idempotencyKey, actor.id, bodyHash]);
  if (!claimed.rowCount) {
    const prior = await db.query('SELECT user_id,request_hash,status_code,response_body FROM idempotency_keys WHERE key=$1 FOR UPDATE', [idempotencyKey]); const record = prior.rows[0];
    if (record.user_id !== actor.id || record.request_hash !== bodyHash) throw new AppError(409, 'Idempotency key was already used with a different request.', 'IDEMPOTENCY_CONFLICT');
    if (record.status_code && record.response_body) return record.response_body as Reply;
    throw new AppError(409, 'A matching request is still being processed. Retry shortly.', 'REQUEST_IN_PROGRESS');
  }
  if (input.customerId) { const customer = await db.query('SELECT id FROM customers WHERE id=$1 AND deleted_at IS NULL', [input.customerId]); if (!customer.rowCount) throw new AppError(404, 'Customer was not found.', 'CUSTOMER_NOT_FOUND'); }
  const ids = input.items.map(item => item.variantId);
  // Check for duplicate variant IDs (same product added twice)
  if (new Set(ids).size !== ids.length) throw new AppError(422, 'Duplicate products in cart — please refresh and try again.', 'DUPLICATE_ITEMS');
  const products = await db.query(`SELECT v.id,v.sku,v.selling_price,p.tax_rate,p.product_name AS name,v.variant,v.color FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=ANY($1::uuid[]) AND v.active AND p.is_active FOR UPDATE`, [ids]);
  if (products.rowCount !== ids.length) {
    // Find which product(s) are missing to give a clearer error
    const found = new Set(products.rows.map((r: { id: string }) => r.id));
    const missing = ids.filter(id => !found.has(id));
    throw new AppError(422, `Product not found or no longer available (ID: ${missing[0]?.slice(0,8)}…). Please refresh the product list.`, 'PRODUCT_UNAVAILABLE');
  }
  // Use total stock across ALL locations — billing is generic (not location-gated)
  // NOTE: cannot use FOR UPDATE with GROUP BY in Postgres — lock rows individually
  const balances = await db.query(
    `SELECT variant_id, COALESCE(SUM(quantity),0)::int AS quantity
     FROM inventory_balances WHERE variant_id=ANY($1::uuid[]) GROUP BY variant_id`,
    [ids]
  );
  const quantities = new Map(balances.rows.map((row: { variant_id: string; quantity: number }) => [row.variant_id, row.quantity]));

  // Ensure a balance row exists for the invoice location (for movement tracking)
  await db.query(`INSERT INTO inventory_balances(variant_id,location_id,quantity) SELECT unnest($1::uuid[]),$2,0 ON CONFLICT DO NOTHING`, [ids, input.locationId]);

  const byId = new Map(products.rows.map(row => [row.id, row])); let subtotal = 0n, discountTotal = 0n, taxTotal = 0n;
  const lines = input.items.map(item => { const product = byId.get(item.variantId)!; const price = toPaise(product.selling_price); const discount = toPaise(item.discount ?? '0.00'); const gross = multiply(price,item.quantity); if (discount > gross) throw new AppError(422, `Discount exceeds price for ${product.sku}.`, 'INVALID_DISCOUNT'); const net = gross-discount; const lineTax = tax(net,product.tax_rate); if ((quantities.get(item.variantId) ?? 0) < item.quantity) throw new AppError(409, `${product.sku} has insufficient stock (total: ${quantities.get(item.variantId) ?? 0}).`, 'INSUFFICIENT_STOCK'); subtotal += gross; discountTotal += discount; taxTotal += lineTax; return { ...item, product, price, discount, net, lineTax, total: net + lineTax }; });
  const billDiscount = toPaise(input.billDiscount ?? '0.00');
  const netBeforeBillDiscount = subtotal - discountTotal;
  if (billDiscount > netBeforeBillDiscount) throw new AppError(422, 'Bill discount exceeds the bill subtotal after line discounts.', 'INVALID_DISCOUNT');
  const grandTotal = netBeforeBillDiscount - billDiscount + taxTotal; const paymentTotal = input.payments.reduce((total,payment) => total + toPaise(payment.amount),0n); if (paymentTotal > grandTotal) throw new AppError(422, 'Payments cannot exceed the invoice total. Use the refund workflow for excess amounts.', 'OVERPAYMENT');
  const amountDue = grandTotal-paymentTotal; const paymentStatus = paymentTotal === 0n ? 'UNPAID' : amountDue === 0n ? 'PAID' : 'PARTIALLY_PAID';
  const orgId = '11111111-0000-0000-0000-000000000001';
  const year = new Date().getUTCFullYear();
  await db.query(`INSERT INTO document_sequences(organization_id,prefix,year,last_value) VALUES($1,'INV',$2,0) ON CONFLICT DO NOTHING`, [orgId, year]);
  const sequence = await db.query(`UPDATE document_sequences SET last_value=last_value+1 WHERE organization_id=$1 AND prefix='INV' AND year=$2 RETURNING last_value`, [orgId, year]);

  // Invoice number: {employee initial}-{location code}-{DD}{Mon}-{HHMM}
  // e.g. R-BDM-20Sep-1432
  const locationRow = await db.query(`SELECT code FROM locations WHERE id=$1`, [input.locationId]);
  const locCode = locationRow.rows[0]?.code ?? 'STR';
  const locShort = locCode === 'BADAMI' ? 'BDM' : locCode === 'ILKAL' ? 'ILK' : locCode.slice(0,3);
  // Invoice number: {employee initial}-{location}-{DD}{Mon}-{HHMMss}
  // e.g. R-BDM-20Sep-143217  (seconds guarantee uniqueness within a minute)
  const now = new Date();
  const dd   = String(now.getDate()).padStart(2,'0');
  const mon  = now.toLocaleString('en-IN', { month: 'short' });
  const hh   = String(now.getHours()).padStart(2,'0');
  const mm   = String(now.getMinutes()).padStart(2,'0');
  const ss   = String(now.getSeconds()).padStart(2,'0');
  const empInitial = (actor.displayName || actor.loginName || 'X')[0].toUpperCase();
  const invoiceNumber = `${empInitial}-${locShort}-${dd}${mon}-${hh}${mm}${ss}-${String(sequence.rows[0].last_value).padStart(3,'0')}`;
  const invoice = await db.query(`INSERT INTO invoices(invoice_number,customer_id,payment_status,subtotal,discount_total,tax_total,grand_total,amount_paid,amount_due,cashier_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [invoiceNumber,input.customerId ?? null,paymentStatus,fromPaise(subtotal),fromPaise(discountTotal),fromPaise(taxTotal),fromPaise(grandTotal),fromPaise(paymentTotal),fromPaise(amountDue),actor.id,idempotencyKey]); const invoiceId = invoice.rows[0].id as string;
  for (const line of lines) { const description = [line.product.name,line.product.variant,line.product.color].filter(Boolean).join(' · '); await db.query(`INSERT INTO invoice_items(invoice_id,variant_id,sku_snapshot,description_snapshot,quantity,unit_price,discount_amount,tax_rate,line_total) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[invoiceId,line.variantId,line.product.sku,description,line.quantity,fromPaise(line.price),fromPaise(line.discount),line.product.tax_rate,fromPaise(line.total)]); const before = quantities.get(line.variantId)!; const after = before-line.quantity; // Deduct from whichever location has the stock (generic billing)
    await db.query(
      `UPDATE inventory_balances SET quantity=quantity-$1,updated_at=now()
       WHERE variant_id=$2 AND location_id=(
         SELECT location_id FROM inventory_balances
         WHERE variant_id=$2 AND quantity>0
         ORDER BY quantity DESC LIMIT 1
       )`,
      [line.quantity, line.variantId]
    ); await db.query(`INSERT INTO inventory_movements(variant_id,location_id,movement_type,quantity_delta,quantity_before,quantity_after,reference_type,reference_id,performed_by) VALUES($1,$2,'SALE',$3,$4,$5,'INVOICE',$6,$7)`,[line.variantId,input.locationId,-line.quantity,before,after,invoiceId,actor.id]); }
  // Store payment method on the invoice row for reporting
  const paymentMethod = input.payments.length > 0 ? input.payments[0].method : null;
  if (paymentMethod) {
    await db.query('UPDATE invoices SET payment_method=$1 WHERE id=$2', [paymentMethod, invoiceId]);
  }
  const response: Reply = { invoiceId, invoiceNumber, grandTotal: fromPaise(grandTotal), amountPaid: fromPaise(paymentTotal), amountDue: fromPaise(amountDue), paymentStatus };

  // Fetch customer name for audit log if available
  let customerName: string | null = null;
  if (input.customerId) {
    const cust = await db.query('SELECT full_name, phone FROM customers WHERE id=$1', [input.customerId]);
    if (cust.rows[0]) customerName = `${cust.rows[0].full_name}${cust.rows[0].phone ? ` (${cust.rows[0].phone})` : ''}`;
  }

  await audit(db, actor, {
    action: 'ORDER_PLACED',
    entityType: 'invoice',
    entityId: invoiceId,
    newValue: {
      invoiceNumber,
      customer: customerName ?? 'Walk-in',
      cashier: actor.displayName || actor.loginName,
      location: locShort,
      items: lines.map(l => ({
        product: l.product.name,
        sku: l.product.sku,
        qty: l.quantity,
        price: fromPaise(l.price),
        total: fromPaise(l.total),
      })),
      grandTotal: fromPaise(grandTotal),
      discountTotal: fromPaise(discountTotal + billDiscount),
      amountPaid: fromPaise(paymentTotal),
      amountDue: fromPaise(amountDue),
      paymentStatus,
    },
    transactionId: invoiceId,
    ip: context.ip,
    requestId: context.requestId,
  });
  await db.query(`UPDATE idempotency_keys SET status_code=201,response_body=$2,completed_at=now() WHERE key=$1`,[idempotencyKey,response]); return response;
}
