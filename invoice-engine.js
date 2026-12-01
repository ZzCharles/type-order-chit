/* Invoices: the rules (invoice-plan.md §3–§6; his order's step 3, 23 Oct 2026).
   An invoice comes in as lines (from his scan, or a CSV in the plan's fixed layout);
   these rules check the arithmetic, work out quantities, read pack sizes from the
   printed names, find each printed name's product (matched once), flag price
   changes, set what was invoiced against what The Pass sent, list credits to chase,
   and compare suppliers on a fair footing. The same way every time: no AI.
   Never confidently wrong: a line that doesn't add up is flagged (with the one safe
   fix the scanner proof used: a total that doesn't add up, when the quantity comes
   out clean, is net + GST), never kept quietly. Phone numbers and emails are never
   kept. Plain rules like move-data.js: no storage, clock, network or page; the page
   hands it what storage holds and keeps what it gives back. Not loaded by the page
   yet (step 2 of the plan's §10). */
(function(root, factory){
  if(typeof module === 'object' && module.exports) module.exports = factory();
  else root.InvoiceEngine = factory();
})(this, function(){
  var COLS = ['row', 'supplier', 'invoice_no', 'date', 'page', 'description', 'unit', 'qty_printed', 'unit_price_ex_gst', 'net_ex_gst', 'gst', 'total', 'note'];
  var DAY = 864e5;

  function cents(v){ return Math.round(Number(v) * 100); }
  function money(c){ return (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toFixed(2); }
  function round(v, dp){ var f = Math.pow(10, dp); return Math.round(v * f) / f; }
  /* "1,234.50", "$12.90" -> a number; "" -> null; anything else -> NaN (unreadable) */
  function num(s){
    s = String(s == null ? '' : s).trim();
    if(!s) return null;
    var t = s.replace(/[$,\s]/g, '');
    return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
  }
  function day(key){ return /^\d{4}-\d{2}-\d{2}$/.test(key || '') ? Date.parse(key + 'T00:00:00Z') : NaN; }

  var EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i;
  function hasPhone(s){ var m = String(s).match(/\+?\d[\d\s().-]{6,}\d/g) || []; return m.some(function(x){ return !/^\d{4}-\d{2}-\d{2}$/.test(x) && x.replace(/\D/g, '').length >= 8; }); }
  function hasContact(s){ return EMAIL.test(s) || hasPhone(s); }

  /* ---------- the CSV (plan §4) ---------- */
  function csvRows(text){
    var s = String(text == null ? '' : text).replace(/^﻿/, ''), rows = [], row = [], cell = '', q = false;
    for(var i = 0; i < s.length; i++){
      var c = s[i];
      if(q){
        if(c === '"'){ if(s[i + 1] === '"'){ cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if(c === '"' && cell === '') q = true;
      else if(c === ','){ row.push(cell); cell = ''; }
      else if(c === '\n' || c === '\r'){   // a Windows "\r\n" leaves an empty row, skipped below
        row.push(cell); cell = '';
        if(row.some(function(x){ return x.trim() !== ''; })) rows.push(row);
        row = [];
      } else cell += c;
    }
    row.push(cell);
    if(row.some(function(x){ return x.trim() !== ''; })) rows.push(row);
    return rows;
  }

  /* -> { invoice: { supplier, number, date, pages, net, gst, total } | null, lines: [...], prices: [...], problems: [...] }
     Words are kept exactly as printed; numbers parsed; a number that can't be read is null with unreadable: true. */
  function readCSV(text){
    var rows = csvRows(text), out = { invoice: null, lines: [], prices: [], problems: [] };
    if(rows.length && rows[0][0].trim().toLowerCase() === 'row') rows.shift();
    var contact = false;
    rows.forEach(function(r, i){
      var o = {}; COLS.forEach(function(k, j){ o[k] = (r[j] == null ? '' : String(r[j])).trim(); });
      ['description', 'note', 'supplier'].forEach(function(k){ if(hasContact(o[k])){ o[k] = ''; contact = true; } });
      var kind = o.row.toLowerCase(), bad = [];
      function n(k){ var v = num(o[k]); if(v !== v){ bad.push(k); return null; } return v; }
      if(kind === 'invoice'){
        if(out.invoice){ out.problems.push('Row ' + (i + 1) + ': a second totals row.'); return; }
        out.invoice = { supplier: o.supplier, number: o.invoice_no, date: o.date, pages: n('page'), net: n('net_ex_gst'), gst: n('gst'), total: n('total') };
      } else if(kind === 'line'){
        var l = { supplier: o.supplier, number: o.invoice_no, date: o.date, page: n('page'), description: o.description, unit: o.unit,
          qtyPrinted: n('qty_printed'), price: n('unit_price_ex_gst'), net: n('net_ex_gst'), gst: n('gst'), total: n('total'), note: o.note };
        l.unreadable = bad.length > 0 || /unreadable/i.test(o.note);
        out.lines.push(l);
      } else if(kind === 'price'){
        out.prices.push({ supplier: o.supplier, date: o.date, description: o.description, unit: o.unit, price: n('unit_price_ex_gst'), note: o.note });
      } else { out.problems.push('Row ' + (i + 1) + ': "' + o.row.slice(0, 20) + '" isn\'t invoice, line or price.'); return; }
      if(bad.length) out.problems.push('Row ' + (i + 1) + ': can\'t read ' + bad.join(', ') + '.');
      if(o.date && day(o.date) !== day(o.date)) out.problems.push('Row ' + (i + 1) + ': the date isn\'t YYYY-MM-DD.');
    });
    var keys = {};
    out.lines.forEach(function(l){ keys[(l.supplier + '|' + l.number).toLowerCase()] = 1; });
    if(out.invoice) keys[(out.invoice.supplier + '|' + out.invoice.number).toLowerCase()] = 1;
    if(Object.keys(keys).length > 1) out.problems.push('The rows are from more than one invoice.');
    if(contact) out.problems.push('A phone number or email was left out (never kept).');
    return out;
  }

  /* ---------- the checks (plan §6.1–6.3) ---------- */
  /* One line: the quantity (printed, or net ÷ price when it comes out clean: up to 3 decimals that,
     times the price and rounded to the cent, give the net; 16.06 kg × 12.90 = 207.174 -> 207.17),
     net + GST = total, GST 0 or 10%. -> { qty, qtyFrom, weighed, ok, flags, fix } */
  function checkLine(l){
    var flags = [], r = { qty: null, qtyFrom: '', weighed: false, ok: false, flags: flags, fix: null };
    var price = l.price, net = l.net, gst = l.gst, total = l.total;
    // v3.11.52 (his invoices of 30 Oct): a reader that lost its place pairing names with numbers says so, line by line
    if(l.nameDoubt) flags.push('This name may be on the wrong line: check it against the paper.');
    if(l.unreadable) flags.push('A number couldn\'t be read: check the invoice.');
    if(price == null || net == null || total == null){ flags.push('A number is missing.'); return r; }
    if(gst == null){ var g = (cents(total) - cents(net)) / 100; if(cents(g) === 0 || cents(g) === Math.round(cents(net) / 10)) gst = g; }
    var clean = false, q;
    if(l.qtyPrinted != null){
      q = l.qtyPrinted; clean = cents(q * price) === cents(net); r.qtyFrom = 'printed';
      if(!clean) flags.push('The quantity × the price (' + money(cents(q * price)) + ') isn\'t the net (' + money(cents(net)) + ').');
    } else if(price > 0){
      q = round(net / price, 3); clean = q > 0 && cents(price * q) === cents(net); r.qtyFrom = 'worked out';
      if(!clean) flags.push('The net ÷ the price doesn\'t give a clean quantity (' + (net / price).toFixed(4) + '): check both.');
    } else flags.push('The price is 0.');
    if(clean){ r.qty = q; r.weighed = Math.round(q) !== q; }
    if(gst != null && cents(net) + cents(gst) !== cents(total)){
      if(clean){ r.fix = { total: (cents(net) + cents(gst)) / 100 }; flags.push('The total ' + money(cents(total)) + ' doesn\'t add up: ' + money(cents(net) + cents(gst)) + '?'); }
      else flags.push('Net + GST isn\'t the total.');
    }
    if(gst != null && cents(gst) !== 0 && Math.abs(cents(gst) - Math.round(cents(net) / 10)) > 1) flags.push('The GST isn\'t 0 or 10% of the net.');
    if(gst == null) flags.push('The GST is missing.');
    r.ok = !flags.length;
    return r;
  }

  /* The whole invoice: every line checked; the lines add up to the printed totals; no page missing.
     -> { lines: [{ line, check }], sums, printed, adds: { net, gst, total }, addsWithFixes, pagesSeen, flags, ok } */
  function checkInvoice(inv){
    inv = inv || {};
    var lines = (inv.lines || []).map(function(l){ return { line: l, check: checkLine(l) }; });
    var flags = [], s = { net: 0, gst: 0, total: 0 }, sf = { total: 0 };
    lines.forEach(function(x){
      s.net += cents(x.line.net || 0); s.gst += cents(x.line.gst || 0); s.total += cents(x.line.total || 0);
      sf.total += cents(x.check.fix ? x.check.fix.total : (x.line.total || 0));
    });
    var p = inv.invoice, adds = { net: null, gst: null, total: null }, withFixes = null;
    var seen = {}; lines.forEach(function(x){ if(x.line.page != null) seen[x.line.page] = 1; });
    var pages = Object.keys(seen).map(Number).sort(function(a, b){ return a - b; });
    if(!p) flags.push('No totals row: is the last page missing?');
    else {
      if(p.net != null) adds.net = s.net === cents(p.net);
      if(p.gst != null) adds.gst = s.gst === cents(p.gst);
      if(p.total != null) adds.total = s.total === cents(p.total);
      if(p.total == null) flags.push('The invoice\'s printed total is missing.');
      else if(!adds.total){
        withFixes = sf.total === cents(p.total);
        flags.push(withFixes ? 'The lines add up to the printed total once the suggested fix is made.'
          : 'The lines come to ' + money(s.total) + ', the invoice says ' + money(cents(p.total)) + ': ' + money(Math.abs(cents(p.total) - s.total)) + (cents(p.total) > s.total ? ' missing' : ' too much') + '.');
      }
      if(adds.gst === false) flags.push('The lines\' GST comes to ' + money(s.gst) + ', the invoice says ' + money(cents(p.gst)) + '.');
      if(p.pages){ for(var n = 1; n <= p.pages; n++) if(!seen[n]) flags.push('Page ' + n + ' has no lines: is it missing?'); }
    }
    if(!lines.length) flags.push('No lines.');
    var bad = lines.filter(function(x){ return !x.check.ok; }).length;
    if(bad) flags.push(bad + ' line' + (bad === 1 ? '' : 's') + ' to check.');
    return { lines: lines, sums: { net: s.net / 100, gst: s.gst / 100, total: s.total / 100 }, printed: p, adds: adds, addsWithFixes: withFixes,
      pagesSeen: pages, flags: flags, ok: !!p && adds.total === true && !bad && lines.length > 0 };
  }

  /* ---------- packs (plan §3) ---------- */
  var UNIT = { kg: ['kg', 1], kgs: ['kg', 1], g: ['kg', 0.001], gr: ['kg', 0.001], gm: ['kg', 0.001], gms: ['kg', 0.001], grams: ['kg', 0.001],
    l: ['L', 1], lt: ['L', 1], ltr: ['L', 1], litre: ['L', 1], litres: ['L', 1], ml: ['L', 0.001] };
  var U = '(kgs?|gms?|grams|gr|g|ltr|lt|litres?|ml|l)';
  /* "12KG" -> 12 kg; "2LT" -> 2 L; "500GR X 12" -> 6 kg; "2x6kg" -> 12 kg; "4.2KG TIN" -> 4.2 kg; none -> null */
  function readPack(desc){
    var s = ' ' + String(desc || '').toLowerCase().replace(/×/g, 'x') + ' ', m, amt, u, n = 1;
    if((m = new RegExp('(\\d+(?:\\.\\d+)?)\\s*x\\s*(\\d+(?:\\.\\d+)?)\\s*' + U + '(?![a-z])').exec(s))){ n = +m[1]; amt = +m[2]; u = m[3]; }
    else if((m = new RegExp('(\\d+(?:\\.\\d+)?)\\s*' + U + '\\s*x\\s*(\\d+)(?![\\d.])').exec(s))){ amt = +m[1]; u = m[2]; n = +m[3]; }
    else if((m = new RegExp('(\\d+(?:\\.\\d+)?)\\s*' + U + '(?![a-z])').exec(s))){ amt = +m[1]; u = m[2]; }
    else return null;
    var k = UNIT[u]; if(!k || !(amt > 0) || !(n > 0)) return null;
    return { amount: round(amt * k[1] * n, 4), unit: k[0] };
  }
  /* $ per kg / L / each: a weighed line's price is already per kg; else the pack's price ÷ its amount */
  function perBase(price, pack, billing){
    if(price == null) return null;
    if(billing === 'weight') return round(price, 4);
    if(!pack || !(pack.amount > 0)) return null;
    return round(price / pack.amount, 4);
  }

  /* ---------- matches (plan §3, §7: matched once per printed name, per supplier) ---------- */
  function nameKey(s){ return String(s || '').toUpperCase().replace(/\s+/g, ' ').replace(/[\s.,;:]+$/, '').trim(); }
  /* v3.11.31: a scan can read a name a little differently each time ("OLVES" for "OLIVES"), so with no exact match,
     the remembered name most like it counts: letters at least 85% the same, the numbers in it identical (so "MOZZA 2KG"
     never takes "MOZZA 12KG"'s match), and clearly the closest (5 points ahead of the next). Marked fuzzy. */
  function lev(a, b){
    var prev = [], cur, i, j;
    for(j = 0; j <= b.length; j++) prev.push(j);
    for(i = 1; i <= a.length; i++){ cur = [i]; for(j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))); prev = cur; }
    return prev[b.length];
  }
  function scanKey(s){ return nameKey(s).replace(/\b[IL](?=\s?(KG|G|GR|L|LT|ML)\b)/g, '1').replace(/(\d)O|O(\d)/g, function(x, p, q){ return p ? p + '0' : '0' + q; }).replace(/[^A-Z0-9. ]+/g, ' ').replace(/\s+/g, ' ').trim(); }
  function numbersIn(s){ return (scanKey(s).match(/\d+(?:\.\d+)?/g) || []).join(' '); }
  function findMatch(matches, supplier, description){
    var sk = nameKey(supplier), dk = nameKey(description), hit = null;
    (matches || []).forEach(function(m){ if(!hit && nameKey(m.supplier) === sk && nameKey(m.key || m.description) === dk) hit = m; });
    if(hit) return hit;
    var d = scanKey(description), dn = numbersIn(description), best = null, bs = 0, second = 0;
    (matches || []).forEach(function(m){
      if(nameKey(m.supplier) !== sk || numbersIn(m.key || m.description) !== dn) return;
      var k = scanKey(m.key || m.description), sim = d || k ? 1 - lev(d, k) / Math.max(d.length, k.length) : 0;
      if(sim > bs){ second = bs; bs = sim; best = m; } else if(sim > second) second = sim;
    });
    return best && bs >= 0.85 && bs - second >= 0.05 ? Object.assign({}, best, { fuzzy: true }) : null;
  }
  var SKIP = { the: 1, and: 1, with: 1, for: 1, ctn: 1, pkt: 1, each: 1, tin: 1, bag: 1, box: 1, full: 1, premium: 1, fresh: 1 };
  function words(s){
    return String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(function(w){ return w.length >= 3 && !SKIP[w] && !UNIT[w]; });
  }
  function close(a, b){ var n = Math.min(a.length, b.length, 5); return n >= 4 ? a.slice(0, n) === b.slice(0, n) : a === b; }
  /* the products most like a printed name, for "match this once": shared words (or the same first 4-5 letters: MOZZA ~ Mozzarella) */
  function suggest(description, products, n){
    var dw = words(description);
    return (products || []).map(function(p){
      var pw = words(p.name), hits = pw.filter(function(w){ return dw.some(function(d){ return close(d, w); }); }).length;
      return { id: p.id, name: p.name, score: pw.length ? hits / pw.length + hits * 0.01 : 0 };
    }).filter(function(x){ return x.score > 0; }).sort(function(a, b){ return b.score - a.score; }).slice(0, n || 3);
  }

  /* ---------- prices (plan §3, §6.4) ---------- */
  /* a kept line -> a price record: price per pack ex GST and $ per base unit, with its date and source */
  /* v3.11.41 (his ask, 24 Oct): with the name the supplier printed ("ABC MOZZARELLA ITALY"), shown in the item's price
     history under his own name for it; his order list and messages never change */
  function priceRecord(supplier, match, line, date, source){
    var weighed = match && match.billing === 'weight';
    return { supplier: supplier, productId: match ? match.productId : '', pack: match ? match.pack || null : null, billing: weighed ? 'weight' : 'pack',
      price: line.price, perBase: perBase(line.price, match && match.pack, weighed ? 'weight' : 'pack'), date: date || '', source: source || '',
      printed: String(line.description || '').trim() };
  }
  /* against the last price for the same product from the same supplier: up / down / same, $ and %, how long ago.
     opts.highlight: the % from which a change stands out (his call; a start: 3) */
  function priceChange(history, rec, opts){
    opts = opts || {};
    var hi = opts.highlight == null ? 3 : opts.highlight, t = day(rec.date), last = null;
    (history || []).forEach(function(h){
      if(h.supplier !== rec.supplier || h.productId !== rec.productId || h === rec || h.once) return;   // against the current price, not a one-off
      var ht = day(h.date); if(t === t && ht === ht && ht >= t) return;
      if(!last || (day(h.date) || 0) > (day(last.date) || 0)) last = h;
    });
    if(!last) return { last: null, dir: 'new' };
    var a = last.perBase != null && rec.perBase != null ? [last.perBase, rec.perBase] : [last.price, rec.price];
    var diff = round(a[1] - a[0], 4), pct = a[0] ? round((a[1] - a[0]) / a[0] * 100, 1) : null;
    return { last: last, dir: diff > 0 ? 'up' : diff < 0 ? 'down' : 'same', diff: diff, pct: pct, by: last.perBase != null && rec.perBase != null ? 'base' : 'pack',
      days: t === t && day(last.date) === day(last.date) ? Math.round((t - day(last.date)) / DAY) : null, highlight: pct != null && Math.abs(pct) >= hi };
  }

  /* v3.11.30 (his picks, 23 Oct): a changed price asks "Approve once" (kept in the history, once: true,
     not the current price) or "Update price" (the current price); a first price is current.
     The current price: the newest record for the product from that supplier that isn't a one-off. */
  function newer(a, b){ var da = day(a.date) || 0, db = day(b.date) || 0; return da !== db ? da > db : (a.at || 0) > (b.at || 0); }
  function currentPrice(history, supplier, productId){
    var cur = null;
    (history || []).forEach(function(h){ if(h.supplier === supplier && h.productId === productId && !h.once && (!cur || newer(h, cur))) cur = h; });
    return cur;
  }
  /* v3.11.48 (his pick A, 24 Oct: a floating header on a supplier's order screen, "About $X · N items on this order · N not
     priced yet"): what the order comes to at this supplier's current kept prices (before GST). Only what can be priced in
     the same unit is added: packs × a pack price; kg (or L) × a per-kg price; packs × a per-kg price × the pack's size;
     kg ÷ the pack's size × a pack price. Anything else is "not priced yet", never guessed.
     o = { items: [{ productId, qty, unit }], prices, supplierId } -> { total, items: n on the order, priced: n, unpriced: n, lines: [{ productId, cost, why }] } */
  function cartTotal(o){
    o = o || {};
    var out = { total: 0, items: 0, priced: 0, unpriced: 0, lines: [] }, sum = 0;
    (o.items || []).forEach(function(it){
      if(!(Number(it.qty) > 0)) return;
      out.items++;
      // Y (21 Nov): o.priceOf(supplier, productId), when given, is the current price looked up once for a whole history
      var rec = o.priceOf ? o.priceOf(o.supplierId, it.productId) : currentPrice(o.prices, o.supplierId, it.productId), measure = MEASURE[String(it.unit || '').toLowerCase()], cost = null, why = '';
      var pk = rec && rec.pack && rec.pack.amount > 0 ? rec.pack : null;
      /* v3.11.63: need = what he could type to price it, for the "Not priced yet" screen: 'price' (none kept), 'box' (how
         many kg in the box he orders by: setBoxSize), 'pack' (how many kg in the supplier's pack: setPack), '' (none) */
      var need = '';
      if(!rec || !(rec.price > 0)){ why = 'no price kept'; need = 'price'; }
      else if(rec.billing === 'weight'){
        if(measure) cost = it.qty * rec.price;
        else if(pk) cost = it.qty * pk.amount * rec.price;
        else { why = 'priced per kg, ordered by the ' + (it.unit || 'each') + ': its size isn\'t known'; need = 'box'; }
      } else {
        if(!measure) cost = it.qty * rec.price;
        else if(pk && pk.unit === measure) cost = it.qty / pk.amount * rec.price;
        else { why = 'priced per pack, ordered by the ' + measure + ': the pack\'s size isn\'t known'; need = pk ? '' : 'pack'; }
      }
      if(cost != null){ out.priced++; sum += cents(cost); } else out.unpriced++;
      out.lines.push({ productId: it.productId, cost: cost == null ? null : cents(cost) / 100, why: why, need: need });
    });
    out.total = sum / 100;
    return out;
  }
  /* a product's last n deliveries (default 5), newest first, each with its change against the delivery before it
     from the same supplier: { rec, dir: 'up'|'down'|'same'|'first', pct } */
  function historyOf(history, productId, n){
    var all = (history || []).filter(function(h){ return h.productId === productId; }).sort(function(a, b){ return newer(a, b) ? -1 : newer(b, a) ? 1 : 0; });
    return all.slice(0, n || 5).map(function(h, i){
      var prev = all.slice(i + 1).filter(function(x){ return x.supplier === h.supplier; })[0];
      if(!prev) return { rec: h, dir: 'first', pct: null };
      var a = prev.perBase != null && h.perBase != null ? [prev.perBase, h.perBase] : [prev.price, h.price];
      var pct = a[0] ? round((a[1] - a[0]) / a[0] * 100, 1) : null;
      return { rec: h, dir: a[1] > a[0] ? 'up' : a[1] < a[0] ? 'down' : 'same', pct: pct };
    });
  }

  /* ---------- ordered vs invoiced (plan §6.5) ---------- */
  var MEASURE = { kg: 'kg', kgs: 'kg', l: 'L', lt: 'L', ltr: 'L', litre: 'L', litres: 'L' };
  /* The Pass's sent orders to this supplier for the 3 days up to the invoice date (by the day the ticket
     asked for), product by product, against the invoice's matched lines, in kg/L or packs.
     o = { orders, supplierId, date, lines: [{ line, check, match }], products, groupOf(productId) }
     -> [{ kind: 'same'|'more'|'less'|'not invoiced'|'extra'|'different product'|'not matched'|'can\'t compare', … }] */
  /* v3.11.47: what The Pass sent this supplier in those 3 days, product by product -> { from, to (dates), sent (orders), items: { id: qty } } */
  function sentOrders(o){
    var t = day(o.date), from = t - 3 * DAY, items = {}, sent = 0;
    (o.orders || []).forEach(function(e){
      var d = day(e.for) === day(e.for) ? day(e.for) : day(e.day);
      if(e.sup !== o.supplierId || !(d >= from && d <= t)) return;
      sent++;
      Object.keys(e.items || {}).forEach(function(id){ items[id] = round((items[id] || 0) + Number(e.items[id] || 0), 3); });
    });
    var key = function(ms){ return ms === ms ? new Date(ms).toISOString().slice(0, 10) : ''; };
    return { from: key(from), to: key(t), sent: sent, items: items };
  }
  function orderedVsInvoiced(o){
    var ordered = sentOrders(o).items, out = [];
    var prod = {}; (o.products || []).forEach(function(p){ prod[p.id] = p; });
    var group = typeof o.groupOf === 'function' ? o.groupOf : function(){ return ''; };
    var got = {}, onIt = {};   // v3.11.47: onIt: on the invoice even when it can't be compared (never "not on the invoice")
    var cant = function(id, why){ var r = { kind: 'can\'t compare', productId: id, why: why }; if(ordered[id] != null){ r.ordered = ordered[id]; r.unit = (prod[id] || {}).unit || ''; } out.push(r); };
    (o.lines || []).forEach(function(x){
      var m = x.match, q = x.check && x.check.qty;
      if(!m){ out.push({ kind: 'not matched', description: x.line.description }); return; }
      onIt[m.productId] = 1;
      var p = prod[m.productId] || {}, measure = MEASURE[String(p.unit || '').toLowerCase()], amount = null, unit = '';
      if(q == null){ cant(m.productId, 'its quantity didn\'t check out'); return; }
      if(measure){
        if(m.billing === 'weight'){ amount = q; unit = measure; }
        else if(m.pack && m.pack.unit === measure){ amount = round(q * m.pack.amount, 3); unit = measure; }
      } else if(m.billing !== 'weight'){ amount = q; unit = p.unit || 'each'; }
      if(amount == null){ cant(m.productId, measure ? 'its pack size isn\'t known' : 'billed by weight, ordered by the ' + (p.unit || 'each')); return; }
      var g = got[m.productId] || (got[m.productId] = { amount: 0, unit: unit, pack: m.pack || null });
      g.amount = round(g.amount + amount, 3);
    });
    var used = {};   // an ordered product already paired with a different one sent instead
    Object.keys(got).forEach(function(id){
      var g = got[id], want = ordered[id];
      if(want == null){
        var same = Object.keys(ordered).filter(function(oid){ return !got[oid] && !used[oid] && !onIt[oid] && group(oid) && group(oid) === group(id); })[0];
        if(same){ out.push({ kind: 'different product', productId: id, instead: same, ordered: ordered[same], invoiced: g.amount, unit: g.unit }); used[same] = 1; }
        else out.push({ kind: 'extra', productId: id, invoiced: g.amount, unit: g.unit });
        return;
      }
      var kind = cents(g.amount) === cents(want) ? 'same' : g.amount > want ? 'more' : 'less';
      var r = { kind: kind, productId: id, ordered: want, invoiced: g.amount, unit: g.unit };
      if(kind !== 'same' && g.pack && g.unit === g.pack.unit && Math.abs(want / g.pack.amount - Math.round(want / g.pack.amount)) > 1e-6) r.packNote = 'comes as ' + g.pack.amount + ' ' + g.pack.unit;
      out.push(r);
    });
    Object.keys(ordered).forEach(function(id){
      if(got[id] || used[id] || onIt[id]) return;
      out.push({ kind: 'not invoiced', productId: id, ordered: ordered[id], unit: (prod[id] || {}).unit || '' });
    });
    return out;
  }

  /* ---------- a line fixed by hand (v3.11.47, his pick of 30 Oct: "tap the numbers") ---------- */
  /* His fix, typed as printed on the paper: the quantity, the price and the total (v = { qty, price, total }: numbers, or
     null for a box left empty). The GST follows: a tenth of the total on a line that had GST, else as read; the net is the
     total less the GST. The line as read is kept once (read), for Undo and "read as". v3.11.52: numbers typed from the
     paper settle a name that may have been on the wrong line (nameDoubt), as he's looked; Undo brings the doubt back. */
  function editLine(l, v){
    var read = l.read || Object.assign({ qtyPrinted: l.qtyPrinted == null ? null : l.qtyPrinted, price: l.price, net: l.net, gst: l.gst, total: l.total, fixed: !!l.fixed, unreadable: !!l.unreadable }, l.nameDoubt ? { nameDoubt: true } : {});
    var taxed = read.gst != null && cents(read.gst) !== 0, gst = v.total != null && taxed ? round(v.total / 11, 2) : read.gst;
    var out = Object.assign({}, l, { read: read, qtyPrinted: v.qty, price: v.price, total: v.total, gst: gst, fixed: true, nameDoubt: false,
      net: v.total == null ? null : gst != null ? round(v.total - gst, 2) : v.total });
    out.unreadable = out.price == null || out.net == null || out.total == null;
    return out;
  }
  /* Undo: the line as read */
  function undoEdit(l){
    if(!l.read) return l;
    var r = l.read, out = Object.assign({}, l, { qtyPrinted: r.qtyPrinted, price: r.price, net: r.net, gst: r.gst, total: r.total, fixed: r.fixed, unreadable: r.unreadable });
    delete out.read;
    if(r.nameDoubt) out.nameDoubt = true; else delete out.nameDoubt;   // v3.11.52: the doubt as read
    return out;
  }

  /* ---------- received (plan §6.6): lines he unticks at bring-in -> credits to chase ---------- */
  function credits(checked, received){
    var list = [], c = 0;
    (checked || []).forEach(function(x, i){
      if(received && received[i] === false){ var tot = x.check && x.check.fix ? x.check.fix.total : x.line.total; list.push({ index: i, description: x.line.description, total: tot }); c += cents(tot || 0); }
    });
    return { lines: list, total: c / 100 };
  }

  /* ---------- suppliers compared (plan §6.7) ---------- */
  /* per item group, the latest price from each supplier in $ per base unit, with its date and source,
     "may be out of date" past 60 days or undated; savings on given quantities only between "same product".
     o = { prices, today, groupOf(productId), grade(productIdA, productIdB) -> 'same product'|'same item, different'|'not comparable', quantities: { group: base amount } } */
  function compareSuppliers(o){
    var t = day(o.today), groups = {};
    (o.prices || []).forEach(function(p){
      var g = typeof o.groupOf === 'function' ? o.groupOf(p.productId) : '';
      if(!g || p.perBase == null) return;
      var k = groups[g] || (groups[g] = {}), cur = k[p.supplier];
      if(!cur || (day(p.date) || 0) > (day(cur.date) || 0)) k[p.supplier] = p;
    });
    return Object.keys(groups).sort().map(function(g){
      var rows = Object.keys(groups[g]).map(function(s){
        var p = groups[g][s], age = day(p.date) === day(p.date) && t === t ? Math.round((t - day(p.date)) / DAY) : null;
        return { supplier: s, productId: p.productId, perBase: p.perBase, unit: p.pack ? p.pack.unit : (p.billing === 'weight' ? 'kg' : 'each'), date: p.date, source: p.source,
          stale: age == null || age > 60, age: age };
      }).sort(function(a, b){ return a.perBase - b.perBase; });
      var res = { group: g, rows: rows, cheapest: rows.length ? rows[0].supplier : '', grade: '', saving: null };
      if(rows.length >= 2){
        res.grade = typeof o.grade === 'function' ? o.grade(rows[0].productId, rows[1].productId) || 'not comparable' : 'not comparable';
        var qty = o.quantities && o.quantities[g];
        if(res.grade === 'same product' && qty > 0) res.saving = round((rows[1].perBase - rows[0].perBase) * qty, 2);
      }
      return res;
    });
  }

  /* ---------- price lists (v3.11.32, 24 Oct: his price sheet; invoice-plan.md §11) ----------
     His sheet's layout: one row per price (an invoice line, an order sheet's price, an app listing), its columns found
     by their names in the first row: supplier, source, date ("undated" or empty: no date, so the oldest), item,
     billed_unit, unit_price_ex_gst (ex GST), qty_billed, net_total_ex_gst, gst (empty = unknown, never 0),
     pack_size_kg_or_l (empty = unknown), price_per_kg_or_l, supplier_code, notes; and, on a sheet Claude has checked
     with him: pass_supplier (his supplier's name, or "prices only" for one not in The Pass), pass_item (his item's
     name, or a new item's), new_under (the supplier a new item goes to) and like (same / similar / different /
     not comparable / check). A weighed price (billed per kg) is per kg; any other is per pack. */
  var LIST_COLS = { supplier: 1, source: 1, date: 1, item: 1, billed_unit: 1, unit_price_ex_gst: 1, qty_billed: 1, net_total_ex_gst: 1, gst: 1,
    pack_size_kg_or_l: 1, price_per_kg_or_l: 1, supplier_code: 1, notes: 1, pass_supplier: 1, pass_item: 1, new_under: 1, like: 1 };
  var LIKES = { same: 'same', similar: 'similar', different: 'different', 'not comparable': 'not comparable', check: 'check' };
  /* names compared loosely: "Michaels Fresh" = "Michael's Fresh", "Dick Stone" = "Dick stone" */
  function looseKey(s){ return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }
  /* -> { ok, why, rows: [{ n (the sheet's line), supplier, source, date, item, unit, price, qty, net, gst, pack, weighed, perBase,
     code, note, passSupplier, passItem, newUnder, like }], problems } */
  function readPriceList(text){
    var rows = csvRows(text), out = { ok: false, why: '', rows: [], problems: [] };
    if(!rows.length){ out.why = 'Nothing pasted.'; return out; }
    var at = {};
    rows[0].forEach(function(h, j){ h = String(h).trim().toLowerCase(); if(LIST_COLS[h] && at[h] == null) at[h] = j; });
    if(at.supplier == null || at.item == null || at.unit_price_ex_gst == null){
      out.why = 'This isn’t a price list in the sheet’s layout (its first row names the columns: supplier, item, unit_price_ex_gst …).';
      return out;
    }
    var contact = false;
    rows.slice(1).forEach(function(r, i){
      var n = i + 2, bad = [];
      function g(k){ return at[k] == null || r[at[k]] == null ? '' : String(r[at[k]]).trim(); }
      function v(k){ var x = num(g(k)); if(x !== x){ bad.push(k); return null; } return x; }
      var o = { n: n, supplier: g('supplier'), source: g('source'), item: g('item'), note: g('notes'), code: g('supplier_code') };
      ['supplier', 'source', 'item', 'note'].forEach(function(k){ if(hasContact(o[k])){ o[k] = ''; contact = true; } });
      if(!o.supplier || !o.item){ out.problems.push('Line ' + n + ': no supplier or item, left out.'); return; }
      var d = g('date').replace(/[ T]00:00(:00)?$/, '');
      if(/^undated$/i.test(d)) d = '';
      if(d && day(d) !== day(d)){ out.problems.push('Line ' + n + ' (' + o.item + '): the date isn’t YYYY-MM-DD, left out.'); return; }
      o.date = d;
      o.unit = g('billed_unit');
      o.price = v('unit_price_ex_gst'); o.qty = v('qty_billed'); o.net = v('net_total_ex_gst'); o.gst = v('gst');
      var size = v('pack_size_kg_or_l'), per = v('price_per_kg_or_l');
      if(o.price == null){ out.problems.push('Line ' + n + ' (' + o.item + '): no price, left out.'); return; }
      if(bad.length) out.problems.push('Line ' + n + ' (' + o.item + '): can’t read ' + bad.join(', ') + '.');
      o.weighed = o.unit.toLowerCase() === 'kg';
      var read = readPack(o.item);
      o.pack = !o.weighed && size > 0 ? { amount: round(size, 4), unit: read ? read.unit : 'kg' } : null;
      o.perBase = perBase(o.price, o.pack, o.weighed ? 'weight' : 'pack');
      if(per != null && o.perBase != null && Math.abs(per - o.perBase) > Math.max(0.01, o.perBase * 0.005))
        out.problems.push('Line ' + n + ' (' + o.item + '): the sheet says ' + money(cents(per)) + ' a kg or L, but the price ÷ the pack is ' + money(cents(o.perBase)) + '. Using ' + money(cents(o.perBase)) + '.');
      o.passSupplier = g('pass_supplier'); o.passItem = g('pass_item'); o.newUnder = g('new_under');
      o.like = LIKES[g('like').toLowerCase()] || '';
      out.rows.push(o);
    });
    if(contact) out.problems.push('A phone number or email was left out (never kept).');
    out.ok = out.rows.length > 0;
    if(!out.ok) out.why = 'No prices found under the first row.';
    return out;
  }
  /* a price-list row -> a price record (the same shape as an invoice's, with the sheet's note, code and GST; via 'list') */
  function listRecord(row, supplierId, productId){
    return { supplier: supplierId, productId: productId, pack: row.pack || null, billing: row.weighed ? 'weight' : 'pack', price: row.price, perBase: row.perBase,
      date: row.date || '', source: row.source || 'price list', note: row.note || '', code: row.code || '', gst: row.gst == null ? null : row.gst, via: 'list',
      printed: String(row.item || '').trim() };   // v3.11.41: the sheet's own name for it
  }
  /* the same price kept before (an invoice scanned and the sheet's copy of it): same supplier, product, date and price */
  function samePrice(a, b){
    return !!a && !!b && a.supplier === b.supplier && a.productId === b.productId && (a.date || '') === (b.date || '') && cents(a.price) === cents(b.price);
  }

  /* v3.11.33 (his ask, 24 Oct): a pack size he types for one supplier's item whose pack wasn't known. That supplier's
     price records for the item (priced per pack, no pack yet) gain it and their $ per kg, L or each; so do its matches,
     so later invoices from that supplier work it out too. A weighed price, one with a pack already, another supplier's
     and another item's are left as they are. -> { prices, matches, changed } (new arrays; changed = price records) */
  function setPack(prices, matches, supplier, productId, pack){
    var changed = 0, ok = !!pack && pack.amount > 0 && /^(kg|L|each)$/.test(pack.unit), p = ok ? { amount: round(pack.amount, 4), unit: pack.unit } : null;
    function open(x){ return ok && x && x.supplier === supplier && x.productId === productId && x.billing !== 'weight' && !x.skip && !(x.pack && x.pack.amount > 0); }
    return {
      prices: (prices || []).map(function(r){ if(!open(r)) return r; changed++; return Object.assign({}, r, { pack: { amount: p.amount, unit: p.unit }, perBase: perBase(r.price, p, 'pack') }); }),
      matches: (matches || []).map(function(m){ return open(m) ? Object.assign({}, m, { pack: { amount: p.amount, unit: p.unit } }) : m; }),
      changed: changed   // counted while the prices above were mapped (properties are worked out in order)
    };
  }

  /* v3.11.37 (his pick, 24 Oct: "price + cheaper elsewhere"): one item's current price at each supplier, cheapest per
     kg, L or each first; a price with no pack size (its $ per kg not known) after them. Each row: { supplier, rec,
     perBase, unit ('kg'|'L'|'each'|''), date, age (days, null if undated), stale (undated, or past 60 days) }. */
  function suppliersFor(prices, productId, today){
    var t = day(today), seen = {}, rows = [];
    (prices || []).forEach(function(r){ if(r && r.productId === productId) seen[r.supplier] = 1; });
    Object.keys(seen).forEach(function(s){
      var mine = prices.filter(function(r){ return r && r.supplier === s; });
      var cur = currentPrice(mine, s, productId) || historyOf(mine, productId, 1)[0].rec;
      var age = t === t && day(cur.date) === day(cur.date) ? Math.round((t - day(cur.date)) / DAY) : null;
      rows.push({ supplier: s, rec: cur, perBase: cur.perBase != null ? cur.perBase : null, unit: cur.billing === 'weight' ? 'kg' : cur.pack ? cur.pack.unit : '',
        date: cur.date || '', age: age, stale: age == null || age > 60 });
    });
    return rows.sort(function(a, b){
      if((a.perBase == null) !== (b.perBase == null)) return a.perBase == null ? 1 : -1;
      if(a.unit !== b.unit) return a.unit < b.unit ? -1 : 1;
      return (a.perBase || 0) - (b.perBase || 0);
    });
  }
  /* against one supplier's price for the item: the cheapest other supplier in the same unit, when it's at least 1% less
     -> { mine, row, less } ; when his supplier's $ per kg isn't known (no pack size): { mine, row, unknown: true } with
     the cheapest known one, never called cheaper; else null */
  function cheaperElsewhere(rows, supplier){
    var mine = null;
    (rows || []).forEach(function(r){ if(r.supplier === supplier) mine = r; });
    if(!mine) return null;
    var others = rows.filter(function(r){ return r !== mine && r.perBase != null; });
    if(mine.perBase == null) return others.length ? { mine: mine, row: others[0], unknown: true } : null;
    var best = null;
    others.forEach(function(r){ if(r.unit === mine.unit && r.perBase < mine.perBase * 0.99 && (!best || r.perBase < best.perBase)) best = r; });
    return best ? { mine: mine, row: best, less: round(mine.perBase - best.perBase, 4) } : null;
  }

  /* v3.11.35 (his ask, 24 Oct: a price pasted wrong, "soon enough it will be editable"): a kept price changed by hand.
     c = { price, billing: 'pack'|'weight', pack: { amount, unit } | null (empty = not known), date: 'YYYY-MM-DD' or '' (undated),
     note }. -> { ok, rec } (a new record: $ per kg/L/each worked out again; its supplier, item, source, invoice, once and
     time kept; marked edited) | { ok: false, why }. A phone number or email is never kept in a note. */
  function editPrice(rec, c){
    c = c || {};
    var price = typeof c.price === 'number' ? c.price : num(c.price);
    if(!(price > 0)) return { ok: false, why: 'Type the price' };
    var date = String(c.date == null ? '' : c.date).trim();
    if(date && day(date) !== day(date)) return { ok: false, why: 'That date isn’t a date' };
    var note = String(c.note == null ? '' : c.note).trim().slice(0, 200);
    if(note && hasContact(note)) return { ok: false, why: 'A phone number or email can’t be kept in a note' };
    var weighed = c.billing === 'weight', pack = null, a = c.pack ? c.pack.amount : null;
    if(!weighed && a != null && String(a).trim() !== ''){
      a = typeof a === 'number' ? a : num(a);
      if(!(a > 0) || !/^(kg|L|each)$/.test(c.pack.unit)) return { ok: false, why: 'That pack size isn’t a size' };
      pack = { amount: round(a, 4), unit: c.pack.unit };
    }
    return { ok: true, rec: Object.assign({}, rec || {}, { price: round(price, 4), billing: weighed ? 'weight' : 'pack', pack: pack,
      perBase: perBase(price, pack, weighed ? 'weight' : 'pack'), date: date, note: note, edited: true }) };
  }

  /* ---------- v3.11.63: his notes of 1 and 5 Nov (../Pluto/design/pass-notes-mockup.html, his picks of 6 Nov) ---------- */
  /* a price he types (the "Not priced yet" screen, or Edit Product's price): kept as that day's price, "typed by you", and
     so the current one. c = { supplier, productId, price, billing: 'pack'|'weight', pack: { amount, unit } | null, date:
     'YYYY-MM-DD', at } -> { ok, rec } | { ok: false, why } */
  function typedPrice(c){
    c = c || {};
    var price = typeof c.price === 'number' ? c.price : num(c.price);
    if(!(price > 0)) return { ok: false, why: 'Type the price' };
    if(!c.supplier || !c.productId) return { ok: false, why: 'No item to price' };
    var date = String(c.date || '').trim();
    if(day(date) !== day(date)) return { ok: false, why: 'That date isn’t a date' };
    var weighed = c.billing === 'weight', pack = null, a = c.pack ? c.pack.amount : null;
    if(a != null && String(a).trim() !== ''){
      a = typeof a === 'number' ? a : num(a);
      if(!(a > 0) || !/^(kg|L|each)$/.test(c.pack.unit)) return { ok: false, why: 'That size isn’t a size' };
      pack = { amount: round(a, 4), unit: c.pack.unit };
    }
    return { ok: true, rec: { supplier: c.supplier, productId: c.productId, pack: pack, billing: weighed ? 'weight' : 'pack', price: round(price, 4),
      perBase: perBase(price, pack, weighed ? 'weight' : 'pack'), date: date, at: Number(c.at) || 0, source: 'typed by you', via: 'typed', printed: '' } };
  }
  /* how many kg (or L) are in the box he orders by, for an item that supplier prices per kg (its box size wasn't known, so
     the order couldn't be priced). That supplier's per-kg records for the item with no size gain it, and so do its per-kg
     matches, so later invoices carry it too. Per-pack prices are setPack's. -> { prices, matches, changed } */
  function setBoxSize(prices, matches, supplier, productId, size){
    var ok = !!size && size.amount > 0 && /^(kg|L)$/.test(size.unit), p = ok ? { amount: round(size.amount, 4), unit: size.unit } : null, changed = 0;
    function open(x){ return ok && x && x.supplier === supplier && x.productId === productId && x.billing === 'weight' && !x.skip && !(x.pack && x.pack.amount > 0); }
    var out = (prices || []).map(function(r){ if(!open(r)) return r; changed++; return Object.assign({}, r, { pack: { amount: p.amount, unit: p.unit } }); });
    return { prices: out, matches: (matches || []).map(function(m){ return open(m) ? Object.assign({}, m, { pack: { amount: p.amount, unit: p.unit } }) : m; }), changed: changed };
  }
  /* what he's sent this week (his pick A: one line on top of Ordering), each order at its supplier's current kept prices
     before GST, as cartTotal works out an order. o = { orders (the order history), from: 'YYYY-MM-DD' (the week's first
     day, Wednesday), prices, units: { productId: its unit now } } -> { total, orders, items, priced, unpriced }. An item
     no longer in The Pass (no unit) is never guessed: not priced. */
  function weekOrdered(o){
    o = o || {};
    var from = day(o.from), units = o.units || {}, out = { total: 0, orders: 0, items: 0, priced: 0, unpriced: 0 }, sum = 0;
    (o.orders || []).forEach(function(e){
      if(!e || !e.sup || !(day(e.day) >= from)) return;
      out.orders++;
      var known = [], gone = 0;
      Object.keys(e.items || {}).forEach(function(id){
        if(!(Number(e.items[id]) > 0)) return;
        if(Object.prototype.hasOwnProperty.call(units, id)) known.push({ productId: id, qty: Number(e.items[id]), unit: units[id] }); else gone++;
      });
      var r = cartTotal({ items: known, prices: o.prices, supplierId: e.sup });
      out.items += r.items + gone; out.priced += r.priced; out.unpriced += r.unpriced + gone;
      sum += cents(r.total);
    });
    out.total = sum / 100;
    return out;
  }

  /* ---------- v3.11.64: Download pricing (his ask, 6 Nov: "download all the pricing from individual suppliers … if I
     need to submit to management or a competing supplier"; his picks: at the bottom of Prices, tick the suppliers; one:
     text or a spreadsheet, several: a spreadsheet) ----------
     Each ticked supplier's current price for every item it has priced (an item approved only once: that price), by the
     item's name. Prices are always before GST: The Pass doesn't know which items carry GST, so it never adds 10%.
     o = { prices, suppliers: [ids, in order], supName: { id: name }, items: { productId: { name, unit } } (an item not in
     it, a removed one, is left out), today: 'YYYY-MM-DD', dates (default on: the text's only, since Z12), names (default
     on: the supplier's name) }
     -> { rows: [{ sid, pid, supplier, item, soldAs, price, per, date, cell }], text, csv, count }
     Z12 (his ask, 1 Dec 2026, "Sn (row number), Product name, then one column per supplier with that supplier's price";
     his picks the same day; ../Pluto/plans/Z12-price-export-table.md): the spreadsheet is one table. Row 1 "Prices as we
     receive them · <the day>", then Sn, Product name and a column per supplier with a price in the file (his order; its
     name, or "Supplier 1", "Supplier 2" … with the names switch off); one row per product, A to Z; each cell the price with
     what it buys (exportCell); no dates. The text is as v3.11.64. */
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function dayWords(key, year){ var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key || ''); return m ? (+m[3]) + ' ' + MONTHS[+m[2] - 1] + (year ? ' ' + m[1] : '') : ''; }
  function dollars(v){ return '$' + (Math.round(Math.abs(v) * 100 + 1e-6) / 100).toFixed(2); }   // money() counts cents
  function csvCell(v){ var s = String(v == null ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  /* Z12 (his pick "Price with its size"): "$22.90 /kg" (weighed), "$52.00 (5 kg)" (a pack of known size), "$1.20 each",
     "$18.50 /box" (the item's unit); an item ordered by kg or L whose pack size isn't known: "$25.00 /pack", a pack's
     price, never a kg's */
  function exportCell(rec, unit){
    var p = dollars(rec.price), pk = rec.pack && rec.pack.amount > 0 ? rec.pack : null, u = String(unit || 'each');
    if(rec.billing === 'weight') return p + ' /kg';
    if(pk) return p + ' (' + pk.amount + ' ' + pk.unit + ')';
    if(MEASURE[u.toLowerCase()]) return p + ' /pack';
    return u.toLowerCase() === 'each' ? p + ' each' : p + ' /' + u;
  }
  function priceExport(o){
    o = o || {};
    var prices = o.prices || [], items = o.items || {}, supName = o.supName || {}, dates = o.dates !== false, names = o.names !== false;
    var rows = [], blocks = [];
    (o.suppliers || []).forEach(function(sid){
      var mine = prices.filter(function(r){ return r && r.supplier === sid; }), seen = {};
      var list = [];
      mine.forEach(function(r){
        if(seen[r.productId] || !Object.prototype.hasOwnProperty.call(items, r.productId)) return;
        seen[r.productId] = 1;
        var rec = currentPrice(mine, sid, r.productId) || historyOf(mine, r.productId, 1)[0].rec, it = items[r.productId] || {};
        if(!(rec.price > 0)) return;
        var weighed = rec.billing === 'weight', pk = rec.pack && rec.pack.amount > 0 ? rec.pack : null, u = String(it.unit || 'each');
        // v3.11.82 (found in Z12's build and check, 1 Dec 2026): a pack's price on an item ordered by kg or L whose pack
        // size isn't known is "a pack" in the text, never "a kg" (it isn't a kilo's price), as the spreadsheet's "/pack"
        var soldAs = weighed ? 'kg' : pk ? pk.amount + ' ' + pk.unit + ' pack' : MEASURE[u.toLowerCase()] ? 'pack' : u;
        var per = !weighed && pk && rec.perBase != null ? (Math.round(rec.perBase * 100 + 1e-6) / 100).toFixed(2) + '/' + pk.unit : '';
        list.push({ sid: sid, pid: r.productId, supplier: String(supName[sid] || ''), item: String(it.name || ''), soldAs: soldAs, price: round(rec.price, 2), per: per, date: rec.date || '',
          cell: exportCell(rec, u) });
      });
      list.sort(function(a, b){ return a.item.toLowerCase() < b.item.toLowerCase() ? -1 : a.item.toLowerCase() > b.item.toLowerCase() ? 1 : 0; });
      if(!list.length) return;
      rows = rows.concat(list);
      var head = (names && supName[sid] ? supName[sid] + ': prices' : 'Prices') + ' before GST (' + dayWords(o.today, true) + ')';
      blocks.push([head].concat(list.map(function(x){
        var a = x.soldAs === 'each' ? 'each' : (/^[aeiou]/i.test(x.soldAs) ? 'an ' : 'a ') + x.soldAs;
        return x.item + ': ' + dollars(x.price) + ' ' + a + (x.per ? ', $' + x.per : '') + (dates && x.date ? ' (' + dayWords(x.date) + ')' : '');
      })).join('\n'));
    });
    // Z12: one table, a row per product and a column per supplier
    var cols = [], byPid = {}, pids = [];
    rows.forEach(function(x){
      if(cols.indexOf(x.sid) < 0) cols.push(x.sid);
      if(!byPid[x.pid]){ byPid[x.pid] = { item: x.item, cells: {} }; pids.push(x.pid); }
      byPid[x.pid].cells[x.sid] = x.cell;
    });
    pids.sort(function(a, b){ var A = byPid[a].item.toLowerCase(), B = byPid[b].item.toLowerCase(); return A < B ? -1 : A > B ? 1 : a < b ? -1 : a > b ? 1 : 0; });
    var title = 'Prices as we receive them' + (dayWords(o.today, true) ? ' · ' + dayWords(o.today, true) : '');
    var head = ['Sn', 'Product name'].concat(cols.map(function(sid, i){ return names && supName[sid] ? String(supName[sid]) : 'Supplier ' + (i + 1); }));
    var lines = [csvCell(title), head.map(csvCell).join(',')].concat(pids.map(function(pid, i){
      return [String(i + 1), byPid[pid].item].concat(cols.map(function(sid){ return byPid[pid].cells[sid] || ''; })).map(csvCell).join(',');
    }));
    // a byte-order mark first, so Excel reads the names' letters right
    return { rows: rows, text: blocks.join('\n\n'), csv: '﻿' + lines.join('\r\n') + '\r\n', count: rows.length };
  }

  /* ---------- Y (his words of 15 and 20 Nov, his picks of 21 Nov; ../Pluto/plans/Y-real-spend.md): the week's real spend ----------
     The money week runs Monday to Sunday, by delivery. An invoice counts in the week of its own day (a kept invoice: its
     printed date; an amount typed on Invoices: the day it was typed). An order counts at its ordered amount ("about", at
     the kept prices) in the week of its delivery day, until an invoice from that supplier replaces it: at least 3 of the
     order's products on the invoice (all of them, for an order of 1 or 2), its delivery day from 6 days before the
     invoice's day to 1 day after. An amount typed on Invoices has no products to check, so (his answer of 21 Nov, "Yes,
     replace it") it replaces that supplier's newest order not replaced yet, delivered from 6 days before the day it was
     typed to that day, once the kept invoices have taken theirs. Days are 'YYYY-MM-DD'. */
  function keyOf(ms){ return new Date(ms).toISOString().slice(0, 10); }
  function addDays(key, n){ var t = day(key); return t === t ? keyOf(t + n * DAY) : ''; }
  function weekday(key){ var t = day(key); return t === t ? new Date(t).getUTCDay() : -1; }   // 0 Sunday … 6 Saturday
  function mondayOf(key){ var w = weekday(key); return w < 0 ? '' : addDays(key, -((w + 6) % 7)); }
  /* the day an order should arrive: the day its ticket asked for; none kept, the day after it was sent; a Sunday is
     Monday (no deliveries on Sundays) */
  function deliveryDay(e){
    var d = e && day(e.for) === day(e.for) ? e.for : addDays(e && e.day, 1);
    return d && weekday(d) === 0 ? addDays(d, 1) : d;
  }
  var MON3 = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function pad2(n){ return (n < 10 ? '0' : '') + n; }
  /* a week's amount's own day: its date words ("Mon 16 Nov · invoice 4410", "Mon, 16 Nov"), in the year that puts it
     nearest the day it was logged; no date words: the day it was logged. No time kept either: the week it's kept under
     (wk, its Wednesday) stands in. dayOf(ms) -> the phone's own day for a time. */
  function entryDay(en, dayOf){
    var at = Date.parse(en && en.ts), logged = at === at ? (dayOf || keyOf)(at) : en && day(en.wk) === day(en.wk) ? en.wk : '';
    var m = /^\s*(?:[a-z]{3,4},?\s+)?(\d{1,2})\s+([a-z]{3})/i.exec(String((en && en.label) || '')), mo = m ? MON3[m[2].toLowerCase()] : null;
    if(mo && logged){
      var y = +logged.slice(0, 4), best = '';
      [y - 1, y, y + 1].forEach(function(yy){
        var k = yy + '-' + pad2(mo) + '-' + pad2(+m[1]);
        if(day(k) !== day(k) || keyOf(day(k)) !== k) return;
        if(!best || Math.abs(day(k) - day(logged)) < Math.abs(day(best) - day(logged))) best = k;
      });
      if(best) return best;
    }
    return logged;
  }
  /* which kept invoice each of the week's amounts is: the same supplier, the same day, the same amount, and its number in
     the date words when it has one. Each kept invoice is one amount at most. entries: [{ sid, amount, label, ts, … }]
     -> the same entries with day and keptId ('' for a typed amount) */
  function linkEntries(entries, kept, dayOf){
    var used = {};
    return (entries || []).map(function(en){
      var d = entryDay(en, dayOf), label = String(en.label || '');
      var k = (kept || []).filter(function(x){
        return x && x.id && !used[x.id] && x.supplierId === en.sid && x.date === d && cents(x.total) === cents(en.amount)
          && (x.number ? label.indexOf('invoice ' + x.number) > -1 : label.indexOf(' · invoice ') < 0);
      })[0];
      if(k) used[k.id] = 1;
      return Object.assign({}, en, { day: d, keptId: k ? k.id : '' });
    });
  }
  /* his rule: which order each invoice replaces. invoices: [{ id, sid, day, pids: { productId: 1 } }, or for an amount
     typed on Invoices { id, sid, day, typed: true, at (when typed) }], orders: [{ sup, deliver, pids: [productId], at }]
     -> { invoice id: the order's index }. The kept invoices first (they have products to check), the earliest first; for
     each, the order with the nearest delivery day, then the most products in common, then the newest. Then the typed
     amounts, the oldest first (his answer of 21 Nov): each takes that supplier's newest order left, with no product
     check: the latest delivery day from 6 days before the day it was typed to that day (never an order still to come:
     tomorrow's is often sent before today's invoice is typed), then the latest sent. One each way. */
  function replaces(invoices, orders){
    var out = {}, taken = {}, list = (invoices || []).filter(function(x){ return x; });
    var byDay = function(a, b){ return a.day < b.day ? -1 : a.day > b.day ? 1 : (a.at || 0) - (b.at || 0); };
    var keptOne = function(inv){
      var t = day(inv.day), best = null;
      if(t !== t) return;
      (orders || []).forEach(function(o, k){
        if(taken[k] || !o || o.sup !== inv.sid) return;
        var d = day(o.deliver), n = (o.pids || []).length;
        if(d !== d || d < t - 6 * DAY || d > t + DAY || !n) return;
        var hit = o.pids.filter(function(p){ return inv.pids && inv.pids[p]; }).length;
        if(hit < Math.min(3, n)) return;
        var c = { k: k, gap: Math.abs(d - t), hit: hit, at: o.at || 0 };
        if(!best || c.gap < best.gap || (c.gap === best.gap && (c.hit > best.hit || (c.hit === best.hit && c.at > best.at)))) best = c;
      });
      if(best){ out[inv.id] = best.k; taken[best.k] = 1; }
    };
    var typedOne = function(inv){
      var t = day(inv.day), best = null;
      if(t !== t) return;
      (orders || []).forEach(function(o, k){
        if(taken[k] || !o || o.sup !== inv.sid) return;
        var d = day(o.deliver);
        if(d !== d || d < t - 6 * DAY || d > t) return;
        if(!best || d > best.d || (d === best.d && (o.at || 0) > best.at)) best = { k: k, d: d, at: o.at || 0 };
      });
      if(best){ out[inv.id] = best.k; taken[best.k] = 1; }
    };
    list.filter(function(x){ return !x.typed; }).sort(byDay).forEach(keptOne);
    list.filter(function(x){ return x.typed; }).sort(byDay).forEach(typedOne);
    return out;
  }
  /* the current price of every product, looked up once: (supplier, productId) -> its record or null */
  function priceIndex(prices){
    var ix = {};
    (prices || []).forEach(function(h){
      if(!h || h.once) return;
      var k = h.supplier + '\u0001' + h.productId;
      if(!ix[k] || newer(h, ix[k])) ix[k] = h;
    });
    return function(supplier, productId){ return ix[supplier + '\u0001' + productId] || null; };
  }
  /* one order from the history at today's kept prices: { at, day (sent), for, deliver, sup, items: n, priced, unpriced,
     amount, lines: [{ productId, qty, unit, cost }] }; an item no longer in The Pass (no unit) is counted, never priced */
  function orderAt(e, priceOf, units){
    var known = [], gone = [];
    Object.keys(e.items || {}).forEach(function(id){
      var q = Number(e.items[id]);
      if(!(q > 0)) return;
      if(Object.prototype.hasOwnProperty.call(units || {}, id)) known.push({ productId: id, qty: q, unit: units[id] }); else gone.push({ productId: id, qty: q, unit: '', cost: null });
    });
    var r = cartTotal({ items: known, priceOf: priceOf, supplierId: e.sup });
    var lines = known.map(function(it, i){ return { productId: it.productId, qty: it.qty, unit: it.unit, cost: r.lines[i] ? r.lines[i].cost : null }; }).concat(gone);
    return { at: e.at || 0, day: e.day || '', for: e.for || '', deliver: deliveryDay(e), sup: e.sup, items: r.items + gone.length, priced: r.priced,
      unpriced: r.unpriced + gone.length, amount: r.total, lines: lines };
  }
  function goodOrder(e){ return e && e.sup && e.items && typeof e.items === 'object' && Object.keys(e.items).some(function(id){ return Number(e.items[id]) > 0; }); }
  /* every week's real spend. o = { entries: the week's amounts as kept, each { sid, amount, label (its date words), ts
     (when logged), wk, idx (where it's kept) }, kept: the kept invoices, orders: the order history, prices, units: {
     productId: its unit now }, dayOf(ms) } -> { weeks: [newest first: { from, to, invoiced, ordered, total, unpriced,
     invoices: n, open: n (orders not invoiced), suppliers: [most spent first: { sid, invoiced, ordered, total, unpriced,
     invoices: [{ day, amount, label, number, keptId, typed, wk, idx, replaced: an order or null }], orders: [orders not
     replaced] }] }], week(monday) -> that week (an empty one when nothing's in it) } */
  function spend(o){
    o = o || {};
    var priceOf = priceIndex(o.prices), keptBy = {};
    (o.kept || []).forEach(function(k){ if(k && k.id) keptBy[k.id] = k; });
    var ents = linkEntries((o.entries || []).filter(function(en){ return en && en.sid && Number(en.amount) === Number(en.amount); }), o.kept, o.dayOf);
    var orders = (o.orders || []).map(function(e, i){ return { e: e, i: i }; }).filter(function(x){ return goodOrder(x.e); }).map(function(x){
      var r = orderAt(x.e, priceOf, o.units);
      r.i = x.i;   // where it is in the history, to open it
      r.pids = Object.keys(x.e.items).filter(function(id){ return Number(x.e.items[id]) > 0; });
      return r;
    });
    var invs = [], SAID = /· invoice (.+)$/;
    ents.forEach(function(en, n){
      var k = en.keptId ? keptBy[en.keptId] : null;
      // an amount typed on Invoices (no kept invoice, no number in its words): his answer of 21 Nov, it replaces an order too
      if(!k){ if(!SAID.test(String(en.label || ''))) invs.push({ id: n, sid: en.sid, day: en.day, typed: true, at: Date.parse(en.ts) || 0 }); return; }
      var pids = {};
      (k.lines || []).forEach(function(l){ if(l && l.productId) pids[l.productId] = 1; });
      invs.push({ id: n, sid: en.sid, day: en.day, pids: pids });
    });
    var rep = replaces(invs, orders), gone = {}, weeks = {};
    Object.keys(rep).forEach(function(n){ gone[rep[n]] = 1; });
    var wk = function(from){
      return weeks[from] || (weeks[from] = { from: from, to: addDays(from, 6), invoiced: 0, ordered: 0, total: 0, unpriced: 0, invoices: 0, open: 0, sup: {} });
    };
    var sup = function(w, sid){ return w.sup[sid] || (w.sup[sid] = { sid: sid, invoiced: 0, ordered: 0, total: 0, unpriced: 0, invoices: [], orders: [] }); };
    var plain = function(r){ return { i: r.i, at: r.at, day: r.day, for: r.for, deliver: r.deliver, sup: r.sup, items: r.items, priced: r.priced, unpriced: r.unpriced, amount: r.amount, lines: r.lines }; };
    ents.forEach(function(en, n){
      var from = mondayOf(en.day);
      if(!from) return;
      var k = en.keptId ? keptBy[en.keptId] : null, w = wk(from), s = sup(w, en.sid), c = cents(en.amount);
      // an invoice's number: the kept one's, else from its date words (a kept invoice since deleted); neither: typed by him
      var said = SAID.exec(String(en.label || '')), number = k ? k.number || '' : said ? said[1].trim() : '';
      s.invoices.push({ day: en.day, amount: c / 100, label: String(en.label || ''), number: number, keptId: en.keptId, typed: !en.keptId && !said,
        wk: en.wk, idx: en.idx, replaced: rep[n] != null ? plain(orders[rep[n]]) : null });
      s.invoiced += c; w.invoiced += c; w.invoices++;
    });
    orders.forEach(function(r, k){
      if(gone[k]) return;
      var from = mondayOf(r.deliver);
      if(!from) return;
      var w = wk(from), s = sup(w, r.sup), c = cents(r.amount);
      s.orders.push(plain(r));
      s.ordered += c; s.unpriced += r.unpriced; w.ordered += c; w.unpriced += r.unpriced; w.open++;
    });
    var done = function(w){
      var list = Object.keys(w.sup).map(function(sid){
        var s = w.sup[sid];
        s.total = (s.invoiced + s.ordered) / 100; s.invoiced /= 100; s.ordered /= 100;
        s.invoices.sort(function(a, b){ return a.day < b.day ? -1 : a.day > b.day ? 1 : 0; });
        s.orders.sort(function(a, b){ return a.deliver < b.deliver ? -1 : a.deliver > b.deliver ? 1 : a.at - b.at; });
        return s;
      }).sort(function(a, b){ return b.total - a.total; });
      return { from: w.from, to: w.to, invoiced: w.invoiced / 100, ordered: w.ordered / 100, total: (w.invoiced + w.ordered) / 100, unpriced: w.unpriced,
        invoices: w.invoices, open: w.open, suppliers: list };
    };
    var out = Object.keys(weeks).sort().reverse().map(function(f){ return done(weeks[f]); }), by = {};
    out.forEach(function(w){ by[w.from] = w; });
    return { weeks: out, week: function(from){ return by[from] || { from: from, to: addDays(from, 6), invoiced: 0, ordered: 0, total: 0, unpriced: 0, invoices: 0, open: 0, suppliers: [] }; } };
  }
  /* the orders tab (his 15 Nov mock-up): every order sent from `from` on (a day; '' for all), at today's kept prices.
     o = { orders, prices, units, from, sup: '' or one supplier, sort: 'date' | 'amount' | 'supplier' } -> { rows: orders
     (date: newest first; amount: biggest first, those with no price at all last), suppliers (sort 'supplier': [{ sup,
     amount, orders, items, unpriced, last }], most first), count, amount, unpriced, oldest (the first day kept) } */
  function orderList(o){
    o = o || {};
    var priceOf = priceIndex(o.prices), all = (o.orders || []).filter(goodOrder), oldest = '';
    all.forEach(function(e){ if(e.day && (!oldest || e.day < oldest)) oldest = e.day; });
    var rows = all.filter(function(e){ return (!o.from || (e.day || '') >= o.from) && (!o.sup || e.sup === o.sup); }).map(function(e, i){
      var r = orderAt(e, priceOf, o.units); r.i = (o.orders || []).indexOf(e); return r;
    });
    var amount = 0, unpriced = 0;
    rows.forEach(function(r){ amount += cents(r.amount); unpriced += r.unpriced; });
    // biggest first; an order with no price at all is $0, so it comes last (a price is never 0 or less)
    if(o.sort === 'amount') rows.sort(function(a, b){ return b.amount - a.amount || b.at - a.at; });
    else rows.sort(function(a, b){ return b.at - a.at; });
    var sups = [];
    if(o.sort === 'supplier'){
      var by = {};
      rows.forEach(function(r){
        var s = by[r.sup] || (by[r.sup] = { sup: r.sup, amount: 0, orders: 0, items: 0, unpriced: 0, last: '' });
        s.amount += cents(r.amount); s.orders++; s.items += r.items; s.unpriced += r.unpriced; if(r.day > s.last) s.last = r.day;
      });
      sups = Object.keys(by).map(function(k){ by[k].amount /= 100; return by[k]; }).sort(function(a, b){ return b.amount - a.amount || b.orders - a.orders; });
    }
    return { rows: rows, suppliers: sups, count: rows.length, amount: amount / 100, unpriced: unpriced, oldest: oldest };
  }
  /* "when did we order capsicum last?" (his 15 Nov mock-up): the items whose name has every word said (a word may be the
     start of a name's word, or said with an "s"), newest order first. o = { orders, products: [{ id, name, unit, sup,
     qty (on the order now) }], q, from (the window's first day), sup } -> { words, items: [{ id, name, unit, sup, now,
     last: { day, qty } | null, recent: up to 5, more: n older in the window, times, qty (in the window), before: the
     newest before the window or null }] } */
  function itemSearch(o){
    o = o || {};
    var words = String(o.q || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(function(w){ return w.length > 1; });
    if(!words.length) return { words: [], items: [] };
    var fits = function(name){
      var nw = String(name || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/);
      return words.every(function(w){
        var s = w.length > 3 && /s$/.test(w) ? w.slice(0, -1) : w;
        return nw.some(function(x){ return x.indexOf(w) === 0 || x.indexOf(s) === 0; });
      });
    };
    var sent = (o.orders || []).filter(goodOrder).slice().sort(function(a, b){ return (b.at || 0) - (a.at || 0); });
    var items = (o.products || []).filter(function(p){ return p && fits(p.name) && (!o.sup || p.sup === o.sup); }).map(function(p){
      var got = sent.filter(function(e){ return e.sup === p.sup && Number(e.items[p.id]) > 0; }).map(function(e){ return { day: e.day, qty: Number(e.items[p.id]) }; });
      var inside = got.filter(function(g){ return !o.from || g.day >= o.from; }), q = 0;
      inside.forEach(function(g){ q += g.qty; });
      return { id: p.id, name: p.name, unit: p.unit || '', sup: p.sup, now: Number(p.qty) > 0 ? Number(p.qty) : 0, last: inside[0] || null,
        recent: inside.slice(1, 6), more: Math.max(0, inside.length - 6), times: inside.length, qty: round(q, 3),
        before: inside.length ? null : got[0] || null };
    }).sort(function(a, b){ return (b.last ? b.last.day : '') < (a.last ? a.last.day : '') ? -1 : (b.last ? b.last.day : '') > (a.last ? a.last.day : '') ? 1 : 0; });
    return { words: words, items: items };
  }

  return { COLS: COLS, cents: cents, money: money, num: num, csvRows: csvRows, readCSV: readCSV, checkLine: checkLine, checkInvoice: checkInvoice,
    readPack: readPack, perBase: perBase, nameKey: nameKey, findMatch: findMatch, suggest: suggest, priceRecord: priceRecord, priceChange: priceChange, currentPrice: currentPrice, cartTotal: cartTotal, historyOf: historyOf,
    orderedVsInvoiced: orderedVsInvoiced, sentOrders: sentOrders, editLine: editLine, undoEdit: undoEdit, credits: credits, compareSuppliers: compareSuppliers, hasContact: hasContact,
    looseKey: looseKey, readPriceList: readPriceList, listRecord: listRecord, samePrice: samePrice, setPack: setPack, editPrice: editPrice, suppliersFor: suppliersFor, cheaperElsewhere: cheaperElsewhere,
    typedPrice: typedPrice, setBoxSize: setBoxSize, weekOrdered: weekOrdered, priceExport: priceExport,
    addDays: addDays, mondayOf: mondayOf, deliveryDay: deliveryDay, entryDay: entryDay, linkEntries: linkEntries, replaces: replaces,
    priceIndex: priceIndex, orderAt: orderAt, spend: spend, orderList: orderList, itemSearch: itemSearch };
});
