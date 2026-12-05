'use strict';
const { escapeHtml: h, fmtMoney } = require('./util');

// Уведомления владельцу в Telegram. Язык — переменная NOTIFY_LANG (ka по умолчанию, en или ru)
const T = {
  ka: {
    method: { bog: 'Bank of Georgia (ონლაინ)', tbc: 'TBC Bank (ონლაინ)', stripe: 'Stripe (ბარათით ონლაინ)', courier: 'კურიერთან', cash: 'ადგილზე', transfer: 'საბანკო გადარიცხვა (შეამოწმეთ ანგარიშზე ჩარიცხვა)' },
    cat: { delivery: 'მიწოდება', payment: 'გადახდა', problem: 'პრობლემა/პრეტენზია', general: 'ზოგადი კითხვა' },
    size: 'ზომა', fit: 'ჭრილი', total: 'ჯამი', byCustomer: 'მყიდველმა', byAdmin: 'ადმინისტრატორმა',
    newOrder: id => `🛒 <b>ახალი შეკვეთა ${id}</b>`, paid: id => `✅ <b>გადახდილია: შეკვეთა ${id}</b>`, failed: id => `❌ <b>გადახდა ვერ შესრულდა: შეკვეთა ${id}</b>`,
    refundNeeded: (id, by) => `↩️ <b>საჭიროა თანხის დაბრუნება: შეკვეთა ${id}</b>\nშეკვეთა გააუქმა ${by} გადახდის შემდეგ.`,
    refundHint: 'დააბრუნეთ თანხა ბანკის/შლუზის კაბინეტში, შემდეგ დააჭირეთ „თანხის დაბრუნების დადასტურებას“ ადმინ-პანელში.',
    cancelled: (id, by) => `❌ <b>შეკვეთა ${id} გაუქმდა</b> — გააუქმა ${by} (გადახდა არ ყოფილა).`,
    refundConfirmed: id => `✅ <b>თანხის დაბრუნება დადასტურებულია: შეკვეთა ${id}</b>`, refunded: id => `↩️ <b>დაბრუნება შეკვეთაზე ${id}</b>`,
    mismatch: (id, exp, got) => `⚠️ <b>თანხა არ ემთხვევა შეკვეთაზე ${id}</b>\nმოსალოდნელი იყო ${exp} ₾, ბანკმა აცნობა ${got}. შეკვეთა გადახდილად არ მოინიშნა — შეამოწმეთ ხელით.`,
    review: '⭐ <b>ახალი შეფასება (მოდერაციაზე)</b>', order: 'შეკვეთა', urgent: '🔴 <b>სასწრაფო</b>', chatMsg: 'შეტყობინება ჩატში', category: 'კატეგორია'
  },
  en: {
    method: { bog: 'Bank of Georgia (online)', tbc: 'TBC Bank (online)', stripe: 'Stripe (card online)', courier: 'Pay the courier', cash: 'Pay on site', transfer: 'Bank transfer (check the incoming payment)' },
    cat: { delivery: 'Delivery', payment: 'Payment', problem: 'Problem/Complaint', general: 'General question' },
    size: 'size', fit: 'fit', total: 'Total', byCustomer: 'the customer', byAdmin: 'the administrator',
    newOrder: id => `🛒 <b>New order ${id}</b>`, paid: id => `✅ <b>Paid: order ${id}</b>`, failed: id => `❌ <b>Payment failed: order ${id}</b>`,
    refundNeeded: (id, by) => `↩️ <b>Refund required: order ${id}</b>\nThe order was cancelled by ${by} after payment.`,
    refundHint: 'Return the money in the bank/gateway dashboard, then press "Confirm refund" in the admin panel.',
    cancelled: (id, by) => `❌ <b>Order ${id} cancelled</b> by ${by} (no payment was made).`,
    refundConfirmed: id => `✅ <b>Refund confirmed: order ${id}</b>`, refunded: id => `↩️ <b>Refund for order ${id}</b>`,
    mismatch: (id, exp, got) => `⚠️ <b>Amount mismatch for order ${id}</b>\nExpected ${exp} ₾, the bank reported ${got}. The order was NOT marked as paid — check manually.`,
    review: '⭐ <b>New review (awaiting moderation)</b>', order: 'Order', urgent: '🔴 <b>URGENT</b>', chatMsg: 'Chat message', category: 'Category'
  },
  ru: {
    method: { bog: 'Bank of Georgia (онлайн)', tbc: 'TBC Bank (онлайн)', stripe: 'Stripe (карта онлайн)', courier: 'Курьеру', cash: 'На месте', transfer: 'Банковский перевод (проверьте поступление на счёт)' },
    cat: { delivery: 'Доставка', payment: 'Оплата', problem: 'Проблема/Претензия', general: 'Общий вопрос' },
    size: 'размер', fit: 'крой', total: 'Итого', byCustomer: 'покупателем', byAdmin: 'администратором',
    newOrder: id => `🛒 <b>Новый заказ ${id}</b>`, paid: id => `✅ <b>Оплачено: заказ ${id}</b>`, failed: id => `❌ <b>Платёж не прошёл: заказ ${id}</b>`,
    refundNeeded: (id, by) => `↩️ <b>Требуется возврат средств: заказ ${id}</b>\nЗаказ отменён ${by} после оплаты.`,
    refundHint: 'Верните деньги в кабинете банка/шлюза, затем нажмите «Подтвердить возврат средств» в админке.',
    cancelled: (id, by) => `❌ <b>Заказ ${id} отменён</b> ${by} (оплаты не было).`,
    refundConfirmed: id => `✅ <b>Возврат средств подтверждён: заказ ${id}</b>`, refunded: id => `↩️ <b>Возврат по заказу ${id}</b>`,
    mismatch: (id, exp, got) => `⚠️ <b>Несовпадение суммы по заказу ${id}</b>\nОжидали ${exp} ₾, банк сообщил ${got}. Заказ НЕ помечен оплаченным — проверьте вручную.`,
    review: '⭐ <b>Новый отзыв (на модерации)</b>', order: 'Заказ', urgent: '🔴 <b>СРОЧНО</b>', chatMsg: 'Сообщение в чате', category: 'Категория'
  }
};

function makeTelegram(cfg) {
  const { token, chatId } = cfg.telegram;
  const L = T[cfg.telegram.lang] || T.ka;
  const enabled = !!(token && chatId);
  const name = i => (i.name && (i.name[cfg.telegram.lang] || i.name.ka || i.name.en || i.name.ru)) || i.id;
  const method = m => L.method[m] || m;
  // размер — отдельно и заметно, чтобы сразу было видно, какой товар какого размера заказан
  const itemsText = order => order.items.map(i => `• ${h(name(i))}${i.size ? ` — <b>${L.size} ${h(i.size)}</b>` : ''}${i.fit ? ` — <b>${L.fit} ${h(i.fit)}</b>` : ''} × ${i.qty} — ${fmtMoney(i.priceTetri * i.qty)} ₾`).join('\n');
  const orderBlock = order => `👤 ${h(order.customer_name)}\n📞 ${h(order.phone)}\n📍 ${h(order.address)}\n📦\n${itemsText(order)}\n💰 ${L.total}: <b>${fmtMoney(order.total_tetri)} ₾</b>\n💳 ${h(method(order.method))}`;
  const by = b => (b === 'customer' ? L.byCustomer : L.byAdmin);

  async function send(text) {
    if (!enabled) return false;
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) console.error('[telegram] HTTP', res.status);
      return res.ok;
    } catch (e) {
      console.error('[telegram] error:', e.message);
      return false;
    }
  }

  return {
    enabled,
    send,
    newOrder: o => send(`${L.newOrder(h(o.id))}\n${orderBlock(o)}`),
    paid: o => send(`${L.paid(h(o.id))}\n${orderBlock(o)}`),
    failed: o => send(`${L.failed(h(o.id))}\n💰 ${fmtMoney(o.total_tetri)} ₾ · ${h(method(o.method))}\n👤 ${h(o.customer_name)} · ${h(o.phone)}`),
    refundNeeded: (o, b) => send(`${L.refundNeeded(h(o.id), by(b))}\n💰 ${fmtMoney(o.total_tetri)} ₾ · ${h(method(o.method))}\n👤 ${h(o.customer_name)} · ${h(o.phone)}\n${L.refundHint}`),
    cancelled: (o, b) => send(`${L.cancelled(h(o.id), by(b))}\n💰 ${fmtMoney(o.total_tetri)} ₾ · 👤 ${h(o.customer_name)} · ${h(o.phone)}`),
    refundConfirmed: o => send(`${L.refundConfirmed(h(o.id))}\n💰 ${fmtMoney(o.total_tetri)} ₾`),
    refunded: o => send(`${L.refunded(h(o.id))}\n💰 ${fmtMoney(o.total_tetri)} ₾ · ${h(method(o.method))}`),
    mismatch: (o, got) => send(L.mismatch(h(o.id), fmtMoney(o.total_tetri), h(got))),
    review: r => send(`${L.review}\n${h(r.author)} — ${r.rating}/5\n${h(r.text)}${r.order_id ? `\n${L.order}: ${h(r.order_id)}` : ''}`),
    chat: m => send(`${m.priority === 'high' ? L.urgent : '💬'} ${L.chatMsg} (${h((m.lang || '').toUpperCase())})\n${L.category}: ${h(L.cat[m.category] || m.category)}\n${h(m.text)}`)
  };
}

module.exports = { makeTelegram };
