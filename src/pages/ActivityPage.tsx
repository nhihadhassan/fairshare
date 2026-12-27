import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { hasReachedCloud, useStore } from "../store";
import { formatMoney } from "../utils/money";
import { expenseCurrency, settlementCurrency } from "../utils/currency";
import { calendarDate, dayLabel, monthDay, relativeTime } from "../utils/dates";
import { Avatar } from "../components/Avatar";
import { RecentlyDeleted } from "../components/RecentlyDeleted";
import { CategoryIcon } from "../components/Icons";
import { loadAllSocial } from "../social";
import { tripLink } from "../tripViews";
import type { SocialItem } from "../types";

interface ActivityItem {
  key: string;
  actorId: string;
  text: JSX.Element;
  /** Where tapping the row goes, when what it names is still there. */
  to?: string;
  createdAt: number;
  /** ISO date (YYYY-MM-DD) the row is sectioned and charted by. */
  date: string;
}

export function ActivityPage() {
  const { state, peopleById, currentPersonId, cloud, getToken } = useStore();
  const [searchParams, setSearchParams] = useSearchParams();
  const [socialItems, setSocialItems] = useState<SocialItem[]>([]);
  const [socialUnread, setSocialUnread] = useState(0);
  const requestedType = searchParams.get("type");
  const kindFilter = requestedType === "expense" ? "expenses"
    : requestedType === "payments" || requestedType === "changes" || requestedType === "social" ? requestedType
      : "all";
  const groupFilter = searchParams.get("group") || "all";

  function updateTypeFilter(value: typeof kindFilter) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (value === "all") next.delete("type");
      else next.set("type", value === "expenses" ? "expense" : value);
      return next;
    });
  }

  function updateGroupFilter(value: string) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (value === "all") next.delete("group");
      else next.set("group", value);
      return next;
    });
  }

  const reachedCloud = hasReachedCloud(cloud.status);
  useEffect(() => {
    if (!getToken || !reachedCloud) return;
    let active = true;
    const refresh = async () => {
      if (!navigator.onLine || document.visibilityState !== "visible") return;
      const feed = await loadAllSocial(getToken).catch(() => null);
      if (!active || !feed) return;
      setSocialItems(feed.items);
      setSocialUnread(feed.unread);
    };
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => { active = false; window.removeEventListener("focus", onFocus); };
  }, [getToken, reachedCloud]);

  const items = useMemo<ActivityItem[]>(() => {
    const list: ActivityItem[] = [];
    /** A cost outside any group is found on the other person's page. */
    const friendLink = (personIds: string[]) => {
      const other = personIds.includes(currentPersonId) ? personIds.find((id) => id !== currentPersonId) : undefined;
      return other ? `/friends/${other}` : undefined;
    };
    for (const e of state.expenses) {
      if (kindFilter !== "all" && kindFilter !== "expenses") continue;
      if (groupFilter !== "all" && (e.groupId ?? "none") !== groupFilter) continue;
      const actor = peopleById.get(e.createdBy);
      const groupName = e.groupId ? state.groups.find((g) => g.id === e.groupId)?.name : null;
      const mySplit = e.splits.find((s) => s.personId === currentPersonId);
      const myNet = mySplit ? mySplit.paid - mySplit.owes : 0;
      const currency = expenseCurrency(state, e);
      list.push({
        key: `e-${e.id}`,
        to: e.groupId ? tripLink(e.groupId, "costs", e.id) : friendLink(e.splits.map((split) => split.personId)),
        actorId: e.createdBy,
        createdAt: e.createdAt,
        date: e.date,
        text: (
          <>
            <strong>{actor?.id === currentPersonId ? "You" : actor?.name}</strong> added{" "}
            <strong>
              <CategoryIcon category={e.category} size={16} /> “{e.description}”
            </strong>{" "}
            ({formatMoney(e.amount, currency)}){groupName ? <> in <strong>{groupName}</strong></> : null}
            {mySplit && myNet !== 0 && (
              <span className={myNet > 0 ? "pos" : "neg"}>
                {", "}{myNet > 0 ? "you get back" : "you owe"} {formatMoney(Math.abs(myNet), currency)}
              </span>
            )}
          </>
        ),
      });
    }
    for (const s of state.settlements) {
      if (kindFilter !== "all" && kindFilter !== "payments") continue;
      if (groupFilter !== "all" && (s.groupId ?? "none") !== groupFilter) continue;
      const from = peopleById.get(s.fromId);
      const to = peopleById.get(s.toId);
      const groupName = s.groupId ? state.groups.find((g) => g.id === s.groupId)?.name : null;
      list.push({
        key: `s-${s.id}`,
        to: s.groupId ? tripLink(s.groupId, "balances") : friendLink([s.fromId, s.toId]),
        actorId: s.fromId,
        createdAt: s.createdAt,
        date: s.date,
        text: (
          <>
            <strong>{from?.id === currentPersonId ? "You" : from?.name}</strong> paid{" "}
            <strong>{to?.id === currentPersonId ? "you" : to?.name}</strong> {formatMoney(s.amount, settlementCurrency(state, s))}
            {groupName ? <> in <strong>{groupName}</strong></> : null}
          </>
        ),
      });
    }
    for (const event of state.financialActivity ?? []) {
      if (event.kind === "expense-created" || event.kind === "settlement-created") continue;
      if (kindFilter !== "all" && kindFilter !== "changes") continue;
      if (groupFilter !== "all" && (event.groupId ?? "none") !== groupFilter) continue;
      const actor = peopleById.get(event.actorPersonId);
      list.push({
        key: event.id,
        to: state.groups.some((group) => group.id === event.groupId) ? tripLink(event.groupId!, state.expenses.some((e) => e.id === event.entityId) ? "costs" : "trip", event.entityId) : undefined,
        actorId: event.actorPersonId,
        createdAt: event.createdAt,
        date: calendarDate(new Date(event.createdAt)),
        text: <><strong>{event.actorPersonId === currentPersonId ? "You" : actor?.name}</strong> {event.summary.toLowerCase()}</>,
      });
    }
    if (kindFilter === "all" || kindFilter === "social") {
      for (const item of socialItems) {
        if (groupFilter !== "all" && item.groupId !== groupFilter) continue;
        const author = peopleById.get(item.authorPersonId);
        const groupName = state.groups.find((group) => group.id === item.groupId)?.name;
        list.push({
          key: `social-${item.id}`,
          to: item.scope === "expense" ? tripLink(item.groupId, "costs", item.scopeId) : tripLink(item.groupId, "chat"),
          actorId: item.authorPersonId,
          createdAt: item.updatedAt ?? item.createdAt,
          date: calendarDate(new Date(item.updatedAt ?? item.createdAt)),
          text: <><strong>{item.authorPersonId === currentPersonId ? "You" : author?.name}</strong> {item.deletedAt ? "deleted a message" : item.scope === "expense" ? "commented on an expense" : "posted in discussion"}{groupName ? <> in <strong>{groupName}</strong></> : null}</>,
        });
        for (const reaction of item.reactions) {
          for (const personId of reaction.personIds) list.push({
            key: `reaction-${item.id}-${reaction.emoji}-${personId}`,
            to: item.scope === "expense" ? tripLink(item.groupId, "costs", item.scopeId) : tripLink(item.groupId, "chat"),
            actorId: personId,
            createdAt: item.updatedAt ?? item.createdAt,
            date: calendarDate(new Date(item.updatedAt ?? item.createdAt)),
            text: <><strong>{personId === currentPersonId ? "You" : peopleById.get(personId)?.name}</strong> reacted {reaction.emoji} to a message{groupName ? <> in <strong>{groupName}</strong></> : null}</>,
          });
        }
      }
    }
    list.sort((a, b) => (a.date === b.date ? b.createdAt - a.createdAt : a.date < b.date ? 1 : -1));
    return list;
  }, [currentPersonId, state, peopleById, groupFilter, kindFilter, socialItems]);

  return (
    <>
      <main className="pane pane-wide">
        <div className="pane-header hero-header">
          <h1>Activity{socialUnread ? <span className="unread-count">{socialUnread} unread</span> : null}</h1>
        </div>
        <div className="filter-bar">
          <label className="sr-only" htmlFor="activity-type-filter">Filter by activity type</label>
          <select
            id="activity-type-filter"
            value={kindFilter}
            onChange={(event) => updateTypeFilter(event.target.value as typeof kindFilter)}
          >
            <option value="all">All Activity</option>
            <option value="expenses">Expenses</option>
            <option value="payments">Payments</option>
            <option value="changes">Changes</option>
            <option value="social">Discussion</option>
          </select>
          <label className="sr-only" htmlFor="activity-group-filter">Filter by group</label>
          <select
            id="activity-group-filter"
            value={groupFilter}
            onChange={(event) => updateGroupFilter(event.target.value)}
          >
            <option value="all">All Groups</option>
            <option value="none">Non-group</option>
            {state.groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </select>
        </div>
        {items.length === 0 && (
          <div className="empty-state">
            <div className="big">A</div>
            <div>No activity matches these filters.</div>
          </div>
        )}
        <RecentlyDeleted groupId={groupFilter === "all" ? undefined : groupFilter === "none" ? null : groupFilter} />
        <div className="activity-timeline">
          {items.map((item, index) => {
            const showDayHeader = index === 0 || items[index - 1].date !== item.date;
            const { month, day } = monthDay(item.date);
            const Row = item.to ? Link : "div";
            return (
              <div key={item.key}>
                {showDayHeader && <div className="activity-day-header">{dayLabel(item.date)}</div>}
                <Row className="activity-row" to={item.to!}>
                  <Avatar person={peopleById.get(item.actorId)} size={38} />
                  <div className="text">
                    <div>{item.text}</div>
                    <div className="when">{relativeTime(item.createdAt)}</div>
                  </div>
                  <div className="activity-date" aria-hidden="true">
                    <span className="month">{month}</span>
                    <span className="day">{day}</span>
                  </div>
                </Row>
              </div>
            );
          })}
        </div>
      </main>
    </>
  );
}
