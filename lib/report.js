// Итоги площадки для Telegram-бота: программа на компьютере клиента собирает их из своей базы
// и отправляет на сервер PlayPos (license.report), где их видит владелец площадки в боте.
// Только суммы и количества — без имён детей; сотрудники — имя, логин и роль, без паролей.
import { db } from "./db.js";

const TZ = "Asia/Tashkent";
const n = (x) => Number(x || 0);

export async function buildReport() {
  const sql = db();
  const [tenant] = await sql`select id, name from tenants order by id limit 1`;
  if (!tenant) return null;
  const tid = tenant.id;
  const day = (col) => sql.unsafe(`(${col} at time zone '${TZ}')::date::text`);
  const [money, kids, refunds, expenses, cashiers, [floor], shifts, staff] = await Promise.all([
    sql`select ${day("paid_at")} as d, count(*)::int as bills, sum(paid_cash) as cash, sum(paid_card) as card, sum(discount) as discount
      from bills where tenant_id = ${tid} and status = 'paid' and paid_at > now() - interval '8 days' group by 1`,
    sql`select ${day("start_at")} as d, count(*)::int as visits, sum(qty)::int as kids
      from visits where tenant_id = ${tid} and start_at > now() - interval '8 days' group by 1`,
    sql`select ${day("at")} as d, sum(amount) as s from refunds where tenant_id = ${tid} and at > now() - interval '8 days' group by 1`,
    sql`select ${day("at")} as d, sum(amount) as s from expenses where tenant_id = ${tid} and at > now() - interval '8 days' group by 1`,
    sql`select u.name, count(*)::int as bills, sum(b.paid_cash) as cash, sum(b.paid_card) as card
      from bills b join users u on u.id = b.paid_by
      where b.tenant_id = ${tid} and b.status = 'paid' and ${day("b.paid_at")} = ${day("now()")} group by u.name order by 3 desc`,
    sql`select coalesce(sum(qty), 0)::int as kids, count(*)::int as visits from visits where tenant_id = ${tid} and exit_at is null`,
    sql`select s.no, u.name, s.opened_at, s.closed_at, s.opening_cash, s.counted_cash,
        coalesce((select sum(paid_cash) from bills b where b.shift_id = s.id and b.status = 'paid'), 0) as cash,
        coalesce((select sum(paid_card) from bills b where b.shift_id = s.id and b.status = 'paid'), 0) as card,
        coalesce((select sum(amount) from refunds r where r.shift_id = s.id and r.method = 'cash'), 0) as ref_cash,
        coalesce((select sum(amount) from expenses e where e.shift_id = s.id and e.source = 'cash'), 0) as exp_cash,
        coalesce((select sum(qty) from visits v where v.user_id = s.user_id and v.start_at >= s.opened_at and v.start_at <= coalesce(s.closed_at, now())), 0)::int as kids
      from shifts s join users u on u.id = s.user_id where s.tenant_id = ${tid} order by s.opened_at desc limit 10`,
    sql`select name, login, role, active from users where tenant_id = ${tid} order by id`, // без паролей
  ]);
  const days = {};
  const at = (d) => (days[d] = days[d] || { kids: 0, visits: 0, bills: 0, cash: 0, card: 0, discount: 0, refunds: 0, expenses: 0 });
  money.forEach((r) => Object.assign(at(r.d), { bills: r.bills, cash: n(r.cash), card: n(r.card), discount: n(r.discount) }));
  kids.forEach((r) => Object.assign(at(r.d), { kids: r.kids, visits: r.visits }));
  refunds.forEach((r) => (at(r.d).refunds = n(r.s)));
  expenses.forEach((r) => (at(r.d).expenses = n(r.s)));
  const ms = (t) => (t ? new Date(t).getTime() : null);
  return {
    venue: tenant.name,
    at: Date.now(),
    days,
    floor: { kids: floor.kids, visits: floor.visits },
    staff: staff.map((u) => ({ name: u.name, login: u.login, role: u.role, active: u.active })),
    cashiersToday: cashiers.map((c) => ({ name: c.name, bills: c.bills, cash: n(c.cash), card: n(c.card) })),
    shifts: shifts.map((s) => {
      const expected = n(s.opening_cash) + n(s.cash) - n(s.ref_cash) - n(s.exp_cash);
      return { no: s.no, cashier: s.name, opened: ms(s.opened_at), closed: ms(s.closed_at), kids: s.kids, cash: n(s.cash), card: n(s.card),
        expected, counted: s.closed_at ? n(s.counted_cash) : null, diff: s.closed_at ? n(s.counted_cash) - expected : null };
    }),
  };
}
