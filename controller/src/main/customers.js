'use strict';
// Customer records kept by the controller (pure helpers, no Electron).

function blankCustomer(rid) {
  return { rid, name: '', device: '', remembered: false, tags: [], memo: '', records: [], lastSeen: null, lastStatus: null, issue: '' };
}

// What a successful connect does to the customer record.
function commitConnect(c, { name, remember, machineName }) {
  if (name) c.name = name;
  if (remember) c.remembered = true;
  if (!c.device && machineName) c.device = machineName;
  return c;
}

// One connect attempt against the customer records (3.2.3). The name typed in the connect dialog and
// 記住這台電腦 are committed only when the connection succeeded. Until then a new computer is a blank memory-only
// record (remembered: false), so a failed or cancelled attempt leaves everything as it was: a computer that was not
// remembered stays unremembered (not in 最近連線過 / 客戶與裝置), a remembered one keeps its name.
//   book: { get(rid) → customer|null, put(customer) }   (put persists only remembered customers)
//   attempt(displayName) → Promise<{ ok, machineName? }>
async function connectWithCustomer(book, rid, { name, remember }, attempt) {
  const prior = book.get(rid);
  if (!prior) book.put(blankCustomer(rid));
  const r = await attempt(name || (prior && prior.name) || '');
  if (r && r.ok) book.put(commitConnect(book.get(rid) || blankCustomer(rid), { name, remember, machineName: r.machineName }));
  return r;
}

module.exports = { blankCustomer, commitConnect, connectWithCustomer };
